/**
 * Phase-2 end-to-end wiring (design doc §6.2.3, §6.3, §6.4.1).
 *
 * Boots the real runtime with the `utility` policy and a scripted provider that
 * answers both kinds of call — the digest and the thought engine — so the whole
 * chain is observable: a finished host turn schedules a debounced digest, the
 * digest's validated items land in the snapshot, and an unvalidated item never
 * does.
 *
 * Kept apart from `plugin.test.ts` (the frozen `score`-policy oracle) for the
 * same reason `policy-wiring.test.ts` is.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CompletionRequest, CompletionResult } from '../../llm/types.js';
import type { RuntimeConfig } from '../../core/runtime.js';
import { HermesRuntime } from '../../core/runtime.js';
import type { MockProvider } from '../../llm/mock.js';
import { ProactiveChatPlugin, PROACTIVE_CHAT_STATE_NAME } from './index.js';
import { OUTCOMES_FILE_NAME, type OutcomeEvent } from './outcomes.js';
import type { ProactiveChatSnapshot } from './types.js';

const tempDirs: string[] = [];
const MINUTE = 60_000;

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-phase2-'));
  tempDirs.push(dir);
  return dir;
}

/**
 * A scripted provider. The digest call is recognised by its system prompt (the
 * same way `sim.ts` recognises the gate) and answered with a payload the test
 * can change between ticks; everything else gets `thought`.
 */
class ScriptedProvider {
  readonly requests: CompletionRequest[] = [];
  digestCalls = 0;
  thoughtCalls = 0;
  digestPayload: string;
  constructor(digestPayload: string = JSON.stringify({ candidates: [] })) {
    this.digestPayload = digestPayload;
  }
  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(req);
    if ((req.system ?? '').includes('summarise a conversation')) {
      this.digestCalls += 1;
      return { content: this.digestPayload, usage: { inputTokens: 100, outputTokens: 50 } };
    }
    this.thoughtCalls += 1;
    return { content: 'hey, how did the draft go?', usage: { inputTokens: 20, outputTokens: 10 } };
  }
}

/**
 * The plugin slice. `decisionOverrides` lands inside `decision`; `top` replaces
 * top-level keys (`digest`, `delivery`, ...). Two parameters on purpose: folding
 * both into one object silently put `digest` inside `decision` and left the real
 * digest slice at its defaults.
 */
function utilitySlice(
  decisionOverrides: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    enabled: true,
    heartbeat: { intervalMs: 60_000 },
    decision: {
      policy: 'utility',
      sendThreshold: 0.5,
      holdThreshold: 0.3,
      maxPerHour: 4,
      maxPerDay: 12,
      cooldownMinutes: 1,
      noSendAfterActivityMinutes: 0,
      quietHours: { start: '23:30', end: '07:00' },
      timeWindows: [{ startMinute: 0, endMinute: 24 * 60, fitness: 1 }],
      utility: { lookaheadMinutes: 0, margin: 0.05, jitterMinutes: 0 },
      // A month of silence keeps `resume` out of the way, so any send in these
      // tests can only come from a candidate.
      reciprocity: { baseSilenceHours: 720, minSilenceHours: 720, maxSilenceHours: 720 },
      ...decisionOverrides,
    },
    emotion: {
      decayRatePerHour: 0.1,
      socialNeedGrowthPerHour: 0.2,
      arousalFloor: 0.2,
      useLlmAssessment: false,
    },
    persona: { systemPrompt: 'test persona' },
    digest: { enabled: true, debounceMinutes: 0, historyMessages: 12, maxSummaryChars: 200 },
    ...top,
  };
}

function runtimeConfig(slice: Record<string, unknown>, dataDir: string): RuntimeConfig {
  return {
    llm: { baseURL: 'http://localhost:0/v1', apiKey: '', model: 'scripted' },
    storage: { dataDir },
    plugins: { proactiveChat: slice },
  };
}

/** The harness's current clock, for stamping messages and scheduling turns. */
function now(h: { readonly currentMs: number }): number {
  return h.currentMs;
}

interface Harness {
  readonly currentMs: number;
  runtime: HermesRuntime;
  plugin: ProactiveChatPlugin;
  provider: ScriptedProvider;
  outbound: Array<{ sessionId: string; content: string }>;
  setNow: (at: number) => void;
  advance: (ms: number) => void;
}

interface BootOptions {
  slice?: Record<string, unknown>;
  dataDir: string;
  provider?: ScriptedProvider;
  startAt?: number;
}

/** Boot the runtime with a controllable clock in front of the plugin. */
async function boot(options: BootOptions): Promise<Harness> {
  // NB: no outcome-sink override. These tests assert on the real stream on disk;
  // a no-op sink would make every such assertion vacuous.
  const provider = options.provider ?? new ScriptedProvider();
  let nowMs = options.startAt ?? new Date(2026, 0, 15, 12, 0, 0).getTime();
  const runtime = new HermesRuntime({
    config: runtimeConfig(options.slice ?? utilitySlice(), options.dataDir),
    llm: provider as unknown as MockProvider,
  });
  const plugin = new ProactiveChatPlugin({ now: () => nowMs });
  runtime.register(plugin);
  const outbound: Array<{ sessionId: string; content: string }> = [];
  runtime.eventBus.on('message:outbound', (payload) => outbound.push(payload));
  await runtime.start();
  const harness: Harness = {
    get currentMs() {
      return nowMs;
    },
    runtime,
    plugin,
    provider,
    outbound,
    setNow: (at) => {
      nowMs = at;
    },
    advance: (ms) => {
      nowMs += ms;
    },
  };
  return harness;
}

/**
 * Append a message stamped on the plugin's clock.
 *
 * `SessionManager.appendMessage` stamps `Date.now()`, which is a year away from
 * the injected clock these tests use: the `recent_activity` guardrail would veto
 * every tick and nothing would ever be sent. Stamping explicitly is what
 * `policy-wiring.test.ts` does for the same reason.
 */
function appendAt(
  h: Harness,
  sessionId: string,
  role: 'user' | 'agent',
  content: string,
  at: number,
  metadata?: { origin: 'reply' | 'outreach' | 'unknown' },
): { id: string } {
  const message = h.runtime.sessions.appendMessage(sessionId, role, content, metadata);
  message.timestamp = at;
  const session = h.runtime.sessions.get(sessionId);
  if (session !== undefined) session.lastActivityAt = at;
  return message;
}

function readSnapshot(dataDir: string): ProactiveChatSnapshot | undefined {
  try {
    return JSON.parse(
      readFileSync(join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`), 'utf8'),
    ) as ProactiveChatSnapshot;
  } catch {
    return undefined;
  }
}

function readOutcomes(dataDir: string): OutcomeEvent[] {
  try {
    return readFileSync(join(dataDir, OUTCOMES_FILE_NAME), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as OutcomeEvent);
  } catch {
    return [];
  }
}

describe('the digest is debounced and turn-driven', () => {
  it('is not due inside the debounce window, and runs once a turn ends past it', async () => {
    const dataDir = makeDataDir();
    const h = await boot({
      dataDir,
      slice: utilitySlice({}, { digest: { enabled: true, debounceMinutes: 4 } }),
    });
    try {
      const session = h.runtime.sessions.create();
      // The user message alone must NOT schedule a digest: only a finished host
      // turn does. Stamped on the plugin clock, so no guardrail interferes.
      appendAt(h, session.id, 'user', 'hi', now(h));
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(0);

      // The turn-end schedules one, four minutes out.
      appendAt(h, session.id, 'agent', 'hello', now(h), { origin: 'reply' });
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(0); // inside the 4-minute debounce

      h.advance(5 * MINUTE);
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(1);
    } finally {
      await h.runtime.stop();
    }
  });

  it('collapses a burst of turns into one digest', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      h.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      for (let i = 0; i < 3; i += 1) {
        h.runtime.sessions.appendMessage(session.id, 'agent', `reply ${i}`, { origin: 'reply' });
        h.advance(1 * MINUTE);
      }
      // Debounce is 0 in this slice, so each tick would fire — but the turns all
      // landed before any tick, so they are one pending digest, not three.
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(1);
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(1); // already consumed: no re-run
    } finally {
      await h.runtime.stop();
    }
  });

  it('ignores our own outreach and content-less turns as digest triggers', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      h.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      h.runtime.sessions.appendMessage(session.id, 'agent', 'our own words', { origin: 'outreach' });
      h.runtime.sessions.appendMessage(session.id, 'agent', '', { origin: 'unknown' });

      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(0);
    } finally {
      await h.runtime.stop();
    }
  });

  it('does nothing at all when digests are disabled', async () => {
    const dataDir = makeDataDir();
    const h = await boot({
      dataDir,
      slice: utilitySlice({}, { digest: { enabled: false, debounceMinutes: 0 } }),
    });
    try {
      const session = h.runtime.sessions.create();
      h.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      h.runtime.sessions.appendMessage(session.id, 'agent', 'hello', { origin: 'reply' });
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(0);
    } finally {
      await h.runtime.stop();
    }
  });
});

describe('validated digest items reach the snapshot; invented ones never do', () => {
  it('keeps the grounded open loop and drops the fabricated one', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      const user = appendAt(h, session.id, 'user', 'I will send the draft', now(h));
      appendAt(h, session.id, 'agent', 'ok', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [],
        openLoops: [
          { kind: 'promise', summary: 'grounded loop', evidence: [user.id] },
          { kind: 'promise', summary: 'fabricated loop', evidence: ['not-in-input'] },
        ],
      });

      await h.plugin.runOnce();
      h.advance(1 * MINUTE);
      // A save happens on teardown too; force one now to read the state.
      await h.runtime.stop();

      const entry = readSnapshot(dataDir)?.sessions[session.id];
      expect(entry?.openLoops?.map((loop) => loop.summary)).toEqual(['grounded loop']);
    } finally {
      // `stop` already ran in the happy path; guard the failure path.
      if (h.runtime['#stoppedFlag' as never] === undefined) await h.runtime.stop();
    }
  });

  it('produces no candidates and no send when the digest is unparseable', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      h.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      h.runtime.sessions.appendMessage(session.id, 'agent', 'hello', { origin: 'reply' });
      h.provider.digestPayload = 'I cannot do that.';

      await h.plugin.runOnce();
      h.advance(1 * MINUTE);
      await h.plugin.runOnce();

      expect(h.outbound).toHaveLength(0);
      expect(readOutcomes(dataDir)).toEqual([]);
    } finally {
      await h.runtime.stop();
    }
  });
});

describe('a grounded candidate becomes an outreach with intent and evidence', () => {
  it('sends it, records the intent in the outcome stream, and retires the candidate', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      const user = appendAt(h, session.id, 'user', 'I will send the draft tomorrow', now(h));
      appendAt(h, session.id, 'agent', 'looking forward to it', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'followup',
            reason: 'They promised to send the draft.',
            evidence: [user.id],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 0.9,
          },
        ],
      });

      // Tick 1 runs the digest and stores the candidate. `followup` is not due
      // until 2h after the turn, so the clock has to move past that floor first.
      await h.plugin.runOnce();
      h.advance(121 * MINUTE);
      await h.plugin.runOnce();

      expect(h.outbound).toHaveLength(1);
      expect(h.outbound[0]?.content).toBe('hey, how did the draft go?');

      // The delivered line names the intent and the candidate behind it.
      const delivered = readOutcomes(dataDir).find((event) => event.type === 'delivered');
      expect(delivered).toMatchObject({ sessionId: session.id, intent: 'followup' });
      expect((delivered as { candidateId?: string }).candidateId).toBeDefined();

      // The candidate must be retired by that delivery: a later eligible tick
      // (past the cooldown, quota left) must not send it again. Without the
      // `markSent` call it stays `proposed` and is re-sent — this pins it.
      h.advance(10 * MINUTE);
      await h.plugin.runOnce();
      expect(h.outbound).toHaveLength(1);
    } finally {
      await h.runtime.stop();
    }
  });

  it('does not send a candidate the evidence gate rejected', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      appendAt(h, session.id, 'user', 'I will send the draft tomorrow', now(h));
      appendAt(h, session.id, 'agent', 'ok', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'followup',
            reason: 'Invented follow-up.',
            evidence: ['not-in-transcript'],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 0.9,
          },
        ],
      });

      await h.plugin.runOnce();
      await h.plugin.runOnce();

      expect(h.outbound).toHaveLength(0);
      expect(readOutcomes(dataDir)).toEqual([]);
    } finally {
      await h.runtime.stop();
    }
  });

  it('writes an annotated line and re-targets the average when the digest labels it', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      const user = appendAt(h, session.id, 'user', 'I will send the draft', now(h));
      appendAt(h, session.id, 'agent', 'ok', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'followup',
            reason: 'They promised a draft.',
            evidence: [user.id],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 0.9,
          },
        ],
      });

      await h.plugin.runOnce(); // digest → candidate
      h.advance(121 * MINUTE); // past the `followup` not-before floor
      await h.plugin.runOnce(); // send
      expect(h.outbound).toHaveLength(1);

      // The user answers, resolving the delivery, then the digest labels it.
      h.advance(5 * MINUTE);
      const reply = appendAt(h, session.id, 'user', 'here is the draft', now(h));
      appendAt(h, session.id, 'agent', 'got it', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [],
        reactionToLastOutreach: { label: 'positive' },
      });
      await h.plugin.runOnce();

      const events = readOutcomes(dataDir);
      expect(events.some((event) => event.type === 'resolved' && event.outcome === 'engaged')).toBe(
        true,
      );
      const annotated = events.find((event) => event.type === 'annotated');
      // The line carries the reference, the label and the time — no text, and no
      // intent: the intent rides the in-memory awaiting record (§6.5.2).
      expect(annotated).toMatchObject({
        type: 'annotated',
        sessionId: session.id,
        reaction: 'positive',
      });
      expect(annotated).not.toHaveProperty('intent');
      expect(reply.id).toBeDefined();

      // The label must actually move the reciprocity average: a `positive` reads
      // as a full-weight response, so `engageEwma` climbs above the cold-start
      // 0.5. Without `applyReaction`'s EWMA write this stays at the resolution's
      // own delay-weighted target and the assertion fails.
      await h.runtime.stop();
      const reciprocity = readSnapshot(dataDir)?.sessions[session.id]?.reciprocity;
      expect(reciprocity?.engageEwma).toBeGreaterThan(0.75);
    } finally {
      await h.runtime.stop().catch(() => {});
    }
  });

  it('mutes every intent after a negative label', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      const user = appendAt(h, session.id, 'user', 'I will send the draft', now(h));
      appendAt(h, session.id, 'agent', 'ok', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'followup',
            reason: 'They promised a draft.',
            evidence: [user.id],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 0.9,
          },
        ],
      });
      await h.plugin.runOnce();
      h.advance(121 * MINUTE);
      await h.plugin.runOnce();
      expect(h.outbound).toHaveLength(1);

      h.advance(5 * MINUTE);
      appendAt(h, session.id, 'user', 'stop messaging me about this', now(h));
      appendAt(h, session.id, 'agent', 'understood', now(h), { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [],
        reactionToLastOutreach: { label: 'negative' },
      });
      await h.plugin.runOnce();
      await h.runtime.stop();

      // The negative label set a mute deadline that outlives the run.
      const snapshot = readSnapshot(dataDir)?.sessions[session.id];
      expect(snapshot?.reciprocity?.mutedUntil).toBeGreaterThan(h.plugin.sendTimestamps(session.id)[0] ?? 0);
    } finally {
      // Already stopped in the happy path; guard the failure path.
      await h.runtime.stop().catch(() => {});
    }
  });
});

describe('snapshot compatibility', () => {
  it('still reads a phase-1 v2 file with no phase-2 fields', async () => {
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    writeFileSync(
      join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`),
      JSON.stringify({
        version: 2,
        savedAt: at,
        sessions: {
          legacy: {
            emotion: { valence: 0.2, arousal: 0.3, socialNeed: 0.4 },
            sends: [at - MINUTE],
            queue: [],
            reciprocity: { engageEwma: 0.5, unansweredStreak: 0, resolvedCount: 0, mutedUntil: null },
            lastSeenAt: at,
          },
        },
      }),
      'utf8',
    );

    const h = await boot({ dataDir, startAt: at + MINUTE });
    try {
      expect(h.plugin.emotionState('legacy')?.arousal).toBeCloseTo(0.3, 2);
      expect(h.plugin.sendTimestamps('legacy')).toEqual([at - MINUTE]);
    } finally {
      await h.runtime.stop();
    }
  });
});

describe('the review fixes', () => {
  it('never runs a digest under the score policy', async () => {
    // `score` promises a byte-identical default deployment. The digest writes
    // emotion and persists candidate text, so it must not run there at all —
    // not merely be off by config default.
    const dataDir = makeDataDir();
    const h = await boot({
      dataDir,
      slice: utilitySlice({ policy: 'score' }, { digest: { enabled: true, debounceMinutes: 0 } }),
    });
    try {
      const session = h.runtime.sessions.create();
      appendAt(h, session.id, 'user', 'hi', now(h));
      appendAt(h, session.id, 'agent', 'hello', now(h), { origin: 'reply' });
      await h.plugin.runOnce();
      expect(h.provider.digestCalls).toBe(0);
    } finally {
      await h.runtime.stop();
    }
  });

  it('records the host-composed outreach in delegate mode, so it can be labelled', async () => {
    // In delegate mode the words are the host's; they reach this runtime only as
    // an `origin: outreach` turn-end. Without recording it the digest sees no
    // previous outreach (`canLabelReaction: false`) and the label is ignored.
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    // Seed a delivery the digest will find pending a label: the delegate path
    // wrote the `delivered` line from the host's previous run.
    writeFileSync(
      join(dataDir, OUTCOMES_FILE_NAME),
      `${JSON.stringify({
        type: 'delivered',
        deliveredAt: at - 60 * MINUTE,
        sessionId: 'sess',
        gateMode: 'score',
        legacyOutcome: 'generate',
      })}
`,
      'utf8',
    );
    const h = await boot({ dataDir, startAt: at });
    try {
      h.runtime.sessions.getOrCreate('sess');
      appendAt(h, 'sess', 'user', 'I will send the draft', at - 30 * MINUTE);
      appendAt(h, 'sess', 'agent', 'looking forward to it', at - 30 * MINUTE, { origin: 'reply' });
      // The host composed and spoke our outreach, and reported the turn.
      appendAt(h, 'sess', 'agent', 'any news on the draft?', at - 10 * MINUTE, {
        origin: 'outreach',
      });
      // The user answers it — the resolution — and then the digest labels it.
      appendAt(h, 'sess', 'user', 'stop asking me about it', at - 5 * MINUTE);
      appendAt(h, 'sess', 'agent', 'understood', at - 5 * MINUTE, { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [],
        reactionToLastOutreach: { label: 'negative' },
      });
      await h.plugin.runOnce();

      const events = readOutcomes(dataDir);
      expect(events.some((event) => event.type === 'resolved')).toBe(true);
      const annotated = events.find((event) => event.type === 'annotated');
      expect(annotated).toMatchObject({ reaction: 'negative' });
    } finally {
      await h.runtime.stop();
    }
  });

  it('does not let a quota-blocked candidate starve the rest of the session', async () => {
    // The highest-value candidate is a `followup`, but its daily cap is already
    // used up. Selection must skip it rather than return it and let the policy
    // end the tick with `intent_quota`.
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    writeFileSync(
      join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`),
      JSON.stringify({
        version: 2,
        savedAt: at,
        sessions: {
          'seed-session': {
            emotion: { valence: 0.7, arousal: 0.8, socialNeed: 0.1 },
            sends: [],
            queue: [],
            reciprocity: { engageEwma: 0.5, unansweredStreak: 0, resolvedCount: 0, mutedUntil: null },
            lastSeenAt: at,
            // Three follow-ups today: the intent's daily cap is 3.
            intentSends: [
              { at: at - 60_000, intent: 'followup' },
              { at: at - 120_000, intent: 'followup' },
              { at: at - 180_000, intent: 'followup' },
            ],
            candidates: [
              {
                id: 'cap-blocked',
                sessionId: 'seed-session',
                intent: 'followup',
                reason: 'highest value, but out of quota',
                evidence: ['u1'],
                createdAt: at - 5 * MINUTE,
                notBefore: at - 5 * MINUTE,
                expireAt: at + 48 * 3600_000,
                priority: 1,
                state: 'proposed',
              },
              {
                id: 'reachable',
                sessionId: 'seed-session',
                intent: 'fulfillment',
                reason: 'the promise that can still go out',
                evidence: ['u1'],
                createdAt: at - 5 * MINUTE,
                notBefore: at - 5 * MINUTE,
                expireAt: at + 48 * 3600_000,
                // Deliberately *below* the blocked follow-up's value (1 × 0.8 =
                // 0.8): the test only means something if the blocked candidate
                // would otherwise win the ranking.
                priority: 0.6,
                state: 'proposed',
              },
            ],
          },
        },
      }),
      'utf8',
    );

    const h = await boot({ dataDir, startAt: at });
    try {
      const session = h.runtime.sessions.getOrCreate('seed-session');
      session.messages.push({
        id: 'u1',
        sessionId: 'seed-session',
        role: 'user',
        content: 'hi',
        timestamp: at - 30 * 3600_000,
      });
      session.lastActivityAt = at - 30 * 3600_000;

      await h.plugin.runOnce();
      expect(h.outbound).toHaveLength(1);
      const delivered = readOutcomes(dataDir).find((event) => event.type === 'delivered');
      expect((delivered as { intent?: string }).intent).toBe('fulfillment');
    } finally {
      await h.runtime.stop();
    }
  });
});

describe('external events become `event` candidates (phase 3)', () => {
  it('turns a relayed event into a sendable candidate under the event intent', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      appendAt(h, session.id, 'user', 'see you at the review', now(h));
      appendAt(h, session.id, 'agent', 'sounds good', now(h), { origin: 'reply' });

      h.runtime.eventBus.emit('external:event', {
        sessionId: session.id,
        kind: 'calendar',
        summary: 'the 15:00 review starts now',
        at: now(h),
      });
      await h.plugin.runOnce();

      expect(h.outbound).toHaveLength(1);
      const delivered = readOutcomes(dataDir).find((event) => event.type === 'delivered');
      expect((delivered as { intent?: string }).intent).toBe('event');
    } finally {
      await h.runtime.stop();
    }
  });

  it('ignores events when nothing reads candidates (the score policy)', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir, slice: utilitySlice({ policy: 'score' }) });
    try {
      const session = h.runtime.sessions.create();
      appendAt(h, session.id, 'user', 'hi', now(h));
      h.runtime.eventBus.emit('external:event', {
        sessionId: session.id,
        kind: 'calendar',
        summary: 'a meeting starts',
        at: now(h),
      });
      await h.plugin.runOnce();
      expect(
        readOutcomes(dataDir).filter((event) => event.type === 'delivered'),
      ).toHaveLength(0);
    } finally {
      await h.runtime.stop();
    }
  });

  it('persists the event candidate so a restart does not lose it', async () => {
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    const h = await boot({ dataDir, startAt: at });
    try {
      const session = h.runtime.sessions.create();
      appendAt(h, session.id, 'user', 'see you at the review', at);
      h.runtime.eventBus.emit('external:event', {
        sessionId: session.id,
        kind: 'calendar',
        summary: 'the 15:00 review starts now',
        at,
      });
      // The event alone does not create a session entry until a save runs.
      await h.runtime.stop();
      const entry = readSnapshot(dataDir)?.sessions[session.id];
      expect(entry?.candidates?.some((candidate) => candidate.intent === 'event')).toBe(true);
      // Counts and ids only: the reason is capped text, never a transcript line.
      expect(entry?.candidates?.every((candidate) => candidate.evidence.length === 0)).toBe(true);
    } finally {
      await h.runtime.stop().catch(() => {});
    }
  });
});

describe('the learning side is actually wired (phase 3)', () => {
  /**
   * The rhythm and activity stores are fed from the *plugin's* message handler, so
   * a test that only seeds them (sim R1/R2) cannot see a deleted `record` call.
   * These tests drive real messages through the runtime and assert on the
   * persisted histogram, which is the only externally visible consequence.
   */
  it('learns the user-message hour into the persisted histogram', async () => {
    const dataDir = makeDataDir();
    const h = await boot({ dataDir });
    try {
      const session = h.runtime.sessions.create();
      // Enough messages to clear RHYTHM_MIN_SAMPLES, all at the same hour.
      for (let index = 0; index < 6; index += 1) {
        appendAt(h, session.id, 'user', `message ${index}`, now(h));
        h.advance(1_000);
      }
      await h.runtime.stop();
      const rhythm = readSnapshot(dataDir)?.sessions[session.id]?.rhythm;
      expect(rhythm).toBeDefined();
      expect((rhythm as { samples: number }).samples).toBeGreaterThanOrEqual(6);
      const counts = (rhythm as { counts: number[] }).counts;
      const occupied = counts.filter((count) => count > 0);
      expect(occupied).toHaveLength(1);
      expect(rhythm).not.toHaveProperty('text');
    } finally {
      await h.runtime.stop().catch(() => {});
    }
  });

  it('does not learn anything under the score policy', async () => {
    // `score` has no reader for the histogram, so writing it would persist state
    // nothing consults and break the "default writes nothing new" promise.
    const dataDir = makeDataDir();
    const h = await boot({ dataDir, slice: utilitySlice({ policy: 'score' }) });
    try {
      const session = h.runtime.sessions.create();
      for (let index = 0; index < 6; index += 1) {
        appendAt(h, session.id, 'user', `message ${index}`, now(h));
        h.advance(1_000);
      }
      await h.runtime.stop();
      expect(readSnapshot(dataDir)?.sessions[session.id]?.rhythm).toBeUndefined();
    } finally {
      await h.runtime.stop().catch(() => {});
    }
  });

  it('silences another session when this one is mid-conversation', async () => {
    // The busy guard reads the *activity window*, which the plugin fills from the
    // same handler as the histogram. `SessionManager.appendMessage` stamps
    // `Date.now()`, so this test runs on the real clock — an injected one would
    // put the stamps months away from the tick and everything would be pruned.
    const dataDir = makeDataDir();
    const realNow = Date.now();
    const h = await boot({ dataDir, startAt: realNow });
    try {
      const busy = h.runtime.sessions.create();
      const first = h.runtime.sessions.appendMessage(busy.id, 'user', 'first');
      first.timestamp = realNow - 60_000;
      const second = h.runtime.sessions.appendMessage(busy.id, 'user', 'second');
      second.timestamp = realNow - 30_000;
      // The plugin records the *stamp it saw*, which `appendMessage` took from the
      // real clock a moment ago — inside the busy window either way.

      const target = h.runtime.sessions.create();
      appendAt(h, target.id, 'user', 'I will send the draft', realNow - 30 * 3_600_000);
      appendAt(h, target.id, 'agent', 'ok', realNow - 30 * 3_600_000, { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'event',
            reason: 'a review starts',
            evidence: [target.messages[0]?.id ?? 'm1'],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 1,
          },
        ],
      });

      await h.plugin.runOnce();
      await h.plugin.runOnce();
      // The user is mid-conversation in `busy`, so the target's `event` candidate
      // must not fire. Without `noteUserMessage` this sends.
      const send = h.outbound[0] as { sessionId?: string } | undefined;
      expect(send?.sessionId).not.toBe(target.id);
    } finally {
      await h.runtime.stop();
    }
  });
});

describe('an external event with a future timestamp cannot delete other sessions\' work', () => {
  it('prunes against now, not the event time', async () => {
    // A calendar integration plausibly sends the event's *scheduled start*, which
    // can be days ahead. Pruning the (global) candidate store against that stamp
    // would silently drop every other session's live candidate — the store is
    // shared, so one future event would erase the whole installation's work.
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    const h = await boot({ dataDir, startAt: at });
    try {
      const victim = h.runtime.sessions.create();
      appendAt(h, victim.id, 'user', 'I will send the draft', at);
      appendAt(h, victim.id, 'agent', 'ok', at, { origin: 'reply' });
      h.provider.digestPayload = JSON.stringify({
        candidates: [
          {
            intent: 'followup',
            reason: 'They promised a draft.',
            evidence: [victim.messages[0]?.id ?? 'm1'],
            notBeforeMinutes: 0,
            expireMinutes: 2880,
            priority: 1,
          },
        ],
      });
      await h.plugin.runOnce(); // victim now holds a live candidate

      const other = h.runtime.sessions.create();
      // A session with no user message is never evaluated, so give it one.
      appendAt(h, other.id, 'user', 'see you at the review', at - 30 * 3_600_000);
      h.runtime.eventBus.emit('external:event', {
        sessionId: other.id,
        kind: 'calendar',
        summary: 'a review next week',
        // Seven days ahead: the bug's trigger.
        at: at + 7 * 24 * 3_600_000,
      });

      // Past the `followup` not-before floor (2h), so both candidates are due.
      // The victim's follow-up and the other session's event must each be able to
      // send: unclamped, the event's week-ahead window plus a `prune(at)` sweep
      // would have deleted the victim's candidate outright.
      h.advance(121 * MINUTE);
      await h.plugin.runOnce();
      await h.plugin.runOnce();

      const delivered = readOutcomes(dataDir).filter((event) => event.type === 'delivered');
      const sessions = new Set(delivered.map((event) => (event as { sessionId: string }).sessionId));
      expect(sessions.has(victim.id)).toBe(true);
      expect(sessions.has(other.id)).toBe(true);
    } finally {
      await h.runtime.stop();
    }
  });
});
