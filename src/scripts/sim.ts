/**
 * Baseline simulation for the proactive-chat heartbeat (design doc §3.1, §7.3).
 *
 * Drives the real {@link Heartbeat} — guardrails, score, HOLD queue, gate memo —
 * with an injected clock and in-memory stores, one tick per heartbeat interval,
 * through a week of scripted user behaviour. No runtime is booted and nothing
 * touches disk: the LLM is a stub, and the host's part (hermes marking activity
 * after each turn) is scripted too.
 *
 * Each scenario carries the numbers it produced when it was written down. A
 * change to the decision code that moves them fails the suite, so a drift in send
 * pacing or in gate call volume is caught before it reaches a deployment. Run
 * with `npm run sim`; the exit code is 1 on a mismatch.
 *
 * Every clock is pinned to UTC through `timezone.user`, so the numbers hold on
 * any machine.
 */

import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Message, Session } from '../core/types.js';
import {
  applyUserMessageCoupling,
  EmotionStore,
} from '../builtins/proactive-chat/emotion.js';
import { Heartbeat } from '../builtins/proactive-chat/heartbeat.js';
import { ActivityWindow } from '../builtins/proactive-chat/heat.js';
import { initialRhythm, RhythmStore, RHYTHM_CELLS } from '../builtins/proactive-chat/rhythm.js';
import { CandidateStore, IntentSendLog } from '../builtins/proactive-chat/candidates.js';
import { IntentPriorStore, candidateWindow } from '../builtins/proactive-chat/intent.js';
import { DelayedQueue } from '../builtins/proactive-chat/delayed-queue.js';
import { GATE_SYSTEM_PROMPT } from '../builtins/proactive-chat/prompts.js';
import { resolveProactiveChatConfig } from '../builtins/proactive-chat/config.js';
import {
  applyOutcome,
  ReciprocityStore,
  type ReciprocityConfig,
} from '../builtins/proactive-chat/reciprocity.js';
import { SendLog } from '../builtins/proactive-chat/sends.js';
import type {
  EmotionState,
  ProactiveChatResolvedConfig,
  ProactiveDeliveryMode,
  ProactivePolicy,
} from '../builtins/proactive-chat/types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** How long a delivery stays open before it is resolved `ignored`. */
const ENGAGEMENT_WINDOW = 24 * HOUR;

/** What the scripted LLM answers when the gate asks. */
export type SimGateAnswer = 'defer' | 'silent';

/** How one simulation is driven. */
export interface SimOptions {
  days: number;
  /** One `tick` per interval, as the scheduler would fire it. */
  intervalMs: number;
  deliveryMode: ProactiveDeliveryMode;
  /**
   * The host's blank activity marker, arriving this long after each outreach
   * (hermes fires `on_session_end` once the turn ends). Refreshes the session's
   * last-activity time without coupling emotion.
   */
  activityEchoMs?: number;
  /** The user replies this long after every outreach. */
  replyAfterOutreachMs?: number;
  /**
   * A reactive user: decide per outreach whether (and how fast) they answer.
   * Takes precedence over `replyAfterOutreachMs` when set. This is what makes
   * intrusiveness *cost* something — a fixed "always reply" model can never show
   * that a noisier policy is worse, because it answers everything. A factory, so
   * two runs never share the model's memory (see {@link SimReplyModelFactory}).
   */
  replyModel?: SimReplyModelFactory;
  /** Further user messages, as offsets from the first one. */
  replyOffsetsMs?: number[];
  /** Gate mode: off (plain `score`), or `llm` answering one fixed verdict. */
  gate?: SimGateAnswer;
  /**
   * Which sending policy runs. `score` (the default) is the original pipeline;
   * `utility` runs the adaptive-silence policy of phase 1.
   */
  policy?: ProactivePolicy;
  /**
   * Phase 2: scripted candidates the digest would have produced, keyed by the
   * send number they should precede (1 = before the first send). Each entry is a
   * candidate intent with its offsets; the scenario's script stands in for the
   * digest, since `runSimulation` drives `Heartbeat` directly and never calls a
   * model.
   */
  candidateScript?: SimCandidateScript;
  /**
   * Phase 3: seed the rhythm histogram before the run so a scenario can pin where
   * a send lands relative to the user's own habit. Absent means a cold-start
   * histogram, whose multiplier is exactly 1.
   */
  rhythmSeed?: { weekday: number; hour: number; count: number }[];
  /**
   * Phase 3: scripted activity in *other* sessions. `busy` writes two user
   * messages (the busy guard), `boundary` finishes a turn (the bonus). Exists so
   * the heat wiring can be pinned without driving a second session.
   */
  otherActivity?: SimOtherActivity[];
  /** Extra raw config slice, merged over the scenario's defaults. */
  configOverrides?: Record<string, unknown>;
}

/** One scripted candidate for {@link SimOptions.candidateScript}. */
export interface ScriptedCandidate {
  intent: 'followup' | 'fulfillment' | 'event' | 'care' | 'share';
  reason: string;
  /** Offset from the scenario start at which the candidate becomes due. */
  notBeforeMinutes: number;
  expireMinutes: number;
  priority: number;
  /** Offset from the scenario start at which the digest would have proposed it. */
  createdAfterMinutes: number;
}

/**
 * How the scripted digest behaves. A list of candidates, or a function of the
 * send number so a scenario can propose one after each outreach.
 */
export type SimCandidateScript = readonly ScriptedCandidate[];

/** A reaction label the scripted digest attaches to a resolution, in order. */
export type SimReactionScript = readonly ('positive' | 'neutral' | 'dismissive' | 'negative')[];

/** One scripted observation in another session (phase 3 heat). */
export interface SimOtherActivity {
  /** Offset from the scenario start, in minutes. */
  atMinutes: number;
  kind: 'busy' | 'boundary';
}

/** What one outreach's answer looks like. */
export interface SimReply {
  /** How long after the outreach the user answers; `undefined` means they do not. */
  afterMs?: number;
}

/** A scripted user's reaction to one outreach, by its 1-based index. */
export type SimReplyModel = (outreachIndex: number, at: number) => SimReply;

/**
 * A *factory* for a reply model, not a model.
 *
 * A user model that remembers what it has already been sent (an attention
 * budget) is stateful, and one instance shared between two runs leaks that state
 * across them: the first run's outreach times silently decide the second run's
 * replies. `runSimulation` calls the factory once per run so each simulation
 * starts from a fresh user.
 */
export type SimReplyModelFactory = () => SimReplyModel;

/** What a simulation produced. */
export interface SimResult {
  sends: number;
  /** Every send as `Day HH:MM` (UTC). */
  sendTimes: string[];
  /**
   * The same sends as epoch milliseconds, in order.
   *
   * `sendTimes` is for eyeballing a baseline; this is for arithmetic — a
   * cadence invariant (`minGap ≥ 8h`) cannot be measured across a day/week
   * boundary from `Day HH:MM` strings, so the numeric stamps exist for that.
   */
  sendTimestamps: number[];
  /** Each send's intent, in order, so a baseline can pin what was sent. */
  sendIntents: string[];
  firstSend: string | undefined;
  /** Gate judgments actually made (calls to the gate). */
  gateCalls: number;
  /** Every LLM call of any kind. */
  llmCalls: number;
  heldEvents: number;
  maxQueue: number;
  /** Sends whose intent was not the `resume` fallback. */
  candidateSends: number;
  /**
   * How the outcome stream resolved each delivery.
   *
   * IMPORTANT — the attribution is FIFO, exactly like the plugin's
   * `OutcomeTracker`: a user message resolves the session's **earliest**
   * unresolved delivery, not necessarily the one it was answering. With two
   * sends a day, a reply to the 07:00 message can therefore be booked against the
   * previous evening's 18:00 one. `engaged`/`ignored` are counts of *resolution
   * lines*, not of "the user answered that particular outreach", and the latency
   * figures inherit the same skew. Used by the paired acceptance run only as a
   * like-for-like comparison between two policies measured the same way.
   */
  engaged: number;
  ignored: number;
  /** Every `resolved` outcome the run produced, in order (for latency stats). */
  resolutions: { outcome: 'engaged' | 'ignored'; latencyMs: number }[];
}

/** The numbers a scenario must reproduce. */
export interface SimExpectation {
  sends: number;
  firstSend?: string;
  /** Exact gate call count, when the count is what the scenario is about. */
  gateCalls?: number;
  /** Ceiling on gate calls per day. */
  gateCallsPerDayMax?: number;
  /**
   * HOLD events. For B/F/G the send pacing is deliberately identical, so without
   * this the three would pin the same thing three times: the held count is what
   * distinguishes "ignored", "answered" and "answered late".
   */
  heldEvents?: number;
  /** Phase 2: how many sends came from a candidate rather than `resume`. */
  candidateSends?: number;
  /** Phase 2: the intent of every send, in order. */
  sendIntents?: readonly string[];
}

/** A named, scripted week. */
export interface SimScenario {
  id: string;
  description: string;
  /** When the user last spoke before the silence (ms since epoch, UTC). */
  startAt: number;
  options: SimOptions;
  expected: SimExpectation;
}

function monday(hour: number, minute = 0): number {
  // 2026-11-02 is a Monday.
  return Date.UTC(2026, 10, 2, hour, minute, 0);
}

function timestamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${WEEKDAYS[date.getUTCDay()]} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

/**
 * Shortest gap between two consecutive sends, in hours.
 *
 * Lives here rather than in the test because a cadence invariant measured
 * across day/week boundaries has to use the numeric stamps, and the
 * `Day HH:MM` strings cannot express a gap that spans midnight or a week.
 * Returns `Infinity` for fewer than two sends — "no gap exists" is not the
 * same claim as "the gap is large".
 */
export function minGapHours(result: { sendTimestamps: number[] }): number {
  const stamps = result.sendTimestamps;
  if (stamps.length < 2) return Number.POSITIVE_INFINITY;
  return Math.min(
    ...stamps.slice(1).map((t, index) => (t - (stamps[index] ?? t)) / 3_600_000),
  );
}

/**
 * Run one scripted simulation through the real pipeline and return what it did.
 * Deterministic: the clock only moves when the loop advances it.
 */
export async function runSimulation(startAt: number, options: SimOptions): Promise<SimResult> {
  let now = startAt;
  // Decision is assembled once and merged key by key: the previous spread of
  // three separate `{ decision: ... }` objects meant the last one silently
  // discarded the others (`gate` lost `policy`, `configOverrides` lost both).
  const overrides = options.configOverrides ?? {};
  const decisionOverride = (overrides['decision'] ?? {}) as Record<string, unknown>;
  const config = resolveProactiveChatConfig({
    timezone: { user: 'UTC' },
    heartbeat: { intervalMs: options.intervalMs },
    delivery: { mode: options.deliveryMode },
    ...overrides,
    decision: {
      ...(options.gate === undefined ? {} : { gate: { mode: 'llm', jevThreshold: 0.4 } }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...decisionOverride,
    },
  }) as ProactiveChatResolvedConfig;

  const emotion = new EmotionStore({ now: () => now, config: config.emotion });
  const queue = new DelayedQueue({
    now: () => now,
    maxSize: config.delayedQueue.maxSize,
    maxAgeHours: config.delayedQueue.maxAgeHours,
  });
  const sends = new SendLog();
  // The one session every scenario follows. Only `tick` reads it.
  const session: Session = {
    id: 'sim',
    createdAt: startAt,
    lastActivityAt: startAt,
    messages: [],
    metadata: {},
  };
  const result: SimResult = {
    sends: 0,
    sendTimes: [],
    sendTimestamps: [],
    sendIntents: [],
    firstSend: undefined,
    gateCalls: 0,
    llmCalls: 0,
    heldEvents: 0,
    maxQueue: 0,
    candidateSends: 0,
    engaged: 0,
    ignored: 0,
    resolutions: [],
  };

  // Reciprocity is driven by the outcome stream: a delivery stays open until the
  // user answers it or the engagement window closes. The loop below does what
  // `OutcomeTracker` does in the plugin — resolve the earliest open delivery on
  // a user message, expire the rest — so the adaptive threshold sees the same
  // evidence it would in production.
  const reciprocity = new ReciprocityStore();
  const reciprocityConfig: ReciprocityConfig = {
    ewmaAlpha: config.decision.reciprocity.ewmaAlpha,
    engagementWindowMs: ENGAGEMENT_WINDOW,
    negativeCooldownMs: config.decision.reciprocity.negativeCooldownDays * DAY,
  };
  /** Deliveries awaiting an answer, oldest first. */
  const openDeliveries: number[] = [];

  // Phase 2: the scripted digest's candidates. `runSimulation` drives the
  // `Heartbeat` directly and never calls a model, so the script stands in for
  // what `parseDigest` would have accepted — same intents, offsets and windows.
  const candidateStore = new CandidateStore();
  const intentPriors = new IntentPriorStore();
  const intentSends = new IntentSendLog();
  const scriptedCandidates = options.candidateScript ?? [];
  /** The indices of scripted candidates already proposed. */
  const proposed = new Set<number>();
  const proposeDue = (at: number): void => {
    for (const [index, script] of scriptedCandidates.entries()) {
      if (proposed.has(index)) continue;
      if (at < startAt + script.createdAfterMinutes * MINUTE) continue;
      proposed.add(index);
      const notBefore = startAt + script.notBeforeMinutes * MINUTE;
      const window = candidateWindow(
        at,
        config.decision.intents[script.intent],
        script.notBeforeMinutes,
        script.expireMinutes,
      );
      candidateStore.add(session.id, [
        {
          id: `sim-${index + 1}`,
          sessionId: session.id,
          intent: script.intent,
          reason: script.reason,
          evidence: [`u${startAt}`],
          createdAt: at,
          notBefore: Math.max(window.notBefore, notBefore),
          expireAt: window.expireAt,
          priority: script.priority,
          state: 'proposed',
        },
      ]);
    }
  };

  /** Record a resolution, exactly as the plugin's `applyResolution` would. */
  const resolve = (deliveredAt: number, engaged: boolean, at: number): void => {
    const latencyMs = Math.max(0, at - deliveredAt);
    result.resolutions.push({ outcome: engaged ? 'engaged' : 'ignored', latencyMs });
    if (engaged) result.engaged += 1;
    else result.ignored += 1;
    reciprocity.set(
      session.id,
      applyOutcome(
        reciprocity.get(session.id),
        {
          outcome: engaged ? 'engaged' : 'ignored',
          latencyMs,
          resolvedAt: at,
        },
        reciprocityConfig,
      ),
    );
  };

  /** Close expired deliveries, the lazy sweep the plugin runs each tick. */
  const sweep = (at: number): void => {
    while (openDeliveries.length > 0 && at - (openDeliveries[0] as number) > ENGAGEMENT_WINDOW) {
      const deliveredAt = openDeliveries.shift() as number;
      resolve(deliveredAt, false, at);
    }
  };

  /** Scheduled host activity markers and user replies, as absolute times. */
  const echoes: number[] = [];
  const replies: number[] = [...(options.replyOffsetsMs ?? [])].map((offset) => startAt + offset);

  /** The kernel's user-message path: append, then the plugin's emotion coupling. */
  const userMessage = (at: number): void => {
    session.messages.push({ id: `u${at}`, sessionId: 'sim', role: 'user', content: 'hi', timestamp: at });
    session.lastActivityAt = at;
    emotion.set(
      session.id,
      applyUserMessageCoupling(emotion.get(session.id, at), {
        userMessageArousalBump: config.emotion.userMessageArousalBump,
        interactionSocialNeedReset: config.emotion.interactionSocialNeedReset,
      }),
    );
    // A user message is engagement: answer the earliest open delivery, and end
    // the consecutive-unanswered streak.
    const deliveredAt = openDeliveries.shift();
    if (deliveredAt !== undefined) {
      resolve(deliveredAt, true, at);
    } else {
      const state = reciprocity.get(session.id);
      if (state.unansweredStreak !== 0) {
        reciprocity.set(session.id, { ...state, unansweredStreak: 0 });
      }
    }
  };
  userMessage(startAt);

  /** The intent of the delivery just recorded, read by the send hook above. */
  let lastDeliveredIntent: string = 'resume';

  // Phase 3: the learned histogram and the cross-session activity window. The
  // seed builds a settled habit in one cell so a scenario can ask "does the send
  // land in the cell the user actually writes in?" rather than at a window edge.
  const rhythmStore = new RhythmStore();
  if (options.rhythmSeed !== undefined) {
    const counts = [...initialRhythm(startAt).counts];
    let total = 0;
    for (const seed of options.rhythmSeed) {
      const cell = (seed.weekday * 24 + seed.hour) % RHYTHM_CELLS;
      counts[cell] = (counts[cell] ?? 0) + seed.count;
      total += seed.count;
    }
    rhythmStore.restore(session.id, { counts, samples: total, updatedAt: startAt });
  }
  const activity = new ActivityWindow();
  // One user per run: the model remembers when it last answered, and sharing it
  // across runs would let one run's outreach times decide another's replies.
  const replyModel = options.replyModel?.();

  const heartbeat = new Heartbeat({
    config,
    now: () => now,
    emotion,
    queue,
    sends: {
      recent: (sessionId, atMs) => sends.recent(sessionId, atMs),
      record: (sessionId, atMs) => sends.record(sessionId, atMs),
    },
    llm: {
      complete: async (request) => {
        result.llmCalls += 1;
        if (request.system === GATE_SYSTEM_PROMPT) {
          result.gateCalls += 1;
          const answer =
            options.gate === 'silent'
              ? { choice: 'silent', pInitiate: 0.2 }
              : { choice: 'defer', pInitiate: 0.3 };
          return { content: JSON.stringify(answer) };
        }
        return { content: 'Hey, thinking of you!' };
      },
    },
    reciprocity: {
      get: (sessionId) => reciprocity.get(sessionId),
      set: (sessionId, state) => reciprocity.set(sessionId, state),
    },
    // Phase 3: rhythm and heat. Both read through the same stores the plugin
    // feeds, so the sim sees exactly what production would.
    rhythm: {
      get: (sessionId, atMs, halfLifeDays) => rhythmStore.get(sessionId, atMs, halfLifeDays),
      record: (sessionId, at, halfLifeDays, timeZone) =>
        rhythmStore.record(sessionId, at, halfLifeDays, timeZone),
    },
    activity: {
      snapshot: (atMs) => {
        // The scripted "other session" is a live stream, not a fixed list: heat
        // reads the *recent* window, so the entries have to be generated relative
        // to the tick's clock rather than seeded once at the start.
        for (const entry of options.otherActivity ?? []) {
          const at = startAt + entry.atMinutes * MINUTE;
          if (at > atMs) break;
          if (atMs - at > 10 * MINUTE) continue;
          if (entry.kind === 'busy') {
            activity.noteUserMessage('other', at - MINUTE);
            activity.noteUserMessage('other', at);
          } else {
            activity.noteTurnEnd('other', at);
          }
        }
        return activity.snapshot(atMs);
      },
    },
    // Phase 2: the candidate store, its priors and the per-intent send log. The
    // scripted digest `proposeDue`s candidates before each tick below.
    candidates: {
      select: (sessionId, priors, atMs, thresholds, blocked) =>
        candidateStore.select(sessionId, priors, atMs, thresholds, blocked),
      applyGateAnswer: (sessionId, id, answer, atMs, baseIntervalMs) =>
        candidateStore.applyGateAnswer(sessionId, id, answer, atMs, baseIntervalMs),
      markSent: (sessionId, id) => candidateStore.markSent(sessionId, id),
      markResolved: (sessionId) => candidateStore.markResolved(sessionId),
      prune: (atMs) => candidateStore.prune(atMs),
    },
    intentPriors: {
      get: (sessionId, intent, fallback) => intentPriors.get(sessionId, intent, fallback),
      update: (sessionId, intent, target, fallbackPrior, alpha) =>
        intentPriors.update(sessionId, intent, target, fallbackPrior, alpha),
      all: (sessionId) => intentPriors.all(sessionId),
    },
    intentSends: {
      counts: (sessionId, intent, atMs) => intentSends.counts(sessionId, intent, atMs),
      record: (sessionId, intent, atMs) => intentSends.record(sessionId, intent, atMs),
    },
    // The pipeline's view of the outcome stream: record, sweep, and answer
    // "is one still open?", which is what withholds a second greeting.
    outcomes: {
      recordDelivered: (event) => {
        openDeliveries.push(event.deliveredAt);
        lastDeliveredIntent = event.intent ?? 'resume';
      },
      sweep: (at) => {
        sweep(at);
      },
      hasPending: () => openDeliveries.length > 0,
    },
    bundle: () => ({
      sessionId: session.id,
      tailMessages: session.messages.slice(-20),
      stimuli: [],
      recentProactive: [],
      emotion: emotion.peek(session.id) as EmotionState,
      timeOfDay: 'sim',
    }),
    send: async (sessionId, content) => {
      // Mirrors `runtime.send`: the agent message lands and the session's
      // last-activity time moves with it.
      const message: Message = { id: `a${now}`, sessionId, role: 'agent', content, timestamp: now };
      session.messages.push(message);
      session.lastActivityAt = now;
      return message;
    },
    emit: (topic, payload) => {
      if (topic === 'proactive:thought' || topic === 'proactive:delegate') {
        result.sends += 1;
        result.sendTimes.push(timestamp(now));
        result.sendTimestamps.push(now);
        result.firstSend ??= timestamp(now);
        // The intent rides the event now, so no side channel is needed.
        const intent = (payload as { intent?: string }).intent ?? 'resume';
        result.sendIntents.push(intent);
        if (intent !== 'resume') result.candidateSends += 1;
        // The `delivered` line is written through `outcomes.recordDelivered`.
        if (options.activityEchoMs !== undefined) echoes.push(now + options.activityEchoMs);
        // A reactive model answers each outreach on its own terms; the fixed-offset
        // option is the degenerate "always answer" case.
        if (replyModel !== undefined) {
          const reply = replyModel(result.sends, now);
          if (reply.afterMs !== undefined) replies.push(now + reply.afterMs);
        } else if (options.replyAfterOutreachMs !== undefined) {
          replies.push(now + options.replyAfterOutreachMs);
        }
      } else if (topic === 'proactive:held') {
        result.heldEvents += 1;
      }
    },
    isStopped: () => false,
  });

  const end = startAt + options.days * DAY;
  /** The earliest scheduled time that has arrived, or `undefined`. */
  const due = (list: number[]): number | undefined => {
    // Lists stay nearly sorted; a full sort per step is cheap at these sizes.
    list.sort((a, b) => a - b);
    return list.length > 0 && list[0]! <= now ? list.shift() : undefined;
  };
  for (now = startAt; now <= end; now += options.intervalMs) {
    sweep(now);
    // The scripted digest proposes before the tick that could act on it, the
    // same ordering the plugin uses (digests run before the session loop).
    proposeDue(now);
    // Host activity first: it only moves the silence clock.
    for (let event = due(echoes); event !== undefined; event = due(echoes)) {
      session.lastActivityAt = event;
    }
    for (let event = due(replies); event !== undefined; event = due(replies)) userMessage(event);
    await heartbeat.tick(session, now);
    result.maxQueue = Math.max(result.maxQueue, queue.size(session.id));
  }
  return result;
}

/** Every baseline scenario runs a week. */
const WEEK = 7;
/** How long after an outreach the host reports that its turn has ended. */
const ACTIVITY_MARKER = 5 * MINUTE;

const PLAIN_DELEGATE: SimOptions = { days: WEEK, intervalMs: MINUTE, deliveryMode: 'delegate' };
const DELEGATE_WITH_MARKER: SimOptions = { ...PLAIN_DELEGATE, activityEchoMs: ACTIVITY_MARKER };

/**
 * The baseline scenarios (design doc §3.1). A–G pin send pacing; G1 and G3 pin
 * how often the gate is asked — before the gate memo they made 6,626 and
 * 265,071 calls in this week.
 */
export const SIM_SCENARIOS: readonly SimScenario[] = [
  {
    id: 'A',
    description: 'delegate, no host activity marker; user last spoke Mon 09:00, never replies',
    startAt: monday(9),
    options: PLAIN_DELEGATE,
    expected: { sends: 42, firstSend: 'Mon 18:00' },
  },
  {
    id: 'B',
    description: 'delegate, activity marker after each outreach; Mon 09:00; never replies',
    startAt: monday(9),
    options: DELEGATE_WITH_MARKER,
    // `heldEvents` distinguishes B from F and G, whose send pacing is identical.
    expected: { sends: 14, firstSend: 'Mon 18:00', heldEvents: 28 },
  },
  {
    id: 'C',
    description: 'self mode, the send itself moves the silence clock; Mon 09:00; never replies',
    startAt: monday(9),
    options: { ...PLAIN_DELEGATE, deliveryMode: 'self' },
    expected: { sends: 14, firstSend: 'Mon 18:00' },
  },
  {
    id: 'D',
    description: 'delegate, no activity marker; user last spoke Mon 20:00, never replies',
    startAt: monday(20),
    options: PLAIN_DELEGATE,
    expected: { sends: 41, firstSend: 'Tue 07:00' },
  },
  {
    id: 'E',
    description: 'delegate, activity marker after each outreach; Mon 20:00; never replies',
    startAt: monday(20),
    options: DELEGATE_WITH_MARKER,
    expected: { sends: 14, firstSend: 'Tue 07:00' },
  },
  {
    id: 'F',
    description: 'delegate, activity marker; the user replies 10 min after every outreach',
    startAt: monday(9),
    options: { ...DELEGATE_WITH_MARKER, replyAfterOutreachMs: 10 * MINUTE },
    // Same sends as B, fewer HOLD ticks: an answered outreach resets socialNeed.
    expected: { sends: 14, firstSend: 'Mon 18:00', heldEvents: 21 },
  },
  {
    id: 'G',
    description: 'delegate, activity marker; the user ignores everything until day 3',
    startAt: monday(9),
    options: { ...DELEGATE_WITH_MARKER, replyOffsetsMs: [3 * DAY] },
    // Between B and F: the day-3 reply resets once, not every time.
    expected: { sends: 14, firstSend: 'Mon 18:00', heldEvents: 27 },
  },
  {
    id: 'G1',
    description: 'gate always answers defer; activity marker; 60 s heartbeat',
    startAt: monday(9),
    options: { ...DELEGATE_WITH_MARKER, gate: 'defer' },
    // Roughly one judgment per eligible hour: the state never changes here, so
    // every call is the memo's hourly re-judge.
    expected: { sends: 0, gateCalls: 116, gateCallsPerDayMax: 50 },
  },
  {
    id: 'G3',
    description: 'gate always answers defer; activity marker; 1.5 s heartbeat',
    startAt: monday(9),
    options: { ...DELEGATE_WITH_MARKER, gate: 'defer', intervalMs: 1_500 },
    // The same count as G1: a faster heartbeat no longer means more gate calls.
    expected: { sends: 0, gateCalls: 116, gateCallsPerDayMax: 50 },
  },
  // Phase 1: the utility policy. Measured, not designed — see the doc's §7.3.
  {
    id: 'U1',
    description: 'utility; the user never answers; 4 weeks',
    startAt: monday(9),
    options: { days: WEEK * 4, intervalMs: 5 * MINUTE, deliveryMode: 'delegate', policy: 'utility' },
    // The acceptance criterion of §8.2: at most two greetings in a silence
    // episode, further apart each time, then quiet. The second comes after the
    // first is swept as ignored (24h) and the threshold has doubled to 48h.
    expected: { sends: 2, firstSend: 'Tue 09:10' },
  },
  {
    id: 'U2',
    description: 'utility; the user answers 5 min after every outreach; 2 weeks',
    startAt: monday(9),
    options: {
      days: WEEK * 2,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      replyAfterOutreachMs: 5 * MINUTE,
    },
    // The other half of §8.2: a user who always answers no longer slips under
    // the user model's 8h spacing floor. The 8h floor binds, so the cadence is
    // set by the 07:00/18:00 windows (11h/13h apart), at most three contacts a
    // day — see the U2 contract in `sim.test.ts`.
    expected: { sends: 26, firstSend: 'Tue 09:10' },
  },
  // Phase 2: the candidate layer. The scripted digest stands in for the model,
  // so these pin the *policy* — which candidate wins, and that a candidate send
  // is attributed to its intent — not the digest's own wording.
  {
    id: 'C1',
    description: 'utility + one due followup candidate; the user never answers; 1 week',
    startAt: monday(9),
    options: {
      days: WEEK,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      candidateScript: [
        {
          intent: 'followup',
          reason: 'They promised a draft.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 48 * 60,
          priority: 1,
        },
      ],
      configOverrides: {
        // A month of silence keeps `resume` out of the way entirely, so every
        // send below is the candidate's.
        decision: {
          reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
        },
      },
    },
    // The candidate clears its intent's bar inside the first 0.8 window at the
    // first tick after it is proposed (Mon 09:05) and is sent once; nothing
    // follows it, because a sent candidate is retired and the scripted digest
    // has no replacement.
    expected: { sends: 1, firstSend: 'Mon 09:05', candidateSends: 1, sendIntents: ['followup'] },
  },
  {
    id: 'C2',
    description: 'utility + a care candidate and a followup candidate, same window; 1 week',
    startAt: monday(9),
    options: {
      days: WEEK,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      candidateScript: [
        {
          intent: 'followup',
          reason: 'They promised a draft.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 48 * 60,
          priority: 1,
        },
        {
          intent: 'care',
          reason: 'They sounded stressed.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 48 * 60,
          // Equal priority on purpose: the ranking must then fall back to the
          // intent prior. `care`'s 0.5 × 1.0 = 0.5 puts it at its θ (0.45), so it
          // *is* reachable — this is a pure ranking scenario now: followup
          // (1 × 0.8 = 0.8) wins and care stays queued.
          priority: 1,
        },
      ],
      configOverrides: {
        decision: {
          reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
        },
      },
    },
    // Ranking is deterministic: care (1.0 × 0.5 prior = 0.5) and followup
    // (1.0 × 0.8 prior = 0.8) share a priority, so the followup wins on value and
    // goes out first; the care candidate follows on a later tick. The order in
    // `sendIntents` is what pins the ranking.
    expected: {
      sends: 2,
      firstSend: 'Mon 09:05',
      candidateSends: 2,
      sendIntents: ['followup', 'care'],
    },
  },
  {
    id: 'C3',
    description: 'utility + one care candidate, whose cold-start prior sits just above its θ',
    startAt: monday(9),
    options: {
      days: WEEK,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      candidateScript: [
        {
          intent: 'care',
          reason: 'They sounded stressed.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 24 * 60,
          priority: 1,
        },
      ],
      configOverrides: {
        decision: {
          reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
        },
      },
    },
    // `care` θ is 0.45 against a 0.5 cold-start prior: value 0.5 clears it, so the
    // intent can fire once before any feedback exists. If θ sat above the prior
    // (as the design doc's 0.7 did) the intent would be dead forever — its prior
    // only moves on a *send* of that intent.
    expected: { sends: 1, firstSend: 'Mon 09:05', candidateSends: 1, sendIntents: ['care'] },
  },
  // Phase 3: the moment-quality extension. Both scenarios put the candidate layer
  // under a learned (or scripted) picture of the user's own habits.
  {
    id: 'R1',
    description: 'utility + a candidate, with the rhythm histogram teaching a 19:00 habit; 1 week',
    startAt: monday(9),
    options: {
      days: WEEK,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      candidateScript: [
        {
          intent: 'followup',
          reason: 'They promised a draft.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 48 * 60,
          priority: 1,
        },
      ],
      // 60 messages at Monday 19:00 and 20:00: a settled evening habit.
      rhythmSeed: [
        { weekday: 1, hour: 19, count: 60 },
        { weekday: 1, hour: 20, count: 60 },
      ],
      configOverrides: {
        decision: {
          reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
        },
      },
    },
    // Without the seed the same scenario sends at 09:05 (C1, the first 0.8
    // window). With it the send waits for the evening cells the user actually
    // writes in — the acceptance criterion of §9 in miniature.
    expected: { sends: 1, firstSend: 'Mon 19:00', candidateSends: 1, sendIntents: ['followup'] },
  },
  {
    id: 'R2',
    description: 'utility + a candidate, but the user is busy in another session all week; 1 week',
    startAt: monday(9),
    options: {
      days: WEEK,
      intervalMs: 5 * MINUTE,
      deliveryMode: 'delegate',
      policy: 'utility',
      candidateScript: [
        {
          intent: 'followup',
          reason: 'They promised a draft.',
          createdAfterMinutes: 0,
          notBeforeMinutes: 0,
          expireMinutes: 48 * 60,
          priority: 1,
        },
      ],
      // Two user messages every 5 minutes for the whole week in a *second*
      // session: the user is permanently mid-conversation somewhere else, so
      // `heat = 0` at every tick. A narrow evening-only window would not
      // distinguish "the guard works" from "the send just happened to be early".
      otherActivity: (() => {
        const entries: SimOtherActivity[] = [];
        for (let minute = 0; minute <= 7 * 24 * 60; minute += 5) {
          entries.push({ atMinutes: minute, kind: 'busy' });
        }
        return entries;
      })(),
      configOverrides: {
        decision: {
          reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
        },
      },
    },
    // The busy guard is a hard silence, so with the user permanently busy
    // elsewhere nothing is sent at all in the week — the candidate simply expires
    // unspent. Without the guard this scenario sends at 09:05 like C1, which is
    // what makes the zero meaningful.
    expected: { sends: 0 },
  },
];

/** One scenario's outcome against its expectation. */
export interface SimScenarioResult {
  scenario: SimScenario;
  result: SimResult;
  /** Empty when the scenario reproduced its baseline. */
  problems: string[];
}

/** Run every baseline scenario (or the ones named by `ids`). */
export async function runSimSuite(ids?: readonly string[]): Promise<SimScenarioResult[]> {
  const results: SimScenarioResult[] = [];
  for (const scenario of SIM_SCENARIOS) {
    if (ids !== undefined && ids.length > 0 && !ids.includes(scenario.id)) continue;
    const result = await runSimulation(scenario.startAt, scenario.options);
    results.push({ scenario, result, problems: checkScenario(scenario, result) });
  }
  return results;
}

/** How `result` departs from what `scenario` expects; empty when it reproduces it. */
export function checkScenario(scenario: SimScenario, result: SimResult): string[] {
  const { expected, options } = scenario;
  const problems: string[] = [];
  if (result.sends !== expected.sends) {
    problems.push(`sends: expected ${expected.sends}, got ${result.sends}`);
  }
  if (expected.firstSend !== undefined && result.firstSend !== expected.firstSend) {
    problems.push(`first send: expected ${expected.firstSend}, got ${result.firstSend ?? 'none'}`);
  }
  if (expected.gateCalls !== undefined && result.gateCalls !== expected.gateCalls) {
    problems.push(`gate calls: expected ${expected.gateCalls}, got ${result.gateCalls}`);
  }
  if (
    expected.gateCallsPerDayMax !== undefined &&
    result.gateCalls > expected.gateCallsPerDayMax * options.days
  ) {
    const perDay = result.gateCalls / options.days;
    problems.push(
      `gate calls: ${(perDay).toFixed(1)} a day, over the ceiling of ${expected.gateCallsPerDayMax}`,
    );
  }
  if (expected.heldEvents !== undefined && result.heldEvents !== expected.heldEvents) {
    problems.push(`held events: expected ${expected.heldEvents}, got ${result.heldEvents}`);
  }
  if (expected.candidateSends !== undefined && result.candidateSends !== expected.candidateSends) {
    problems.push(
      `candidate sends: expected ${expected.candidateSends}, got ${result.candidateSends}`,
    );
  }
  if (expected.sendIntents !== undefined) {
    const actual = result.sendIntents.join(',');
    const wanted = expected.sendIntents.join(',');
    if (actual !== wanted) problems.push(`send intents: expected [${wanted}], got [${actual}]`);
  }
  return problems;
}

/** Render the suite as one line per scenario, mismatches last. */
export function formatSimReport(results: readonly SimScenarioResult[]): string {
  const pad = (text: string, width: number): string => text.padEnd(width);
  const lines = [
    `${pad('id', 4)}${pad('sends', 7)}${pad('gate calls', 12)}${pad('first send', 12)}scenario`,
  ];
  for (const { scenario, result, problems } of results) {
    const gate = scenario.options.gate === undefined ? '-' : String(result.gateCalls);
    lines.push(
      `${pad(scenario.id, 4)}${pad(String(result.sends), 7)}${pad(gate, 12)}` +
        `${pad(result.firstSend ?? '-', 12)}${scenario.description}`,
    );
    for (const problem of problems) lines.push(`     MISMATCH: ${problem}`);
  }
  const failed = results.filter((entry) => entry.problems.length > 0).length;
  lines.push(
    failed === 0
      ? `${results.length} scenarios match their baselines.`
      : `${failed} of ${results.length} scenarios drifted from their baselines.`,
  );
  return lines.join('\n');
}

/** CLI entry: `npm run sim [-- --scenario G1]`. Exit code 1 on any mismatch. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { scenario: { type: 'string', multiple: true } },
    strict: false,
    allowPositionals: true,
  });
  const results = await runSimSuite(
    typeof values['scenario'] === 'string'
      ? [values['scenario']]
      : (values['scenario'] as string[] | undefined),
  );
  console.log(formatSimReport(results));
  return results.some((entry) => entry.problems.length > 0) ? 1 : 0;
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
