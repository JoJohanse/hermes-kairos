/**
 * Tests for the gate memo: the pure memory itself, and the one piece of wiring
 * that lives above the pipeline — a user message must retire the remembered
 * verdict, which the plugin does from its `message:appended` handler.
 */

import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { SessionManager } from '../../core/session-manager.js';
import { JsonStore, type JsonStoreFs } from '../../core/storage.js';
import { MockJevProvider } from '../../jev/mock.js';
import type { JudgmentResult } from '../../jev/types.js';
import { MockProvider } from '../../llm/mock.js';
import { Scheduler } from '../../scheduler/scheduler.js';
import {
  GATE_MEMO_MAX_SESSIONS,
  GATE_REJUDGE_FACTOR,
  GATE_SCORE_BUCKET,
  GateMemo,
  gateFingerprint,
  type GateVerdict,
} from './gate-memo.js';
import { ProactiveChatPlugin } from './index.js';

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;
const T0 = 1_000_000_000;

const BASE = {
  score: 0.54,
  timeFitness: 1,
  silenceFactor: 0.9,
  heldStubCount: 0,
  sentThisHour: 0,
  sentToday: 0,
};

const DEFER_ANSWER: JudgmentResult = {
  answers: {
    gate: { type: 'choice', choice: 'defer', probabilities: { initiate: 0.4 }, confidence: 0.9 },
  },
};

const DEFER: GateVerdict = {
  outcome: 'hold',
  pInitiate: 0.4,
  provider: 'jev',
  answers: DEFER_ANSWER.answers,
};

describe('gateFingerprint', () => {
  it('buckets the score, so slow drift is not a change', () => {
    expect(gateFingerprint(BASE)).toBe(gateFingerprint({ ...BASE, score: BASE.score + 0.004 }));
    expect(gateFingerprint(BASE)).not.toBe(gateFingerprint({ ...BASE, score: BASE.score + GATE_SCORE_BUCKET }));
  });

  it('changes with every stepping input', () => {
    const baseline = gateFingerprint(BASE);
    expect(gateFingerprint({ ...BASE, timeFitness: 0.7 })).not.toBe(baseline);
    expect(gateFingerprint({ ...BASE, silenceFactor: 0.5 })).not.toBe(baseline);
    expect(gateFingerprint({ ...BASE, heldStubCount: 1 })).not.toBe(baseline);
    expect(gateFingerprint({ ...BASE, sentThisHour: 1 })).not.toBe(baseline);
    // The gate reads `sendsToday` too: a send aging out of the 24h window changes
    // the state the gate judged, so the verdict must not be reused unchanged.
    expect(gateFingerprint({ ...BASE, sentToday: 1 })).not.toBe(baseline);
  });

  it('stays a string for a score that is not a number', () => {
    expect(gateFingerprint({ ...BASE, score: Number.NaN })).toMatch(/^na:/);
    expect(gateFingerprint({ ...BASE, score: Number.POSITIVE_INFINITY })).toMatch(/^na:/);
  });
});

describe('GateMemo', () => {
  const fp = (suffix = '') => `state${suffix}`;

  it('judges a session the first time', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    expect(memo.shouldJudge('s1', fp(), T0)).toBe(true);
  });

  it('reuses the verdict while the state is unchanged, until four intervals have passed', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordJudged('s1', fp(), DEFER, T0);

    expect(memo.shouldJudge('s1', fp(), T0 + INTERVAL)).toBe(false);
    expect(memo.shouldJudge('s1', fp(), T0 + INTERVAL * GATE_REJUDGE_FACTOR - 1)).toBe(false);
    expect(memo.verdict('s1')).toEqual(DEFER);
    expect(memo.shouldJudge('s1', fp(), T0 + INTERVAL * GATE_REJUDGE_FACTOR)).toBe(true);
  });

  it('re-judges a changed state after one interval', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordJudged('s1', fp(), DEFER, T0);

    expect(memo.shouldJudge('s1', fp('-changed'), T0 + INTERVAL - 1)).toBe(false);
    expect(memo.shouldJudge('s1', fp('-changed'), T0 + INTERVAL)).toBe(true);
  });

  it('forgets on request: the next tick judges afresh and nothing is reused', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordJudged('s1', fp(), DEFER, T0);

    memo.forget('s1');

    expect(memo.shouldJudge('s1', fp(), T0 + MINUTE)).toBe(true);
    expect(memo.verdict('s1')).toBeUndefined();
  });

  it('remembers a failed attempt without a verdict, and retries after one interval', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordFailed('s1', T0);

    expect(memo.verdict('s1')).toBeUndefined();
    expect(memo.shouldJudge('s1', fp(), T0 + INTERVAL - 1)).toBe(false);
    expect(memo.shouldJudge('s1', fp(), T0 + INTERVAL)).toBe(true);
  });

  it('judges when the clock has gone backwards', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordJudged('s1', fp(), DEFER, T0);
    expect(memo.shouldJudge('s1', fp(), T0 - MINUTE)).toBe(true);
  });

  it('asks on every tick with a zero interval', () => {
    const memo = new GateMemo({ minIntervalMs: 0 });
    memo.recordJudged('s1', fp(), DEFER, T0);
    expect(memo.shouldJudge('s1', fp(), T0)).toBe(true);
  });

  it('keeps the memories of two sessions apart', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    memo.recordJudged('s1', fp(), DEFER, T0);

    expect(memo.shouldJudge('s2', fp(), T0 + MINUTE)).toBe(true);
    expect(memo.verdict('s2')).toBeUndefined();
  });

  it('is bounded: the oldest sessions are forgotten first', () => {
    const memo = new GateMemo({ minIntervalMs: INTERVAL });
    for (let index = 0; index < GATE_MEMO_MAX_SESSIONS + 1; index += 1) {
      memo.recordJudged(`s${index}`, fp(), DEFER, T0 + index);
    }
    memo.recordJudged('s0', fp(), DEFER, T0 + GATE_MEMO_MAX_SESSIONS + 5); // refreshed: not the oldest

    expect(memo.shouldJudge('s1', fp(), T0 + GATE_MEMO_MAX_SESSIONS + 10)).toBe(true);
    expect(memo.verdict('s1')).toBeUndefined();
    expect(memo.shouldJudge('s0', fp(), T0 + GATE_MEMO_MAX_SESSIONS + 10)).toBe(false);
  });
});

/** In-memory filesystem for the plugin's snapshot store. */
class MemoryFs implements JsonStoreFs {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  exists(path: string): boolean {
    return this.files.has(path);
  }
  readFile(path: string): string {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`ENOENT: ${path}`);
    return data;
  }
  writeFile(path: string, data: string): void {
    this.files.set(path, data);
  }
  rename(from: string, to: string): void {
    const data = this.files.get(from);
    if (data === undefined) throw new Error(`ENOENT: ${from}`);
    this.files.delete(from);
    this.files.set(to, data);
  }
  mkdir(path: string): void {
    this.dirs.add(path);
  }
}

describe('ProactiveChatPlugin gate memo wiring', () => {
  it('retires the remembered verdict when the user speaks, so the gate is asked afresh', async () => {
    vi.useFakeTimers();
    try {
      const at = (hour: number, minute = 0): number => new Date(2026, 0, 15, hour, minute, 0).getTime();
      vi.setSystemTime(at(10, 30));
      const jev = new MockJevProvider({ results: DEFER_ANSWER });
      const bus = new EventBus();
      const sessions = new SessionManager({ eventBus: bus });
      // The audit and outcome streams default to the real filesystem; inject sinks
      // so this test writes nothing to disk.
      const nothing = { append: () => {} };
      const plugin = new ProactiveChatPlugin({ jev, jevAudit: nothing, outcomes: nothing });
      plugin.init({
        eventBus: bus,
        sessions,
        scheduler: new Scheduler(),
        llm: new MockProvider(),
        jev,
        storage: new JsonStore({ dataDir: 'data', fs: new MemoryFs() }),
        config: {
          proactiveChat: {
            decision: {
              // Low thresholds, so the gate stays eligible right after a user
              // message (with the defaults the score collapses below the HOLD
              // band there and the gate is never asked).
              sendThreshold: 0.05,
              holdThreshold: 0.01,
              maxPerHour: 2,
              maxPerDay: 8,
              cooldownMinutes: 30,
              noSendAfterActivityMinutes: 5,
              quietHours: { start: '23:30', end: '07:00' },
              gate: { mode: 'jev', jevThreshold: 0.6 },
            },
          },
        },
        send: async (sessionId, content) => sessions.appendMessage(sessionId, 'agent', content),
      });
      const session = sessions.create();
      sessions.appendMessage(session.id, 'user', 'hi');

      vi.setSystemTime(at(18, 30));
      await plugin.runOnce();
      expect(jev.requests).toHaveLength(1);

      vi.setSystemTime(at(18, 31));
      await plugin.runOnce();
      expect(jev.requests).toHaveLength(1); // inside the interval: the verdict is reused

      // The user speaks. What the gate reads first has changed.
      vi.setSystemTime(at(18, 32));
      sessions.appendMessage(session.id, 'user', 'still here');

      vi.setSystemTime(at(18, 37)); // past the recent-activity veto, still inside the interval
      await plugin.runOnce();

      expect(jev.requests).toHaveLength(2);
      expect((jev.requests[1]?.state as Record<string, unknown>)['recentUserMessage']).toBe('still here');
    } finally {
      vi.useRealTimers();
    }
  });
});
