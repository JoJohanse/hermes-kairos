/**
 * Unit tests for the extracted per-session heartbeat pipeline.
 *
 * These exercise {@link Heartbeat} directly through its injected seam (clock,
 * emotion store, delayed queue, send log, LLM, bundle, event sink, delivery
 * handler, persistence hook, stop flag) instead of booting the runtime, so the
 * pipeline's ordering invariants are pinned at the module interface. The
 * end-to-end behavior remains covered by the untouched `plugin.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../../core/session-manager.js';
import type { Message, Session } from '../../core/types.js';
import { MockJevProvider } from '../../jev/mock.js';
import type { JevProvider } from '../../jev/types.js';
import type { CompletionRequest, CompletionResult, LLMProvider } from '../../llm/types.js';
import { resolveProactiveChatConfig } from './config.js';
import { buildContextBundle, type ContextBundle } from './context.js';
import { DelayedQueue } from './delayed-queue.js';
import { applyUserMessageCoupling, EmotionStore } from './emotion.js';
import { Heartbeat, type HeartbeatDeps, type HeartbeatEvents } from './heartbeat.js';
import type { JevAuditEntry, JevAuditSink } from './jev-audit.js';
import type { DeliveredOutcomeEvent } from './outcomes.js';
import { EMOTION_ASSESSMENT_INSTRUCTION, GATE_SYSTEM_PROMPT } from './prompts.js';
import type {
  DecisionBreakdown,
  EmotionState,
  HeldStub,
  OutreachCandidate,
  ProactiveDeliveryHandler,
} from './types.js';

/** Local wall-clock timestamp on 2026-01-15, the fixed test day. */
function atLocal(hour: number, minute = 0): number {
  return new Date(2026, 0, 15, hour, minute, 0, 0).getTime();
}

/** Slice with low thresholds: any score in a fitted window generates. */
function generateSlice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: {
      sendThreshold: 0.05,
      holdThreshold: 0.01,
      maxPerHour: 2,
      maxPerDay: 8,
      cooldownMinutes: 30,
      noSendAfterActivityMinutes: 5,
      quietHours: { start: '23:30', end: '07:00' },
    },
    ...overrides,
  };
}

/** Slice with the default 0.6/0.3 thresholds (the HOLD band). */
function holdSlice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: {
      sendThreshold: 0.6,
      holdThreshold: 0.3,
      maxPerHour: 2,
      maxPerDay: 8,
      cooldownMinutes: 30,
      noSendAfterActivityMinutes: 5,
      quietHours: { start: '23:30', end: '07:00' },
    },
    ...overrides,
  };
}

/** Add a `decision.gate` block to a slice without clobbering its thresholds. */
function withGate(
  base: Record<string, unknown>,
  gate: Record<string, unknown> = { mode: 'jev', jevThreshold: 0.6 },
): Record<string, unknown> {
  const decision = { ...(base['decision'] as Record<string, unknown>), gate };
  return { ...base, decision };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** LLM stub: records requests and returns (or defers) controlled completions. */
class StubLlm implements LLMProvider {
  readonly requests: CompletionRequest[] = [];
  readonly complete: (req: CompletionRequest) => Promise<CompletionResult>;

  constructor(
    respond: (req: CompletionRequest) => Promise<CompletionResult> = async () => ({
      content: 'stub thought',
    }),
  ) {
    this.complete = vi.fn(async (req: CompletionRequest) => {
      this.requests.push(req);
      return respond(req);
    });
  }
}

function stubBreakdown(score: number): DecisionBreakdown {
  return {
    valence: 0.5,
    arousal: 0.5,
    socialNeed: 0.5,
    intensity: 0.5,
    timeFitness: 1,
    silenceFactor: 1,
    frequencyLimit: 1,
    silenceMinutes: 60,
    sentThisHour: 0,
    sentToday: 0,
    score,
  };
}

function makeStub(sessionId: string, at: number, score: number): HeldStub {
  return { sessionId, enqueuedAt: at, scoreAtEnqueue: score, breakdown: stubBreakdown(score) };
}

/** A choice answer with a single dominant option. */
function choiceAnswer(choice: string, probability: number) {
  return {
    type: 'choice' as const,
    choice,
    probabilities: { [choice]: probability },
    confidence: 0.9,
  };
}

interface SentMessage {
  sessionId: string;
  content: string;
}

interface EventRecord {
  topic: string;
  payload: unknown;
}

interface BundleCall {
  sessionId: string;
  emotion: EmotionState;
  now: number;
}

interface HarnessOptions {
  slice?: Record<string, unknown>;
  startMs?: number;
  llm?: StubLlm;
  deliveryHandler?: ProactiveDeliveryHandler;
  /** Replaces the default recording stub bundle (e.g. `() => undefined`). */
  bundle?: HeartbeatDeps['bundle'];
  /** Wires the real `buildContextBundle` + `SessionManager` instead of the stub. */
  realBundle?: boolean;
  /** Replaces the real queue (e.g. to force a rejected enqueue). */
  queueOverride?: HeartbeatDeps['queue'];
  /** Optional Jev provider wired into the pipeline. */
  jev?: JevProvider;
  /** Optional audit sink capturing Jev records. */
  audit?: JevAuditSink;
  /** Optional outcome hooks (delivery recording + engagement sweep). */
  outcomes?: HeartbeatDeps['outcomes'];
  /** Optional reciprocity store (the `utility` policy's adaptive threshold). */
  reciprocity?: HeartbeatDeps['reciprocity'];
  /** Optional `utility-shadow` sink. */
  shadow?: HeartbeatDeps['shadow'];
  /** Optional candidate store adapters (phase 2). */
  candidates?: HeartbeatDeps['candidates'];
  /** Optional per-intent send log (phase 2 quotas). */
  intentSends?: HeartbeatDeps['intentSends'];
  /** Optional learned intent priors (phase 2 ranking). */
  intentPriors?: HeartbeatDeps['intentPriors'];
  /** Optional last-outreach memory (phase 2 briefs). */
  lastOutreach?: HeartbeatDeps['lastOutreach'];
  /** Clock advance performed by the default `send` (late-clock assertions). */
  sendClockAdvanceMs?: number;
  /**
   * Clock advance performed by the default delivery handler (late-clock
   * assertions on the delegate path, where the slot is recorded post-handler).
   */
  handlerClockAdvanceMs?: number;
}

interface Harness {
  heartbeat: Heartbeat;
  sessions: SessionManager;
  emotion: EmotionStore;
  queue: DelayedQueue;
  llm: StubLlm;
  clock: { nowMs: number };
  state: { stopped: boolean };
  persisted: { count: number };
  sent: SentMessage[];
  sendLog: Map<string, number[]>;
  events: EventRecord[];
  bundleCalls: BundleCall[];
  tick(session: Session, now: number): Promise<void>;
  userSession(content?: string): Session;
}

const BASE_MS = atLocal(12, 0);

function makeHarness(options: HarnessOptions = {}): Harness {
  const clock = { nowMs: options.startMs ?? BASE_MS };
  const config = resolveProactiveChatConfig(options.slice ?? generateSlice());
  const sessions = new SessionManager({ now: () => clock.nowMs });
  const emotion = new EmotionStore({
    now: () => clock.nowMs,
    config: {
      decayRatePerHour: config.emotion.decayRatePerHour,
      socialNeedGrowthPerHour: config.emotion.socialNeedGrowthPerHour,
      arousalFloor: config.emotion.arousalFloor,
    },
  });
  const queue = new DelayedQueue({
    maxSize: config.delayedQueue.maxSize,
    maxAgeHours: config.delayedQueue.maxAgeHours,
    now: () => clock.nowMs,
  });
  const sendLog = new Map<string, number[]>();
  const llm = options.llm ?? new StubLlm();

  const sent: SentMessage[] = [];
  const events: EventRecord[] = [];
  const bundleCalls: BundleCall[] = [];
  const persisted = { count: 0 };
  const state = { stopped: false };
  const sendAdvanceMs = options.sendClockAdvanceMs ?? 0;

  const deps: HeartbeatDeps = {
    config,
    now: () => clock.nowMs,
    emotion,
    queue: options.queueOverride ?? queue,
    sends: {
      recent: (sessionId) => [...(sendLog.get(sessionId) ?? [])],
      record: (sessionId, at) => {
        sendLog.set(sessionId, [...(sendLog.get(sessionId) ?? []), at]);
      },
    },
    llm,
    jev: options.jev,
    audit: options.audit,
    outcomes: options.outcomes,
    ...(options.reciprocity === undefined ? {} : { reciprocity: options.reciprocity }),
    ...(options.shadow === undefined ? {} : { shadow: options.shadow }),
    ...(options.candidates === undefined ? {} : { candidates: options.candidates }),
    ...(options.intentSends === undefined ? {} : { intentSends: options.intentSends }),
    ...(options.intentPriors === undefined ? {} : { intentPriors: options.intentPriors }),
    ...(options.lastOutreach === undefined ? {} : { lastOutreach: options.lastOutreach }),
    bundle:
      options.bundle ??
      (options.realBundle
        ? (sessionId, emotionState, at) =>
            buildContextBundle(sessions, sessionId, emotionState, at, {
              historyTailMessages: config.context.historyTailMessages,
            })
        : (sessionId, emotionState, at) => {
            bundleCalls.push({ sessionId, emotion: emotionState, now: at });
            return {
              sessionId,
              tailMessages: [],
              stimuli: [],
              recentProactive: [],
              emotion: emotionState,
              timeOfDay: 'afternoon',
            } satisfies ContextBundle;
          }),
    send: async (sessionId, content): Promise<Message> => {
      const message: Message = {
        id: `sent-${sent.length + 1}`,
        sessionId,
        role: 'agent',
        content,
        timestamp: clock.nowMs,
      };
      sent.push({ sessionId, content });
      clock.nowMs += sendAdvanceMs;
      return message;
    },
    emit: (topic, payload) => {
      events.push({ topic, payload });
    },
    deliveryHandler:
      options.deliveryHandler ??
      (options.handlerClockAdvanceMs !== undefined
        ? async () => {
            clock.nowMs += options.handlerClockAdvanceMs!;
          }
        : undefined),
    persist: () => {
      persisted.count += 1;
    },
    isStopped: () => state.stopped,
  };

  const heartbeat = new Heartbeat(deps);
  return {
    heartbeat,
    sessions,
    emotion,
    queue,
    llm,
    clock,
    state,
    persisted,
    sent,
    sendLog,
    events,
    bundleCalls,
    tick: async (session, now) => {
      clock.nowMs = now;
      await heartbeat.tick(session, now);
    },
    userSession: (content = 'hello') => {
      const session = sessions.create();
      sessions.appendMessage(session.id, 'user', content);
      return session;
    },
  };
}

function eventsOf<K extends keyof HeartbeatEvents & string>(
  harness: Harness,
  topic: K,
): HeartbeatEvents[K][] {
  return harness.events
    .filter((event) => event.topic === topic)
    .map((event) => event.payload as HeartbeatEvents[K]);
}

/** Outcome hooks that record what the pipeline wrote. */
function recordingOutcomes(): {
  deliveries: DeliveredOutcomeEvent[];
  sweeps: number[];
  hooks: HeartbeatDeps['outcomes'];
} {
  const deliveries: DeliveredOutcomeEvent[] = [];
  const sweeps: number[] = [];
  return {
    deliveries,
    sweeps,
    hooks: {
      recordDelivered: (event) => deliveries.push(event),
      sweep: (atMs) => sweeps.push(atMs),
    },
  };
}

describe('Heartbeat (per-session pipeline)', () => {
  it('vetoes a quiet-hours tick before any LLM call, send or persist', async () => {
    const h = makeHarness({ startMs: atLocal(23, 0) });
    const session = h.userSession('goodnight');

    await h.tick(session, atLocal(23, 45));

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    expect(h.sendLog.size).toBe(0);
    expect(h.persisted.count).toBe(0);
    expect(eventsOf(h, 'proactive:skipped')).toEqual([
      { sessionId: session.id, reason: 'quiet_hours' },
    ]);
  });

  it('enqueues a contentless stub on HOLD with zero LLM calls', async () => {
    const h = makeHarness({ slice: holdSlice(), startMs: atLocal(10, 30) });
    const session = h.userSession('hi');

    await h.tick(session, atLocal(18, 30));

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    expect(h.persisted.count).toBe(0);

    const held = eventsOf(h, 'proactive:held');
    expect(held).toHaveLength(1);
    expect(held[0]?.sessionId).toBe(session.id);
    // intensity 0.6 × fitness 1.0 (18:00–22:00) × silence 0.9 (>6h) = 0.54.
    expect(held[0]?.score).toBeCloseTo(0.54, 5);
    expect(held[0]?.queueSize).toBe(1);
    expect(held[0]?.accepted).toBe(true);

    const entries = h.queue.entries(session.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      sessionId: session.id,
      enqueuedAt: atLocal(18, 30),
      scoreAtEnqueue: held[0]?.score,
      breakdown: held[0]?.breakdown,
    });
    expect((entries[0] as { content?: string } | undefined)?.content).toBeUndefined();
  });

  it('promotes one stub per tick and re-enqueues the extras in self mode', async () => {
    const h = makeHarness({ slice: generateSlice() });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.4));

    await h.tick(session, atLocal(12, 30));

    expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
    expect(eventsOf(h, 'proactive:thought')).toHaveLength(1);
    expect(h.persisted.count).toBe(1);
    // Exactly one delivery: the second promoted stub goes back into the queue.
    expect(h.queue.size(session.id)).toBe(1);
    const [extra] = h.queue.entries(session.id);
    expect(extra?.enqueuedAt).toBe(atLocal(12, 20));
    expect(extra?.scoreAtEnqueue).toBeCloseTo(0.126, 5);
  });

  it('delegates a promoted stub without an LLM call (event-bus fallback path)', async () => {
    const h = makeHarness({ slice: generateSlice({ delivery: { mode: 'delegate' } }) });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));

    const now = atLocal(12, 30);
    await h.tick(session, now);

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    const delegated = eventsOf(h, 'proactive:delegate');
    expect(delegated).toHaveLength(1);
    expect(delegated[0]?.sessionId).toBe(session.id);
    expect(delegated[0]?.directive).toContain('Time since last contact');
    expect(delegated[0]?.directive).toContain(session.id);
    expect(delegated[0]?.score).toBeCloseTo(0.126, 5);
    expect(h.sendLog.get(session.id)).toEqual([now]);
    expect(h.persisted.count).toBe(1);
  });

  it('records the delegate slot at tick now, not a post-handler read', async () => {
    // The handler advances the clock, so a slot taken from a *fresh* read would
    // be `now + 5000`; the delegate slot must come from the tick's `now`. The
    // handler path also replaces the event-bus fallback (no double signaling).
    const h = makeHarness({
      slice: generateSlice({ delivery: { mode: 'delegate' } }),
      handlerClockAdvanceMs: 5000,
    });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));

    const now = atLocal(12, 30);
    await h.tick(session, now);

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(eventsOf(h, 'proactive:delegate')).toHaveLength(0);
    expect(h.sendLog.get(session.id)).toEqual([now]);
    expect(h.persisted.count).toBe(1);
  });

  it('re-enqueues the extras in delegate mode and still delivers the directive', async () => {
    const h = makeHarness({ slice: generateSlice({ delivery: { mode: 'delegate' } }) });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.4));

    await h.tick(session, atLocal(12, 30));

    // Exactly one delivery: the second promoted stub goes back into the queue
    // BEFORE the directive is emitted.
    expect(eventsOf(h, 'proactive:delegate')).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
    expect(h.queue.size(session.id)).toBe(1);
    const [extra] = h.queue.entries(session.id);
    expect(extra?.enqueuedAt).toBe(atLocal(12, 20));
    expect(extra?.scoreAtEnqueue).toBeCloseTo(0.126, 5);
    expect(h.persisted.count).toBe(1);
  });

  it('records the slot and thought timestamp from a fresh clock read after send', async () => {
    const h = makeHarness({ slice: generateSlice(), sendClockAdvanceMs: 5000 });
    const session = h.userSession('hi');
    const tickNow = atLocal(12, 10);

    await h.tick(session, tickNow);

    expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
    const thoughts = eventsOf(h, 'proactive:thought');
    expect(thoughts).toHaveLength(1);
    // The late read, not the tick's `now` (which would be tickNow).
    expect(thoughts[0]?.timestamp).toBe(tickNow + 5000);
    expect(h.sendLog.get(session.id)).toEqual([tickNow + 5000]);
    expect(h.persisted.count).toBe(1);
  });

  it('delegate delivery failure drops the slot but retains the extra promoted stub', async () => {
    const h = makeHarness({
      slice: generateSlice({ delivery: { mode: 'delegate' } }),
      deliveryHandler: async () => {
        throw new Error('post failed');
      },
    });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.4));

    await h.tick(session, atLocal(12, 30));

    expect(eventsOf(h, 'proactive:delegate-failed')).toEqual([
      { sessionId: session.id, reason: 'post failed' },
    ]);
    expect(eventsOf(h, 'proactive:delegate')).toHaveLength(0);
    expect(h.sendLog.size).toBe(0);
    expect(h.persisted.count).toBe(0);
    // Extras are re-enqueued BEFORE delegating, so a failed transport keeps them.
    expect(h.queue.size(session.id)).toBe(1);
  });

  it('self delivery failure emits delivery-failed and never calls send', async () => {
    const h = makeHarness({
      slice: generateSlice(),
      deliveryHandler: async () => {
        throw new Error('transport down');
      },
    });
    const session = h.userSession('hi');

    await h.tick(session, atLocal(12, 10));

    expect(h.llm.complete).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(0);
    expect(h.sendLog.size).toBe(0);
    expect(h.persisted.count).toBe(0);
    expect(eventsOf(h, 'proactive:thought')).toHaveLength(0);
    expect(eventsOf(h, 'proactive:delivery-failed')).toEqual([
      { sessionId: session.id, reason: 'transport down' },
    ]);
  });

  it('drops the extra promoted stub silently when torn down mid-generation', async () => {
    const pending = deferred<CompletionResult>();
    const h = makeHarness({ slice: generateSlice(), llm: new StubLlm(() => pending.promise) });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(12, 20);
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));
    h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.4));

    const now = atLocal(12, 30);
    h.clock.nowMs = now;
    const tickPromise = h.heartbeat.tick(session, now);
    expect(h.llm.complete).toHaveBeenCalledTimes(1);

    h.state.stopped = true;
    pending.resolve({ content: 'too late' });
    await tickPromise;

    expect(h.sent).toHaveLength(0);
    expect(h.sendLog.size).toBe(0);
    expect(h.persisted.count).toBe(0);
    expect(h.events).toHaveLength(0);
    // The post-await stopped check returns before extras are re-enqueued.
    expect(h.queue.size(session.id)).toBe(0);
  });

  it('records no slot and returns silently when torn down mid-deliveryHandler', async () => {
    const pending = deferred<void>();
    let attempts = 0;
    const h = makeHarness({
      slice: generateSlice({ delivery: { mode: 'delegate' } }),
      deliveryHandler: () => {
        attempts += 1;
        return pending.promise;
      },
    });
    const session = h.userSession('hi');
    const now = atLocal(12, 10);
    h.clock.nowMs = now;
    const tickPromise = h.heartbeat.tick(session, now);
    expect(attempts).toBe(1);

    h.state.stopped = true;
    pending.resolve(undefined);
    await tickPromise;

    expect(h.sendLog.size).toBe(0);
    expect(h.persisted.count).toBe(0);
    expect(h.events).toHaveLength(0);
  });

  it('merges an assessment over a state coupled while the call was in flight', async () => {
    const pending = deferred<CompletionResult>();
    const h = makeHarness({
      slice: holdSlice({ emotion: { useLlmAssessment: true } }),
      llm: new StubLlm(() => pending.promise),
    });
    const session = h.userSession('hello');
    const now = atLocal(12, 30);
    h.clock.nowMs = now;
    const tickPromise = h.heartbeat.tick(session, now);
    expect(h.llm.complete).toHaveBeenCalledTimes(1);

    // Simulate the plugin's `message:appended` coupling arriving mid-flight.
    const coupled = applyUserMessageCoupling(h.emotion.get(session.id, now), {
      userMessageArousalBump: 0.3,
      interactionSocialNeedReset: 0.1,
    });
    h.emotion.set(session.id, coupled);
    expect(coupled).toEqual({ valence: 0.7, arousal: 1, socialNeed: 0.1 });

    pending.resolve({ content: '{"valence":0.9,"arousal":1,"socialNeed":0.9}' });
    await tickPromise;

    // merge(coupled, assessment) = 0.4 × coupled + 0.6 × assessment.
    const stored = h.emotion.peek(session.id);
    expect(stored?.valence).toBeCloseTo(0.82, 5);
    expect(stored?.arousal).toBeCloseTo(1, 5); // 0.92 if the stale snapshot were used
    expect(stored?.socialNeed).toBeCloseTo(0.58, 5); // 0.74 if the stale snapshot were used
  });

  it('builds the assessment bundle from the pre-merge emotion (real bundle)', async () => {
    const h = makeHarness({
      slice: holdSlice({ emotion: { useLlmAssessment: true } }),
      llm: new StubLlm(async () => ({
        content: '{"valence":0.9,"arousal":1,"socialNeed":0.9}',
      })),
      realBundle: true,
    });
    const session = h.userSession('hello');

    await h.tick(session, atLocal(12, 30));

    expect(h.llm.requests).toHaveLength(1);
    const request = h.llm.requests[0];
    expect(request?.system).toBe(EMOTION_ASSESSMENT_INSTRUCTION);
    expect(request?.temperature).toBe(0);
    // The serialized pre-merge state, not the post-merge one.
    const content = request?.messages[0]?.content ?? '';
    expect(content).toContain('valence 0.70, arousal 0.80, social need 0.50');
    expect(content).toContain('user: hello');

    const stored = h.emotion.peek(session.id);
    expect(stored?.valence).toBeCloseTo(0.82, 5);
    expect(stored?.arousal).toBeCloseTo(0.92, 5);
    expect(stored?.socialNeed).toBeCloseTo(0.74, 5);
  });

  it('swallows a rejecting assessment and decides on the evolved state', async () => {
    const h = makeHarness({
      slice: holdSlice({ emotion: { useLlmAssessment: true } }),
      llm: new StubLlm(async () => {
        throw new Error('assess down');
      }),
    });
    const session = h.userSession('hello');
    const now = atLocal(12, 30);
    h.clock.nowMs = now;
    const seeded: EmotionState = { valence: 0.2, arousal: 0.3, socialNeed: 0.4 };
    h.emotion.set(session.id, seeded);

    await expect(h.tick(session, now)).resolves.toBeUndefined();

    expect(h.llm.complete).toHaveBeenCalledTimes(1);
    expect(h.emotion.peek(session.id)).toEqual(seeded);
    // The pipeline continued into the deterministic decision.
    expect(eventsOf(h, 'proactive:skipped')).toEqual([
      { sessionId: session.id, reason: 'below_threshold' },
    ]);
  });

  it('makes no LLM call and creates no emotion entry for a user-less session', async () => {
    const h = makeHarness();
    const session = h.sessions.create();

    await h.tick(session, atLocal(12, 30));

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    expect(h.emotion.size).toBe(0);
    expect(h.emotion.peek(session.id)).toBeUndefined();
  });

  it('retained below-threshold stubs suppress both the skip event and a fresh hold', async () => {
    const h = makeHarness({ slice: holdSlice(), startMs: atLocal(14, 0) });
    const session = h.userSession('hi');
    h.clock.nowMs = atLocal(22, 0);
    h.queue.enqueue(makeStub(session.id, atLocal(22, 0), 0.5));

    await h.tick(session, atLocal(22, 20));

    // Fresh score 0.27 = SKIP band, but the retained stub short-circuits first.
    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);
    expect(h.persisted.count).toBe(0);
    const entries = h.queue.entries(session.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.enqueuedAt).toBe(atLocal(22, 0));
    expect(entries[0]?.scoreAtEnqueue).toBeCloseTo(0.27, 5);
  });

  it('reports accepted: false in the held payload when the queue rejects the stub', async () => {
    const enqueued: HeldStub[] = [];
    let attempted = false;
    const queueOverride: HeartbeatDeps['queue'] = {
      rescore: () => ({ promoted: [], expired: [], queued: [] }),
      enqueue: (stub) => {
        enqueued.push(stub);
        attempted = true;
        return false;
      },
      size: () => (attempted ? 3 : 0),
    };
    const h = makeHarness({ slice: holdSlice(), startMs: atLocal(10, 30), queueOverride });
    const session = h.userSession('hi');

    await h.tick(session, atLocal(18, 30));

    expect(h.llm.complete).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    const held = eventsOf(h, 'proactive:held');
    expect(held).toHaveLength(1);
    expect(held[0]?.accepted).toBe(false);
    expect(held[0]?.queueSize).toBe(3);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.enqueuedAt).toBe(atLocal(18, 30));
    expect((enqueued[0] as { content?: string } | undefined)?.content).toBeUndefined();
  });

  it('spends exactly one LLM call (the assessment) in delegate mode', async () => {
    const h = makeHarness({
      slice: generateSlice({
        delivery: { mode: 'delegate' },
        emotion: { useLlmAssessment: true },
      }),
      llm: new StubLlm(async () => ({
        content: '{"valence":0.9,"arousal":0.9,"socialNeed":0.9}',
      })),
    });
    const session = h.userSession('hi');

    await h.tick(session, atLocal(12, 10));

    expect(h.llm.complete).toHaveBeenCalledTimes(1);
    expect(h.llm.requests[0]?.system).toBe(EMOTION_ASSESSMENT_INSTRUCTION);
    const delegated = eventsOf(h, 'proactive:delegate');
    expect(delegated).toHaveLength(1);
    expect(delegated[0]?.sessionId).toBe(session.id);
    expect(h.sent).toHaveLength(0);
  });

  it('short-circuits on an unbuildable bundle without events or sends', async () => {
    const generate = makeHarness({ slice: generateSlice(), bundle: () => undefined });
    const genSession = generate.userSession('hi');

    await generate.tick(genSession, atLocal(12, 10));

    expect(generate.llm.complete).not.toHaveBeenCalled();
    expect(generate.sent).toHaveLength(0);
    expect(generate.events).toHaveLength(0);
    expect(generate.persisted.count).toBe(0);

    const assess = makeHarness({
      slice: holdSlice({ emotion: { useLlmAssessment: true } }),
      bundle: () => undefined,
    });
    const assessSession = assess.userSession('hi');

    await assess.tick(assessSession, atLocal(12, 30));

    expect(assess.llm.complete).not.toHaveBeenCalled();
    // The pipeline continues past the skipped assessment into the decision.
    expect(eventsOf(assess, 'proactive:skipped')).toEqual([
      { sessionId: assessSession.id, reason: 'below_threshold' },
    ]);
  });

  describe('Jev gate', () => {
    it('never consults Jev on a guardrail veto', async () => {
      const jev = new MockJevProvider({ results: { answers: {} } });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(23, 0) });
      const session = h.userSession('goodnight');

      await h.tick(session, atLocal(23, 45));

      expect(jev.requests).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')[0]?.reason).toBe('quiet_hours');
    });

    it('never consults Jev when the legacy score is a skip', async () => {
      const jev = new MockJevProvider({ results: { answers: {} } });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(14, 0) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(22, 20));

      // Fresh score 0.27 < holdThreshold 0.3.
      expect(jev.requests).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')[0]?.reason).toBe('below_threshold');
    });

    it('overrides a HOLD to GENERATE when Jev initiates above the threshold', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('initiate', 0.9) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(jev.requests).toHaveLength(1); // exactly one judge per tick
      expect(h.llm.complete).toHaveBeenCalledTimes(1);
      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
      expect(eventsOf(h, 'proactive:thought')).toHaveLength(1);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(0);
      expect(h.queue.size(session.id)).toBe(0);
    });

    it('delivers a held stub when a later tick gates generate below the send threshold', async () => {
      const jev = new MockJevProvider({
        results: [
          { answers: { gate: choiceAnswer('defer', 0.4) } }, // tick 1: hold
          { answers: { gate: choiceAnswer('initiate', 0.9) } }, // tick 2: generate
        ],
      });
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({ slice: withGate(holdSlice()), jev, audit, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      expect(h.queue.size(session.id)).toBe(1);
      expect(h.sent).toHaveLength(0);

      // Deterministic score stays below 0.6, so only the gate can promote. The
      // minimum interval (15 min) has passed since the first judgment, so the
      // gate is asked again; inside it the earlier `defer` would have been reused.
      await h.tick(session, atLocal(18, 45));

      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
      expect(eventsOf(h, 'proactive:thought')).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(0);
      // The audit records the outcome that actually happened (generate), even
      // though the legacy band would have held.
      expect(entries).toHaveLength(2);
      expect(entries[1]?.mappedOutcome).toBe('generate');
      expect(entries[1]?.legacyOutcome).toBe('hold');
    });

    it('keeps a deterministically-promotable stub queued when the gate says silent', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('silent', 0.95) } },
      });
      const h = makeHarness({ slice: withGate(generateSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');
      h.clock.nowMs = atLocal(12, 20);
      h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));

      // Legacy score is above sendThreshold, so the score band would promote —
      // but the gate verdict wins and the stub stays queued.
      await h.tick(session, atLocal(12, 30));

      expect(jev.requests).toHaveLength(1);
      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(h.sent).toHaveLength(0);
      expect(eventsOf(h, 'proactive:thought')).toHaveLength(0);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('sends one batched gate judgment with plain state facts', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('initiate', 0.9) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hello world');

      await h.tick(session, atLocal(18, 30));

      const request = jev.requests[0];
      expect(Object.keys(request?.questions ?? {})).toEqual(['gate']);
      expect(request?.questions['gate']?.type).toBe('choice');
      expect(request?.state).toEqual({
        idleMinutes: 480,
        lastValence: expect.any(Number),
        lastArousal: expect.any(Number),
        socialNeed: expect.any(Number),
        hourOfDay: 18,
        heldStubCount: 0,
        sendsLastHour: 0,
        sendsToday: 0,
        maxPerHour: 2,
        maxPerDay: 8,
        recentUserMessage: 'hello world',
      });
    });

    it('maps a Jev defer to a contentless HOLD stub with no LLM call', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('defer', 0.4) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(jev.requests).toHaveLength(1);
      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(h.sent).toHaveLength(0);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('maps a Jev silent to a skip', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('silent', 0.95) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(eventsOf(h, 'proactive:skipped')).toEqual([
        { sessionId: session.id, reason: 'below_threshold' },
      ]);
    });

    it('treats an initiate below the threshold as a skip', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('initiate', 0.4) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.sent).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')).toEqual([
        { sessionId: session.id, reason: 'below_threshold' },
      ]);
    });

    it('fails open to the legacy banding when Jev throws, and survives', async () => {
      const jev: JevProvider = {
        judge: async () => {
          throw new Error('jev down');
        },
      };
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await expect(h.tick(session, atLocal(18, 30))).resolves.toBeUndefined();

      expect(eventsOf(h, 'jev:error')).toEqual([
        { sessionId: session.id, reason: 'jev down', source: 'jev' },
      ]);
      // The legacy outcome was HOLD, so a stub is still enqueued.
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('fails open when the judge returns a malformed gate answer', async () => {
      const jev = new MockJevProvider({ results: { answers: {} } });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('fails open with jev:error on an unknown gate choice', async () => {
      const jev = new MockJevProvider({ results: { answers: { gate: choiceAnswer('maybe', 0.9) } } });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      // Fail-open legacy banding: HOLD, so a stub is still enqueued.
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('fails open with jev:error when initiate lacks probabilities.initiate', async () => {
      const jev = new MockJevProvider({
        results: {
          answers: {
            gate: {
              type: 'choice' as const,
              choice: 'initiate',
              probabilities: { silent: 0.9 },
              confidence: 0.9,
            },
          },
        },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('fails open with jev:error on an out-of-range probabilities.initiate (F3)', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('initiate', 4.7) } },
      });
      const h = makeHarness({ slice: withGate(holdSlice()), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      // Fail-open legacy banding: HOLD, so a stub is still enqueued.
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('appends one audit record for a completed judgment', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('defer', 0.4) } },
      });
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({ slice: withGate(holdSlice()), jev, audit, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(entries).toHaveLength(1);
      const record = entries[0];
      expect(record?.sessionId).toBe(session.id);
      expect(record?.ts).toBe(atLocal(18, 30));
      expect(record?.questions).toEqual(['gate']);
      expect(record?.mappedOutcome).toBe('hold');
      expect(record?.legacyOutcome).toBe('hold');
      expect(record?.score).toBeCloseTo(0.54, 5);
      expect(record?.breakdown.intensity).toBeCloseTo(0.6, 5);
    });

    it('ignores Jev entirely in the default score mode', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('silent', 0.99) } },
      });
      const h = makeHarness({ slice: holdSlice(), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(jev.requests).toHaveLength(0);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('records provider and latency on Jev audit lines', async () => {
      const jev = new MockJevProvider({
        results: { answers: { gate: choiceAnswer('defer', 0.4) } },
      });
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({ slice: withGate(holdSlice()), jev, audit, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(entries).toHaveLength(1);
      expect(entries[0]?.provider).toBe('jev');
      expect(typeof entries[0]?.latencyMs).toBe('number');
    });

    it('mirrors Jev usage into tickUsage.gate alongside the top-level usage (F-COST)', async () => {
      const jev = new MockJevProvider({
        results: {
          answers: { gate: choiceAnswer('defer', 0.4) },
          usage: { inputTokens: 7, outputTokens: 2 },
        },
      });
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({ slice: withGate(holdSlice()), jev, audit, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(entries).toHaveLength(1);
      expect(entries[0]?.usage).toEqual({ inputTokens: 7, outputTokens: 2 });
      expect(entries[0]?.tickUsage).toEqual({ gate: { inputTokens: 7, outputTokens: 2 } });
    });
  });

  describe('LLM gate', () => {
    const LLM_GATE = { mode: 'llm', jevThreshold: 0.6 };

    /** Stub LLM that answers the gate call with `respond` and thoughts otherwise. */
    function gateLlm(respond: () => string): StubLlm {
      return new StubLlm(async (req: CompletionRequest) => ({
        content: req.system === GATE_SYSTEM_PROMPT ? respond() : 'stub thought',
      }));
    }

    it('initiates when the model returns initiate above the threshold', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"initiate","pInitiate":0.9}'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      const gateRequests = h.llm.requests.filter((request) => request.system === GATE_SYSTEM_PROMPT);
      expect(gateRequests).toHaveLength(1);
      expect(gateRequests[0]?.temperature).toBe(0);
      expect(gateRequests[0]?.messages[0]?.content).toContain('"idleMinutes":480');
      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
      expect(eventsOf(h, 'proactive:thought')).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(0);
    });

    it('maps defer to a contentless HOLD with exactly one gate call', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"defer","pInitiate":0.4}'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.llm.complete).toHaveBeenCalledTimes(1);
      expect(h.sent).toHaveLength(0);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('maps silent to a skip', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"silent","pInitiate":0.95}'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.sent).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')).toEqual([
        { sessionId: session.id, reason: 'below_threshold' },
      ]);
    });

    it('parses a code-fenced response', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '```json\n{"choice":"initiate","pInitiate":0.9}\n```'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.sent).toHaveLength(1);
    });

    it('fails open with jev:error(source llm) on malformed JSON', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => 'not json at all'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      const errors = eventsOf(h, 'jev:error');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.source).toBe('llm');
      expect(errors[0]?.sessionId).toBe(session.id);
      // Fail-open legacy banding: HOLD, so a stub is still enqueued.
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('fails open when pInitiate is missing or the choice is unknown', async () => {
      for (const response of ['{"choice":"initiate"}', '{"choice":"maybe","pInitiate":0.5}']) {
        const h = makeHarness({
          slice: withGate(holdSlice(), LLM_GATE),
          llm: gateLlm(() => response),
          startMs: atLocal(10, 30),
        });
        const session = h.userSession('hi');
        await h.tick(session, atLocal(18, 30));

        expect(eventsOf(h, 'jev:error')).toHaveLength(1);
        expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
      }
    });

    it('fails open with jev:error on an out-of-range pInitiate (F3)', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"initiate","pInitiate":-0.3}'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      const errors = eventsOf(h, 'jev:error');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.source).toBe('llm');
      // Fail-open legacy banding: HOLD, so a stub is still enqueued.
      expect(eventsOf(h, 'proactive:held')).toHaveLength(1);
    });

    it('never spends a gate call on a guardrail veto or a legacy skip', async () => {
      const vetoed = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"initiate","pInitiate":0.9}'),
        startMs: atLocal(23, 0),
      });
      const vetoSession = vetoed.userSession('goodnight');
      await vetoed.tick(vetoSession, atLocal(23, 45));
      expect(vetoed.llm.complete).not.toHaveBeenCalled();

      const skipped = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"initiate","pInitiate":0.9}'),
        startMs: atLocal(14, 0),
      });
      const skipSession = skipped.userSession('hi');
      await skipped.tick(skipSession, atLocal(22, 20));
      expect(skipped.llm.complete).not.toHaveBeenCalled();
      expect(eventsOf(skipped, 'proactive:skipped')[0]?.reason).toBe('below_threshold');
    });

    it('vetoes before the emotion assessment and the gate when assessment is on', async () => {
      const h = makeHarness({
        slice: withGate(holdSlice({ emotion: { useLlmAssessment: true } }), LLM_GATE),
        llm: gateLlm(() => '{"choice":"initiate","pInitiate":0.9}'),
        startMs: atLocal(23, 0),
      });
      const session = h.userSession('goodnight');

      await h.tick(session, atLocal(23, 45));

      expect(h.llm.complete).not.toHaveBeenCalled();
    });

    it('records provider and latency on LLM audit lines', async () => {
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"defer","pInitiate":0.4}'),
        audit,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(entries).toHaveLength(1);
      expect(entries[0]?.provider).toBe('llm');
      expect(typeof entries[0]?.latencyMs).toBe('number');
      expect(entries[0]?.mappedOutcome).toBe('hold');
      // The LLM audit line synthesizes a Jev-style `gate` choice for calibration.
      expect(entries[0]?.answers).toEqual({
        gate: { type: 'choice', choice: 'defer', probabilities: { initiate: 0.4 }, confidence: 1 },
      });
    });

    it('delivers a held stub when a later tick gates initiate below the send threshold', async () => {
      const responses = ['{"choice":"defer","pInitiate":0.4}', '{"choice":"initiate","pInitiate":0.9}'];
      let gateCall = 0;
      const llm = new StubLlm(async (req: CompletionRequest) => ({
        content:
          req.system === GATE_SYSTEM_PROMPT
            ? (responses[gateCall++] ?? '{"choice":"initiate","pInitiate":0.9}')
            : 'stub thought',
      }));
      const h = makeHarness({
        slice: withGate(holdSlice(), LLM_GATE),
        llm,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      expect(h.queue.size(session.id)).toBe(1);

      // Deterministic score stays below 0.6, so only the gate can promote. The
      // minimum interval has passed, so the gate is asked again (see `gate memo`).
      await h.tick(session, atLocal(18, 45));

      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
      expect(h.queue.size(session.id)).toBe(0);
    });

    it('keeps a deterministically-promotable stub queued when the gate says silent', async () => {
      const h = makeHarness({
        slice: withGate(generateSlice(), LLM_GATE),
        llm: gateLlm(() => '{"choice":"silent","pInitiate":0.95}'),
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');
      h.clock.nowMs = atLocal(12, 20);
      h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));

      await h.tick(session, atLocal(12, 30));

      expect(h.llm.requests.filter((request) => request.system === GATE_SYSTEM_PROMPT)).toHaveLength(1);
      expect(h.sent).toHaveLength(0);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('threads assessment, gate and generation usage onto the audit line (F-COST)', async () => {
      const usageLlm = new StubLlm(async (req: CompletionRequest) => {
        if (req.system === EMOTION_ASSESSMENT_INSTRUCTION) {
          return {
            content: '{"valence":0.9,"arousal":0.9,"socialNeed":0.9}',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        if (req.system === GATE_SYSTEM_PROMPT) {
          return {
            content: '{"choice":"initiate","pInitiate":0.9}',
            usage: { inputTokens: 2, outputTokens: 2 },
          };
        }
        return { content: 'stub thought', usage: { inputTokens: 3, outputTokens: 3 } };
      });
      const entries: JevAuditEntry[] = [];
      const audit: JevAuditSink = { append: (record) => entries.push(record) };
      const h = makeHarness({
        slice: withGate(holdSlice({ emotion: { useLlmAssessment: true } }), LLM_GATE),
        llm: usageLlm,
        audit,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.tickUsage).toEqual({
        assessment: { inputTokens: 1, outputTokens: 1 },
        gate: { inputTokens: 2, outputTokens: 2 },
        generation: { inputTokens: 3, outputTokens: 3 },
      });
      // LLM gate tokens stay out of the back-compat top-level `usage` field.
      expect(entries[0]?.usage).toBeUndefined();
    });
  });

  describe('gate memo', () => {
    /**
     * `holdSlice` behind a Jev gate. `decision` and `gate` override individual
     * fields of those sections; `slice` overrides the rest of the slice.
     */
    function jevSlice(
      options: {
        decision?: Record<string, unknown>;
        gate?: Record<string, unknown>;
        slice?: Record<string, unknown>;
      } = {},
    ): Record<string, unknown> {
      const base = holdSlice(options.slice);
      return withGate(
        { ...base, decision: { ...(base['decision'] as Record<string, unknown>), ...options.decision } },
        { mode: 'jev', jevThreshold: 0.6, ...options.gate },
      );
    }
    const deferring = () =>
      new MockJevProvider({ results: { answers: { gate: choiceAnswer('defer', 0.4) } } });

    it('reuses the last verdict inside the interval instead of calling', async () => {
      const jev = deferring();
      const h = makeHarness({ slice: jevSlice(), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      expect(jev.requests).toHaveLength(1);

      // Fourteen more eligible ticks. The held stub changed the fingerprint, but
      // a change only counts once the minimum interval has passed.
      for (let minute = 1; minute <= 14; minute += 1) {
        await h.tick(session, atLocal(18, 30 + minute));
      }

      expect(jev.requests).toHaveLength(1);
      expect(h.queue.size(session.id)).toBe(1);
    });

    it('re-judges an unchanged state only after four intervals', async () => {
      const jev = new MockJevProvider({ results: { answers: { gate: choiceAnswer('silent', 0.95) } } });
      // A nearly flat emotion keeps the score in one bucket, so the fingerprint holds.
      const h = makeHarness({
        slice: jevSlice({ slice: { emotion: { socialNeedGrowthPerHour: 0.02 } } }),
        jev,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 50)); // 20 min on: past one interval, short of four
      expect(jev.requests).toHaveLength(1);

      await h.tick(session, atLocal(19, 29));
      expect(jev.requests).toHaveLength(1);

      await h.tick(session, atLocal(19, 30)); // 60 min on
      expect(jev.requests).toHaveLength(2);
    });

    it('asks afresh right after a user message, even inside the interval', async () => {
      const jev = new MockJevProvider({
        results: [
          { answers: { gate: choiceAnswer('defer', 0.4) } },
          { answers: { gate: choiceAnswer('initiate', 0.9) } },
        ],
      });
      const h = makeHarness({ slice: jevSlice(), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');
      await h.tick(session, atLocal(18, 30));
      expect(jev.requests).toHaveLength(1);

      // What the plugin does on `message:appended` for a user message.
      h.heartbeat.forgetGateVerdict(session.id);
      await h.tick(session, atLocal(18, 31));

      expect(jev.requests).toHaveLength(2);
      expect(h.sent).toEqual([{ sessionId: session.id, content: 'stub thought' }]);
    });

    it('asks afresh right after a delivery, so a `generate` verdict is never reused', async () => {
      const jev = new MockJevProvider({ results: { answers: { gate: choiceAnswer('initiate', 0.9) } } });
      // A one-minute cooldown and hourly room for a second send.
      const h = makeHarness({
        slice: jevSlice({ decision: { cooldownMinutes: 1, maxPerHour: 4 } }),
        jev,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 31));

      expect(jev.requests).toHaveLength(2);
      expect(h.sent).toHaveLength(2);
    });

    it('does not retry a failed gate before the interval, and fails open meanwhile', async () => {
      const jev: JevProvider = { judge: vi.fn(async () => {
        throw new Error('jev down');
      }) };
      const h = makeHarness({ slice: jevSlice(), jev, startMs: atLocal(10, 30) });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 31));

      expect(jev.judge).toHaveBeenCalledTimes(1);
      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      // Fail-open: the legacy HOLD band queued its stub on the first tick.
      expect(h.queue.size(session.id)).toBe(1);

      await h.tick(session, atLocal(18, 45));

      expect(jev.judge).toHaveBeenCalledTimes(2);
      expect(eventsOf(h, 'jev:error')).toHaveLength(2);
    });

    it('keeps one memory per session', async () => {
      const jev = deferring();
      const h = makeHarness({ slice: jevSlice(), jev, startMs: atLocal(10, 30) });
      const first = h.userSession('hi');
      const second = h.userSession('hello');

      await h.tick(first, atLocal(18, 30));
      await h.tick(second, atLocal(18, 30));
      // The first session's memory does not answer for the second, and vice versa:
      // each was judged once, and the first is not re-asked inside its interval.
      await h.tick(first, atLocal(18, 31));

      expect(
        jev.requests.map((request) => (request.state as Record<string, unknown>)['recentUserMessage']),
      ).toEqual(['hi', 'hello']);
    });

    it('asks on every eligible tick when the interval is zero', async () => {
      const jev = deferring();
      const h = makeHarness({
        slice: jevSlice({ gate: { minIntervalMinutes: 0 } }),
        jev,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 30));

      expect(jev.requests).toHaveLength(2);
    });

    it('writes no audit line for a reused verdict that spent nothing', async () => {
      const entries: JevAuditEntry[] = [];
      const jev = deferring();
      const h = makeHarness({
        slice: jevSlice(), jev, startMs: atLocal(10, 30),
        audit: { append: (record) => entries.push(record) },
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 31));

      expect(entries).toHaveLength(1);
      expect(entries[0]?.memoHit).toBeUndefined();
    });

    it('audits a reused verdict when the tick spent tokens under it, without a latency', async () => {
      const llm = new StubLlm(async (req: CompletionRequest) =>
        req.system === GATE_SYSTEM_PROMPT
          ? { content: '{"choice":"defer","pInitiate":0.4}', usage: { inputTokens: 2, outputTokens: 2 } }
          : { content: '{"valence":0.9,"arousal":0.9,"socialNeed":0.9}', usage: { inputTokens: 1, outputTokens: 1 } },
      );
      const entries: JevAuditEntry[] = [];
      const h = makeHarness({
        slice: withGate(holdSlice({ emotion: { useLlmAssessment: true } }), { mode: 'llm', jevThreshold: 0.6 }),
        llm,
        audit: { append: (record) => entries.push(record) },
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));
      await h.tick(session, atLocal(18, 31));

      // Asked once; the second tick only ran its assessment under the reused verdict.
      expect(h.llm.requests.filter((request) => request.system === GATE_SYSTEM_PROMPT)).toHaveLength(1);
      expect(entries).toHaveLength(2);
      expect(typeof entries[0]?.latencyMs).toBe('number');
      expect(entries[0]?.memoHit).toBeUndefined();
      expect(entries[1]).toMatchObject({
        memoHit: true,
        mappedOutcome: 'hold',
        legacyOutcome: 'generate',
        questions: [],
        answers: { gate: { type: 'choice', choice: 'defer', probabilities: { initiate: 0.4 }, confidence: 1 } },
        tickUsage: { assessment: { inputTokens: 1, outputTokens: 1 } },
      });
      expect(entries[1]?.latencyMs).toBeUndefined();
      expect(entries[1]?.usage).toBeUndefined();
    });

    it('vetoes on the quiet hours of the user time zone, before any gate call', async () => {
      const jev = deferring();
      // 18:10 UTC is 02:10 the next day in Shanghai, inside the default quiet hours.
      const instant = Date.UTC(2026, 0, 15, 18, 10);
      const h = makeHarness({
        slice: { ...jevSlice(), timezone: { user: 'Asia/Shanghai' } },
        jev,
        startMs: instant - 8 * 3_600_000,
      });
      const session = h.userSession('hello');

      await h.tick(session, instant);

      expect(jev.requests).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')).toEqual([{ sessionId: session.id, reason: 'quiet_hours' }]);
    });

    it('tells the gate the hour of the user time zone', async () => {
      const jev = deferring();
      // 10:30 UTC is 18:30 in Shanghai: the evening window, wherever the server runs.
      const instant = Date.UTC(2026, 0, 15, 10, 30);
      const h = makeHarness({
        slice: { ...jevSlice(), timezone: { user: 'Asia/Shanghai' } },
        jev,
        startMs: instant - 8 * 3_600_000,
      });
      const session = h.userSession('hello');

      await h.tick(session, instant);

      expect(jev.requests).toHaveLength(1);
      expect((jev.requests[0]?.state as Record<string, unknown>)['hourOfDay']).toBe(18);
    });
  });

  describe('outcome recording', () => {
    it('sweeps once per tick, before the user-message gate', async () => {
      const recorder = recordingOutcomes();
      const h = makeHarness({ outcomes: recorder.hooks });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(12, 10));
      const userless = h.sessions.create();
      await h.tick(userless, atLocal(12, 20));

      expect(recorder.sweeps).toEqual([atLocal(12, 10), atLocal(12, 20)]);
    });

    it('records a score-mode delivery with its legacy outcome', async () => {
      const recorder = recordingOutcomes();
      const h = makeHarness({ slice: generateSlice(), outcomes: recorder.hooks });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(12, 10));

      expect(recorder.deliveries).toEqual([
        {
          type: 'delivered',
          deliveredAt: atLocal(12, 10),
          sessionId: session.id,
          gateMode: 'score',
          legacyOutcome: 'generate',
        },
      ]);
    });

    it('records the gate provider and probability for an LLM-gated delivery', async () => {
      const recorder = recordingOutcomes();
      const h = makeHarness({
        slice: withGate(holdSlice(), { mode: 'llm', jevThreshold: 0.6 }),
        llm: new StubLlm(async (req: CompletionRequest) => ({
          content:
            req.system === GATE_SYSTEM_PROMPT
              ? '{"choice":"initiate","pInitiate":0.9}'
              : 'stub thought',
        })),
        outcomes: recorder.hooks,
        startMs: atLocal(10, 30),
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(18, 30));

      expect(recorder.deliveries).toEqual([
        {
          type: 'delivered',
          deliveredAt: atLocal(18, 30),
          sessionId: session.id,
          gateMode: 'llm',
          pInitiate: 0.9,
          legacyOutcome: 'hold',
        },
      ]);
    });

    it('attributes a fail-open delivery to the configured gate mode with a marker (F4)', async () => {
      const recorder = recordingOutcomes();
      const jev: JevProvider = {
        judge: async () => {
          throw new Error('jev down');
        },
      };
      const h = makeHarness({
        slice: withGate(generateSlice(), { mode: 'jev', jevThreshold: 0.6 }),
        jev,
        outcomes: recorder.hooks,
      });
      const session = h.userSession('hi');

      await h.tick(session, atLocal(12, 10));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      expect(recorder.deliveries).toEqual([
        {
          type: 'delivered',
          deliveredAt: atLocal(12, 10),
          sessionId: session.id,
          gateMode: 'jev',
          gateFailed: true,
          legacyOutcome: 'generate',
        },
      ]);
    });

    it('a remembered gate failure still attributes the later delivery to the gate (F4)', async () => {
      // The memo remembers the *failure* for one interval. A tick inside that
      // interval must not re-attribute the delivery to `score`: that would move
      // deliveries from a gate outage into the score bucket of the calibration
      // table. The first tick must not deliver (a delivered tick retires the
      // memo), so its transport fails — which also exercises the retry path.
      const recorder = recordingOutcomes();
      let judgeCalls = 0;
      const jev: JevProvider = {
        judge: async () => {
          judgeCalls += 1;
          throw new Error('jev down');
        },
      };
      let failTransport = true;
      const h = makeHarness({
        slice: withGate(
          generateSlice({ decision: { ...(generateSlice()['decision'] as object), cooldownMinutes: 0 } }),
          { mode: 'jev', jevThreshold: 0.6 },
        ),
        jev,
        outcomes: recorder.hooks,
        startMs: atLocal(12, 0),
        deliveryHandler: async () => {
          if (failTransport) throw new Error('callback down');
        },
      });
      const session = h.userSession('hi');

      // First tick: the gate throws, the tick fails open, and the delivery itself
      // fails — so the failure stays remembered and nothing was sent.
      await h.tick(session, atLocal(12, 10));
      expect(recorder.deliveries).toHaveLength(0);

      // Second tick inside the interval reuses the remembered failure with no
      // gate call, delivers, and must still name the gate that failed.
      failTransport = false;
      await h.tick(session, atLocal(12, 20));

      expect(judgeCalls).toBe(1); // the second tick reused the remembered failure
      expect(recorder.deliveries).toHaveLength(1);
      expect(recorder.deliveries[0]).toMatchObject({ gateMode: 'jev', gateFailed: true });
    });

    it('records a delegate delivery and none when the transport fails', async () => {
      const recorder = recordingOutcomes();
      const h = makeHarness({
        slice: generateSlice({ delivery: { mode: 'delegate' } }),
        deliveryHandler: async () => {
          throw new Error('post failed');
        },
        outcomes: recorder.hooks,
      });
      const session = h.userSession('hi');
      h.clock.nowMs = atLocal(12, 20);
      h.queue.enqueue(makeStub(session.id, atLocal(12, 20), 0.5));

      await h.tick(session, atLocal(12, 30));

      expect(recorder.deliveries).toHaveLength(0);
    });
  });

  describe('utility policy', () => {
    /** A slice with the utility policy on, plus whatever the case needs. */
    function utilitySlice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      const decision = {
        policy: 'utility',
        sendThreshold: 0.5,
        quietHours: { start: '23:30', end: '07:00' },
        timeWindows: [
          { startMinute: 7 * 60, endMinute: 9 * 60, fitness: 1 },
          { startMinute: 9 * 60, endMinute: 18 * 60, fitness: 0.8 },
          { startMinute: 18 * 60, endMinute: 22 * 60, fitness: 1 },
          { startMinute: 22 * 60, endMinute: 23 * 60 + 30, fitness: 0.5 },
        ],
        // The jitter would make "did it send now?" untestable.
        utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
      };
      return { decision: { ...decision, ...overrides } };
    }

    /** A session whose single user message is `hoursAgo` hours old. */
    function quietSession(h: Harness, hoursAgo: number): Session {
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = h.clock.nowMs - hoursAgo * 3_600_000;
      session.lastActivityAt = h.clock.nowMs - hoursAgo * 3_600_000;
      return session;
    }

    it('is not the default: the score policy still runs without `policy`', () => {
      const config = resolveProactiveChatConfig({});
      expect(config.decision.policy).toBe('score');
    });

    it('vetoes a quiet-hours tick with zero LLM calls', async () => {
      const h = makeHarness({ slice: utilitySlice(), startMs: atLocal(23, 0) });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(23, 45));

      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(h.sent).toHaveLength(0);
      const skipped = eventsOf(h, 'proactive:skipped');
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.reason).toBe('veto:quiet_hours');
    });

    it('a veto also stops an LLM emotion assessment from being spent', async () => {
      // The assessment would otherwise run before the policy ever looks at the
      // clock: a vetoed tick must be free in `utility` exactly as it is in
      // `score`.
      const h = makeHarness({
        slice: {
          ...utilitySlice(),
          emotion: { useLlmAssessment: true, userMessageArousalBump: 0.3, interactionSocialNeedReset: 0.1 },
        },
        startMs: atLocal(23, 0),
      });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(23, 45));

      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(h.bundleCalls).toHaveLength(0);
      expect(eventsOf(h, 'proactive:skipped')[0]?.reason).toBe('veto:quiet_hours');
    });

    it('spends nothing while the silence threshold has not been reached', async () => {
      const h = makeHarness({ slice: utilitySlice(), startMs: atLocal(18, 0) });
      const session = quietSession(h, 6);

      await h.tick(session, atLocal(18, 0));

      expect(h.llm.complete).not.toHaveBeenCalled();
      expect(h.sent).toHaveLength(0);
      expect(h.queue.size(session.id)).toBe(0); // no HOLD stub either
    });

    it('sends in a good window once the absence qualifies, with one LLM call', async () => {
      const h = makeHarness({ slice: utilitySlice(), startMs: atLocal(18, 0) });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(18, 0));

      expect(h.sent).toHaveLength(1);
      expect(h.llm.complete).toHaveBeenCalledTimes(1); // generation only
      expect(h.sendLog.get(session.id)).toEqual([atLocal(18, 0)]);
    });

    it('waits rather than sending at a bad moment that has a better one ahead', async () => {
      // 15:30 sits in the 0.8 window; 18:00 (fitness 1) is inside the 3h horizon.
      const h = makeHarness({ slice: utilitySlice({ sendThreshold: 0.6 }), startMs: atLocal(15, 30) });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(15, 30));

      expect(h.sent).toHaveLength(0);
      expect(h.llm.complete).not.toHaveBeenCalled();
      // "wait" is not an event: only a full stop emits `proactive:skipped`.
      expect(eventsOf(h, 'proactive:skipped')).toHaveLength(0);

      // The better window arrives and the send happens.
      await h.tick(session, atLocal(18, 0));
      expect(h.sent).toHaveLength(1);
    });

    it('does not use the HOLD band: no stub is ever enqueued', async () => {
      const h = makeHarness({ slice: utilitySlice({ sendThreshold: 0.99 }), startMs: atLocal(13, 30) });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(13, 30));

      expect(h.queue.size(session.id)).toBe(0);
      expect(eventsOf(h, 'proactive:held')).toHaveLength(0);
    });

    it('a gate defer refuses the send the arithmetic wanted', async () => {
      const jev = new MockJevProvider({ results: { answers: { gate: choiceAnswer('defer', 0.4) } } });
      const audit: JevAuditEntry[] = [];
      const h = makeHarness({
        slice: utilitySlice({ gate: { mode: 'jev', jevThreshold: 0.6, minIntervalMinutes: 15 } }),
        startMs: atLocal(18, 0),
        jev,
        audit: { append: (entry) => audit.push(entry) },
      });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(18, 0));

      expect(jev.requests).toHaveLength(1);
      expect(h.sent).toHaveLength(0);
      expect(h.sendLog.size).toBe(0);
      expect(audit).toHaveLength(1);
      expect(audit[0]?.mappedOutcome).toBe('hold');
    });

    it('a gate initiate lets the send through (and is still one gate call)', async () => {
      const jev = new MockJevProvider({ results: { answers: { gate: choiceAnswer('initiate', 0.9) } } });
      const h = makeHarness({
        slice: utilitySlice({ gate: { mode: 'jev', jevThreshold: 0.6, minIntervalMinutes: 15 } }),
        startMs: atLocal(18, 0),
        jev,
      });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(18, 0));

      expect(jev.requests).toHaveLength(1);
      expect(h.sent).toHaveLength(1);
    });

    it('fails open: a gate error still sends, attributed to the attempted gate', async () => {
      const jev: JevProvider = {
        judge: async () => {
          throw new Error('gate down');
        },
      };
      const recorder = recordingOutcomes();
      const h = makeHarness({
        slice: utilitySlice({ gate: { mode: 'jev', jevThreshold: 0.6 } }),
        startMs: atLocal(18, 0),
        jev,
        outcomes: recorder.hooks,
      });
      const session = quietSession(h, 30);

      await h.tick(session, atLocal(18, 0));

      expect(eventsOf(h, 'jev:error')).toHaveLength(1);
      expect(h.sent).toHaveLength(1);
      expect(recorder.deliveries[0]).toMatchObject({ gateMode: 'jev', gateFailed: true });
    });

    it('an engaged user is contacted sooner than a cold-start one', async () => {
      const store = new Map<string, { engageEwma: number; unansweredStreak: number; resolvedCount: number; mutedUntil: number | null }>();
      const reciprocity = {
        get: (sessionId: string) =>
          store.get(sessionId) ?? { engageEwma: 0.5, unansweredStreak: 0, resolvedCount: 0, mutedUntil: null },
        set: (sessionId: string, state: typeof import('./reciprocity.js').INITIAL_RECIPROCITY) => {
          store.set(sessionId, state);
        },
      };
      const h = makeHarness({ slice: utilitySlice(), startMs: atLocal(18, 0), reciprocity });
      const session = quietSession(h, 9);

      await h.tick(session, atLocal(18, 0));
      expect(h.sent).toHaveLength(0); // 9h < the cold-start 24h

      store.set(session.id, {
        engageEwma: 0.95,
        unansweredStreak: 0,
        resolvedCount: 20,
        mutedUntil: null,
      });
      await h.tick(session, atLocal(18, 0));
      // 9h > the engaged 8h floor. Deliberately 9h, not 8h: the engaged floor
      // and this absence are exactly equal, so the assertion would only pass
      // through the `>=` in `silenceElapsed` — a hair's worth of slack.
      expect(h.sent).toHaveLength(1);
    });

    it('records a resolution into reciprocity and clears the streak on a user message', async () => {
      const store = new Map<string, { engageEwma: number; unansweredStreak: number; resolvedCount: number; mutedUntil: number | null }>();
      const h = makeHarness({
        slice: utilitySlice(),
        startMs: atLocal(18, 0),
        reciprocity: {
          get: (sessionId) =>
            store.get(sessionId) ?? {
              engageEwma: 0.5,
              unansweredStreak: 0,
              resolvedCount: 0,
              mutedUntil: null,
            },
          set: (sessionId, state) => {
            store.set(sessionId, state);
          },
        },
      });

      h.heartbeat.applyResolution('s1', { outcome: 'ignored', latencyMs: 0, resolvedAt: atLocal(18, 0) });
      expect(store.get('s1')).toMatchObject({ unansweredStreak: 1, resolvedCount: 1 });
      expect(store.get('s1')?.engageEwma).toBeLessThan(0.5);

      h.heartbeat.noteUserPresence('s1');
      expect(store.get('s1')?.unansweredStreak).toBe(0);
      // The averaged rate is untouched: one reply is not a track record.
      expect(store.get('s1')?.engageEwma).toBeLessThan(0.5);
    });
  });

  describe('utility-shadow policy', () => {
    it('records what it would have sent and delivers nothing at all', async () => {
      const shadow: Array<{ type: string; sessionId: string; intent: string; actualOutcome: string }> = [];
      const recorder = recordingOutcomes();
      const h = makeHarness({
        slice: {
          decision: {
            policy: 'utility-shadow',
            sendThreshold: 0.05,
            holdThreshold: 0.01,
            quietHours: { start: '23:30', end: '07:00' },
            utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
          },
        },
        startMs: atLocal(18, 0),
        shadow: { append: (event) => shadow.push(event as never) },
        outcomes: recorder.hooks,
      });
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = atLocal(18, 0) - 30 * 3_600_000;
      session.lastActivityAt = atLocal(18, 0) - 30 * 3_600_000;

      await h.tick(session, atLocal(18, 0));

      expect(shadow).toHaveLength(1);
      expect(shadow[0]).toMatchObject({ type: 'would-send', sessionId: session.id, intent: 'resume' });
      // `actualOutcome` is what `score` would have decided at the same moment —
      // with these low thresholds it would also have generated.
      expect(shadow[0]?.actualOutcome).toBe('generate');
      // Nothing shipped: no send, no slot, no delivery line, no LLM call.
      expect(h.sent).toHaveLength(0);
      expect(h.sendLog.size).toBe(0);
      expect(recorder.deliveries).toHaveLength(0);
      expect(h.llm.complete).not.toHaveBeenCalled();
    });

    it('shows a disagreement when score would only have held', async () => {
      const shadow: Array<{ actualOutcome: string }> = [];
      // Both policies read `sendThreshold` (0.5), so they agree on that. They
      // differ on what reaching it means: `score` may hold a stub for a later
      // window, while `utility` looks ahead and picks the best moment itself.
      const h = makeHarness({
        slice: {
          decision: {
            policy: 'utility-shadow',
            sendThreshold: 0.5,
            holdThreshold: 0.45,
            quietHours: { start: '23:30', end: '07:00' },
            utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
          },
        },
        startMs: atLocal(18, 0),
        shadow: { append: (event) => shadow.push(event as never) },
      });
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = atLocal(18, 0) - 30 * 3_600_000;
      session.lastActivityAt = atLocal(18, 0) - 30 * 3_600_000;

      await h.tick(session, atLocal(18, 0));

      // Whatever `score` would have banded, the line is written and nothing ships.
      expect(shadow).toHaveLength(1);
      expect(['generate', 'hold']).toContain(shadow[0]?.actualOutcome);
      expect(h.sent).toHaveLength(0);
    });

    it('records the other half: score would speak and utility declines', async () => {
      // `score`'s intensity is saturated and its silence factor at 30 min is 0.3,
      // so with `sendThreshold: 0.1` it generates at 15:00 (window fitness 0.6).
      // `utility` at the same instant waits for the 18:00 window inside the
      // lookahead horizon. Without this line the stream could only ever show the
      // ticks utility spoke on, making its restraint invisible.
      const shadow: Array<Record<string, unknown>> = [];
      const h = makeHarness({
        slice: {
          decision: {
            policy: 'utility-shadow',
            sendThreshold: 0.1,
            holdThreshold: 0.05,
            quietHours: { start: '23:30', end: '07:00' },
            timeWindows: [
              { startMinute: 7 * 60, endMinute: 9 * 60, fitness: 1 },
              { startMinute: 9 * 60, endMinute: 12 * 60, fitness: 0.6 },
              { startMinute: 12 * 60, endMinute: 18 * 60, fitness: 0.6 },
              { startMinute: 18 * 60, endMinute: 22 * 60, fitness: 1 },
            ],
            utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
          },
        },
        startMs: atLocal(15, 0),
        shadow: { append: (event) => shadow.push(event as never) },
      });
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = atLocal(15, 0) - 30 * 3_600_000;
      session.lastActivityAt = atLocal(15, 0) - 30 * 3_600_000;

      await h.tick(session, atLocal(15, 0));

      expect(shadow).toHaveLength(1);
      expect(shadow[0]).toMatchObject({
        type: 'score-only',
        sessionId: session.id,
        utilityReason: 'better_moment_ahead',
      });
      expect(typeof shadow[0]?.['scoreValue']).toBe('number');
      // Still a dry run.
      expect(h.sent).toHaveLength(0);
      expect(h.llm.complete).not.toHaveBeenCalled();
    });

    it('records nothing on a tick where both policies stay quiet', async () => {
      const shadow: unknown[] = [];
      const h = makeHarness({
        slice: {
          decision: {
            policy: 'utility-shadow',
            sendThreshold: 0.95,
            holdThreshold: 0.9,
            quietHours: { start: '23:30', end: '07:00' },
            utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
          },
        },
        startMs: atLocal(15, 0),
        shadow: { append: (event) => shadow.push(event) },
      });
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = atLocal(15, 0) - 30 * 3_600_000;
      session.lastActivityAt = atLocal(15, 0) - 30 * 3_600_000;

      await h.tick(session, atLocal(15, 0));

      // Silence is not a disagreement; logging every quiet heartbeat would bury
      // the lines the report exists to read.
      expect(shadow).toHaveLength(0);
    });

    it('counts would-be sends, not ticks above the threshold', async () => {
      // The defect this pins: a shadow run never writes the real send log and
      // never records a delivery, so reading those stores made every heartbeat
      // look like a fresh opportunity. `score` then banded `generate` on every
      // tick (its cooldown and caps live in `evaluateGuardrails`) and `utility`
      // never saw `outreach_pending` — a 4-day run reported 2,155 would-be sends
      // where the real policy made 24. The shadow ledger simulates each policy's
      // own post-send bookkeeping; without it these counts scale with the
      // heartbeat rate, which is exactly what the ratios below catch.
      const shadow: Array<Record<string, unknown>> = [];
      const slice = {
        decision: {
          policy: 'utility-shadow',
          sendThreshold: 0.6,
          holdThreshold: 0.3,
          maxPerHour: 2,
          maxPerDay: 8,
          cooldownMinutes: 30,
          noSendAfterActivityMinutes: 5,
          quietHours: { start: '23:30', end: '07:00' },
          utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
        },
      };
      const h = makeHarness({
        slice,
        startMs: atLocal(9, 0),
        shadow: { append: (event) => shadow.push(event as never) },
      });
      const session = h.userSession('hi');
      const last = session.messages[0];
      if (last) last.timestamp = atLocal(9, 0);
      session.lastActivityAt = atLocal(9, 0);

      // Four days at a 60 s heartbeat: 5,760 ticks.
      const start = atLocal(9, 0);
      for (let now = start; now <= start + 4 * 24 * 3_600_000; now += 60_000) {
        await h.tick(session, now);
      }

      const would = shadow.filter((line) => line['type'] === 'would-send');
      const scoreOnly = shadow.filter((line) => line['type'] === 'score-only');
      // `score`'s would-be sends are bounded by its daily cap, not by the tick
      // count. Eight a day for four days is the ceiling; without the shadow ledger
      // this was 1,440 lines in the same window.
      expect(scoreOnly.length).toBeLessThanOrEqual(8 * 4 + 1);
      expect(scoreOnly.length).toBeGreaterThan(0);
      // `utility`'s are bounded by `outreach_pending` and the 24 h engagement
      // window, so a handful at most — not 2,155.
      expect(would.length).toBeLessThanOrEqual(8);
      // And the two are on the same footing: neither count is a multiple of the
      // tick rate.
      expect(would.length + scoreOnly.length).toBeLessThan(100);
    });

    it('never records a send it would not have made', async () => {
      const shadow: unknown[] = [];
      const h = makeHarness({
        slice: { decision: { policy: 'utility-shadow', quietHours: { start: '23:30', end: '07:00' } } },
        startMs: atLocal(18, 0),
        shadow: { append: (event) => shadow.push(event) },
      });
      const session = h.userSession('hi'); // just spoke: far below the threshold

      await h.tick(session, atLocal(18, 0));

      expect(shadow).toHaveLength(0);
      expect(h.sent).toHaveLength(0);
    });
  });

  describe('candidate layer (phase 2)', () => {
    /** A due `followup` candidate. */
    function cand(
      sessionId: string,
      overrides: Record<string, unknown> = {},
    ): OutreachCandidate {
      return {
        id: 'cand-1',
        sessionId,
        intent: 'followup',
        reason: 'they promised a draft',
        evidence: ['m1'],
        createdAt: BASE_MS,
        notBefore: BASE_MS,
        expireAt: BASE_MS + 48 * 3_600_000,
        priority: 1,
        state: 'proposed',
        ...overrides,
      } as OutreachCandidate;
    }

    /** The utility slice this block uses: no jitter, no lookahead, `resume` blocked. */
    const utilitySlice = {
      decision: {
        policy: 'utility' as const,
        sendThreshold: 0.5,
        quietHours: { start: '23:30', end: '07:00' },
        timeWindows: [{ startMinute: 0, endMinute: 24 * 60, fitness: 1 }],
        utility: { lookaheadMinutes: 0, margin: 0.05, jitterMinutes: 0 },
        reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
      },
    };

    /** Hook bundle that records what the pipeline asked of the candidate store. */
    function candidateHooks(sessionId: string, initial: ReturnType<typeof cand>[]) {
      const list = [...initial];
      const sentIds: string[] = [];
      const resolved: string[] = [];
      const gateAnswers: Array<{ id: string; answer: string }> = [];
      const recorded: Array<{ intent: string; at: number }> = [];
      return {
        list,
        sentIds,
        resolved,
        gateAnswers,
        recorded,
        candidates: {
          select: (_sessionId: string, _priors: Record<string, number>, now: number) =>
            list.find((c) => c.state === 'proposed' && now >= c.notBefore && now < c.expireAt),
          applyGateAnswer: (_sessionId: string, id: string, answer: 'defer' | 'silent') => {
            gateAnswers.push({ id, answer });
          },
          markSent: (_sessionId: string, id: string) => {
            sentIds.push(id);
            const entry = list.find((c) => c.id === id);
            if (entry !== undefined) entry.state = 'sent';
          },
          markResolved: () => {
            resolved.push(sessionId);
          },
          prune: () => {},
        } satisfies HeartbeatDeps['candidates'],
        intentSends: {
          counts: () => ({ today: 0, week: 0 }),
          record: (_sessionId: string, intent: string, at: number) => {
            recorded.push({ intent, at });
          },
        } satisfies HeartbeatDeps['intentSends'],
        intentPriors: {
          get: (_sessionId: string, _intent: string, fallback: number) => fallback,
          update: () => {},
          all: () => ({}),
        } satisfies HeartbeatDeps['intentPriors'],
      };
    }

    /** A session whose last user message is old enough that no guardrail vetoes. */
    function quietSession(h: Harness) {
      const session = h.userSession('I will send the draft');
      const last = session.messages[0];
      if (last) last.timestamp = BASE_MS - 30 * 3_600_000;
      session.lastActivityAt = BASE_MS - 30 * 3_600_000;
      return session;
    }

    it('sends the selected candidate under its intent, marks it sent, and records the intent quota', async () => {
      const hooks = candidateHooks('s1', []);
      const h = makeHarness({
        slice: utilitySlice,
        startMs: BASE_MS,
        candidates: hooks.candidates,
        intentSends: hooks.intentSends,
        intentPriors: hooks.intentPriors,
      });
      const session = quietSession(h);
      hooks.list.push(cand(session.id));

      await h.tick(session, BASE_MS);

      // The send happened through the ordinary speak path, under the intent.
      expect(h.sent).toHaveLength(1);
      const thought = h.events.find((event) => event.topic === 'proactive:thought');
      expect(thought?.payload).toMatchObject({ intent: 'followup', candidateId: 'cand-1' });

      // The candidate was retired by the delivery and its intent counted, so a
      // second tick cannot re-send it.
      expect(hooks.sentIds).toEqual(['cand-1']);
      expect(hooks.recorded).toHaveLength(1);
      expect(hooks.recorded[0]?.intent).toBe('followup');

      await h.tick(session, BASE_MS + 60_000);
      expect(h.sent).toHaveLength(1);
    });

    it('folds a gate refusal back into the candidate instead of sending', async () => {
      const hooks = candidateHooks('s1', []);
      const audit: JevAuditEntry[] = [];
      const h = makeHarness({
        slice: {
          ...utilitySlice,
          decision: {
            ...utilitySlice.decision,
            gate: { mode: 'llm', jevThreshold: 0.6, minIntervalMinutes: 15 },
          },
        },
        startMs: BASE_MS,
        // The gate goes through `ctx.llm`: one strict-JSON answer is enough.
        llm: new StubLlm(async () => ({ content: '{"choice":"silent","pInitiate":0.1}' })),
        audit: { append: (entry) => audit.push(entry) },
        candidates: hooks.candidates,
        intentSends: hooks.intentSends,
        intentPriors: hooks.intentPriors,
      });
      const session = quietSession(h);
      hooks.list.push(cand(session.id));

      await h.tick(session, BASE_MS);

      expect(h.sent).toHaveLength(0);
      expect(hooks.gateAnswers).toEqual([{ id: 'cand-1', answer: 'silent' }]);
      // The audit line carries the phase-2 context, so a refused candidate is
      // attributable in the stream.
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        policy: 'utility',
        intent: 'followup',
        candidateId: 'cand-1',
      });
      expect(audit[0]?.utility).toMatchObject({ threshold: 0.5 });
    });

    it('does not send when the only candidate is blocked by its intent quota', async () => {
      const hooks = candidateHooks('s1', []);
      const h = makeHarness({
        slice: utilitySlice,
        startMs: BASE_MS,
        candidates: {
          ...hooks.candidates,
          // A store that keeps offering the candidate: the policy must still
          // refuse it on the quota, which is what the real `select` prevents.
          select: () => hooks.list[0],
        },
        intentSends: {
          counts: () => ({ today: 3, week: 3 }),
          record: () => {},
        },
        intentPriors: hooks.intentPriors,
      });
      const session = quietSession(h);
      hooks.list.push(cand(session.id));

      await h.tick(session, BASE_MS);

      expect(h.sent).toHaveLength(0);
    });
  });
});
