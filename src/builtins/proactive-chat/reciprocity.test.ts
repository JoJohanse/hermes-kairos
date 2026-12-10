/**
 * Tests for reciprocity and the adaptive silence threshold (D1).
 *
 * The acceptance criteria the design doc sets are behavioural, so they are
 * pinned that way: a user who never answers gets at most two greetings per
 * silence episode with a growing gap, and a user who answers within minutes
 * converges to the short end of the threshold.
 */

import { describe, expect, it } from 'vitest';
import {
  applyOutcome,
  applyUserPresence,
  INITIAL_RECIPROCITY,
  isMutedAt,
  isReciprocityState,
  normalizeReciprocity,
  outcomeTarget,
  reciprocityFactor,
  RECIPROCITY_FACTOR_MAX,
  RECIPROCITY_FACTOR_MIN,
  ReciprocityStore,
  resumeMuted,
  silenceElapsed,
  silenceThresholdMs,
  type ReciprocityConfig,
  type ReciprocityState,
  type SilenceThresholdConfig,
} from './reciprocity.js';
import { DEFAULT_RECIPROCITY } from './config.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW = 24 * HOUR;

const SILENCE: SilenceThresholdConfig = {
  baseSilenceHours: 24,
  minSilenceHours: 4,
  maxSilenceHours: 168,
  maxUnanswered: 2,
};

const CONFIG: ReciprocityConfig = {
  ewmaAlpha: 0.3,
  engagementWindowMs: WINDOW,
  negativeCooldownMs: 7 * DAY,
};

function hours(ms: number): number {
  return ms / HOUR;
}

/** Fold the same outcome `times` times. */
function repeat(
  state: ReciprocityState,
  times: number,
  outcome: 'engaged' | 'ignored' | 'negative',
  latencyMs = 0,
  resolvedAt = 0,
): ReciprocityState {
  let next = state;
  for (let index = 0; index < times; index += 1) {
    next = applyOutcome(next, { outcome, latencyMs, resolvedAt: resolvedAt + index }, CONFIG);
  }
  return next;
}

describe('outcomeTarget', () => {
  it('is close to 1 for an answer within a minute and to 0 at the window edge', () => {
    expect(outcomeTarget('engaged', 60_000, WINDOW)).toBeGreaterThan(0.99);
    expect(outcomeTarget('engaged', WINDOW / 2, WINDOW)).toBeCloseTo(0.5, 5);
    expect(outcomeTarget('engaged', WINDOW, WINDOW)).toBe(0);
  });

  it('is 0 for anything but engaged', () => {
    expect(outcomeTarget('ignored', 0, WINDOW)).toBe(0);
    expect(outcomeTarget('negative', 0, WINDOW)).toBe(0);
  });

  it('treats a nonsensical window as "any answer counts fully"', () => {
    expect(outcomeTarget('engaged', 5_000, 0)).toBe(1);
  });
});

describe('applyOutcome', () => {
  it('raises the average on engagement and lower on a slow answer', () => {
    const fast = applyOutcome(INITIAL_RECIPROCITY, { outcome: 'engaged', latencyMs: 60_000, resolvedAt: 0 }, CONFIG);
    const slow = applyOutcome(INITIAL_RECIPROCITY, { outcome: 'engaged', latencyMs: WINDOW, resolvedAt: 0 }, CONFIG);
    expect(fast.engageEwma).toBeGreaterThan(INITIAL_RECIPROCITY.engageEwma);
    expect(slow.engageEwma).toBeLessThan(INITIAL_RECIPROCITY.engageEwma);
    // Latency weighting: a reply that would have come anyway teaches less.
    expect(fast.engageEwma).toBeGreaterThan(slow.engageEwma);
  });

  it('lowers the average and extends the streak on a miss', () => {
    const state = repeat(INITIAL_RECIPROCITY, 1, 'ignored');
    expect(state.engageEwma).toBeLessThan(INITIAL_RECIPROCITY.engageEwma);
    expect(state.unansweredStreak).toBe(1);
  });

  it('clears the streak on engagement but only nudges the average', () => {
    const missed = repeat(INITIAL_RECIPROCITY, 2, 'ignored');
    const answered = applyOutcome(missed, { outcome: 'engaged', latencyMs: 60_000, resolvedAt: 0 }, CONFIG);
    expect(answered.unansweredStreak).toBe(0);
    expect(answered.engageEwma).toBeLessThan(0.5); // one fast answer does not erase two misses
  });

  it('counts every resolution, so cold start is distinguishable from a verdict', () => {
    expect(repeat(INITIAL_RECIPROCITY, 3, 'ignored').resolvedCount).toBe(3);
  });

  it('sets a mute deadline on negative feedback, and only later', () => {
    const state = applyOutcome(INITIAL_RECIPROCITY, { outcome: 'negative', latencyMs: 0, resolvedAt: 1_000 }, CONFIG);
    expect(state.mutedUntil).toBe(1_000 + 7 * DAY);
    expect(isMutedAt(state, 1_001)).toBe(true);
    expect(isMutedAt(state, 1_000 + 7 * DAY)).toBe(false);
  });

  it('never shortens an existing mute', () => {
    const muted = applyOutcome(INITIAL_RECIPROCITY, { outcome: 'negative', latencyMs: 0, resolvedAt: DAY }, CONFIG);
    const again = applyOutcome(muted, { outcome: 'engaged', latencyMs: 0, resolvedAt: DAY + 1 }, CONFIG);
    expect(again.mutedUntil).toBe(muted.mutedUntil);
  });

  it('does not mute when the cooldown is disabled', () => {
    const state = applyOutcome(
      INITIAL_RECIPROCITY,
      { outcome: 'negative', latencyMs: 0, resolvedAt: 0 },
      { ...CONFIG, negativeCooldownMs: 0 },
    );
    expect(state.mutedUntil).toBeNull();
  });

  it('stays inside [0, 1] over a long run either way', () => {
    const high = repeat(INITIAL_RECIPROCITY, 200, 'engaged', 0);
    const low = repeat(INITIAL_RECIPROCITY, 200, 'ignored');
    expect(high.engageEwma).toBeGreaterThan(0.99);
    expect(high.engageEwma).toBeLessThanOrEqual(1);
    expect(low.engageEwma).toBeGreaterThanOrEqual(0);
    expect(low.engageEwma).toBeLessThan(0.01);
  });
});

describe('applyUserPresence', () => {
  it('clears the streak', () => {
    const missed = repeat(INITIAL_RECIPROCITY, 3, 'ignored');
    expect(applyUserPresence(missed).unansweredStreak).toBe(0);
  });

  it('is a no-op (same object) when the streak is already zero', () => {
    expect(applyUserPresence(INITIAL_RECIPROCITY)).toBe(INITIAL_RECIPROCITY);
  });
});

describe('reciprocityFactor', () => {
  it('is 1 at the neutral prior', () => {
    expect(reciprocityFactor(0.5)).toBe(1);
  });

  it('is clamped to [0.25, 2] at both extremes', () => {
    expect(reciprocityFactor(1)).toBe(RECIPROCITY_FACTOR_MIN);
    expect(reciprocityFactor(0)).toBe(RECIPROCITY_FACTOR_MAX);
    expect(reciprocityFactor(-5)).toBe(RECIPROCITY_FACTOR_MAX);
    expect(reciprocityFactor(5)).toBe(RECIPROCITY_FACTOR_MIN);
  });
});

describe('silenceThresholdMs', () => {
  it('is the base at the cold-start prior', () => {
    expect(hours(silenceThresholdMs(INITIAL_RECIPROCITY, SILENCE))).toBe(24);
  });

  it('shrinks toward 6h for a user who always answers quickly', () => {
    const engaged = repeat(INITIAL_RECIPROCITY, 40, 'engaged', 30_000);
    expect(hours(silenceThresholdMs(engaged, SILENCE))).toBeCloseTo(6, 0);
  });

  it('doubles per unanswered delivery and clamps at the maximum', () => {
    const once = repeat(INITIAL_RECIPROCITY, 1, 'ignored');
    const twice = repeat(INITIAL_RECIPROCITY, 2, 'ignored');
    expect(hours(silenceThresholdMs(once, SILENCE))).toBeGreaterThan(24);
    expect(hours(silenceThresholdMs(twice, SILENCE))).toBeGreaterThan(
      hours(silenceThresholdMs(once, SILENCE)),
    );
    for (let streak = 0; streak < 20; streak += 1) {
      const state = { ...INITIAL_RECIPROCITY, unansweredStreak: streak };
      expect(hours(silenceThresholdMs(state, SILENCE))).toBeLessThanOrEqual(SILENCE.maxSilenceHours);
      expect(hours(silenceThresholdMs(state, SILENCE))).toBeGreaterThanOrEqual(SILENCE.minSilenceHours);
    }
  });

  it('never leaves the configured bounds for any state', () => {
    for (const engageEwma of [0, 0.25, 0.5, 0.75, 1]) {
      for (const unansweredStreak of [0, 1, 2, 5, 50]) {
        const ms = hours(
          silenceThresholdMs({ ...INITIAL_RECIPROCITY, engageEwma, unansweredStreak }, SILENCE),
        );
        expect(ms).toBeGreaterThanOrEqual(SILENCE.minSilenceHours);
        expect(ms).toBeLessThanOrEqual(SILENCE.maxSilenceHours);
      }
    }
  });

  it('tolerates a nonsensical config without producing NaN', () => {
    const state = { ...INITIAL_RECIPROCITY, unansweredStreak: -3 };
    const ms = silenceThresholdMs(state, {
      baseSilenceHours: 0,
      minSilenceHours: -1,
      maxSilenceHours: -1,
      maxUnanswered: 0,
    });
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(0);
  });

  // Phase 5 (invariant I1). The default floor is what keeps the most engaged
  // user — who converges on `base × 0.25 = 6h` — from slipping under the user
  // model's own 8h spacing floor. It is pinned here as well as end-to-end, so
  // that reverting the default is caught at the pure-function layer too,
  // independently of any scenario that happens to exercise it.
  //
  // Deliberately reads `DEFAULT_RECIPROCITY`, not the local `SILENCE` above:
  // `SILENCE` pins `minSilenceHours: 4` as a fixture, so asserting against it
  // would test the fixture instead of the default.
  it('keeps the default floor at 8h for every state (I1)', () => {
    const floorHours = DEFAULT_RECIPROCITY.minSilenceHours;
    expect(floorHours).toBeGreaterThanOrEqual(8);

    for (const engageEwma of [0, 0.1, 0.25, 0.5, 0.75, 0.8333, 0.9, 1]) {
      for (const unansweredStreak of [0, 1, 2, 3, 30]) {
        const state: ReciprocityState = {
          ...INITIAL_RECIPROCITY,
          engageEwma,
          unansweredStreak,
        };
        const ms = silenceThresholdMs(state, DEFAULT_RECIPROCITY);
        expect(ms).toBeGreaterThanOrEqual(floorHours * HOUR);
        expect(ms).toBeGreaterThanOrEqual(8 * HOUR);
      }
    }
  });

  it('holds the default engaged user above 8h, not at the 6h convergence point (I5)', () => {
    const engaged = repeat(INITIAL_RECIPROCITY, 40, 'engaged', 30_000);
    // `base × 0.25` would be 6h; the default floor must bind instead.
    expect(hours(silenceThresholdMs(engaged, DEFAULT_RECIPROCITY))).toBeGreaterThanOrEqual(8);
  });
});

describe('silenceElapsed / resumeMuted', () => {
  it('requires the absence to reach the threshold', () => {
    const thresholdMs = silenceThresholdMs(INITIAL_RECIPROCITY, SILENCE);
    expect(silenceElapsed(thresholdMs - 1, INITIAL_RECIPROCITY, SILENCE)).toBe(false);
    expect(silenceElapsed(thresholdMs, INITIAL_RECIPROCITY, SILENCE)).toBe(true);
  });

  it('stops resume greetings once the streak reaches maxUnanswered', () => {
    expect(resumeMuted(INITIAL_RECIPROCITY, SILENCE)).toBe(false);
    expect(resumeMuted({ ...INITIAL_RECIPROCITY, unansweredStreak: 1 }, SILENCE)).toBe(false);
    expect(resumeMuted({ ...INITIAL_RECIPROCITY, unansweredStreak: 2 }, SILENCE)).toBe(true);
    // A nonsensical `maxUnanswered` still stops after the first miss.
    expect(resumeMuted({ ...INITIAL_RECIPROCITY, unansweredStreak: 1 }, { ...SILENCE, maxUnanswered: 0 })).toBe(true);
  });
});

describe('state validation and the store', () => {
  it('accepts a well-formed state and rejects every bad shape', () => {
    expect(isReciprocityState(INITIAL_RECIPROCITY)).toBe(true);
    expect(isReciprocityState({ ...INITIAL_RECIPROCITY, engageEwma: 2 })).toBe(false);
    expect(isReciprocityState({ ...INITIAL_RECIPROCITY, unansweredStreak: 1.5 })).toBe(false);
    expect(isReciprocityState({ ...INITIAL_RECIPROCITY, resolvedCount: -1 })).toBe(false);
    expect(isReciprocityState({ ...INITIAL_RECIPROCITY, mutedUntil: 'soon' })).toBe(false);
    expect(isReciprocityState(null)).toBe(false);
    expect(isReciprocityState('nope')).toBe(false);
  });

  it('normalizes out-of-range numbers instead of rejecting them', () => {
    expect(
      normalizeReciprocity({
        engageEwma: 3,
        unansweredStreak: -2,
        resolvedCount: 4.7,
        mutedUntil: 12.9,
      }),
    ).toEqual({ engageEwma: 1, unansweredStreak: 0, resolvedCount: 4, mutedUntil: 12 });
  });

  it('reports a fresh state as pristine and a learned one as not', () => {
    const store = new ReciprocityStore();
    expect(store.isPristine('s1')).toBe(true);
    expect(store.get('s1')).toEqual(INITIAL_RECIPROCITY);
    store.set('s1', repeat(INITIAL_RECIPROCITY, 1, 'ignored'));
    expect(store.isPristine('s1')).toBe(false);
  });

  it('restores only well-formed snapshots', () => {
    const store = new ReciprocityStore();
    store.restore('bad', { engageEwma: 'x' });
    expect(store.peek('bad')).toBeUndefined();
    store.restore('good', { ...INITIAL_RECIPROCITY, answered: 0, unresolved: 0, unansweredStreak: 2 });
    expect(store.get('good').unansweredStreak).toBe(2);
  });

  it('keeps sessions apart and clears on teardown', () => {
    const store = new ReciprocityStore();
    store.set('a', repeat(INITIAL_RECIPROCITY, 2, 'ignored'));
    expect(store.get('b').unansweredStreak).toBe(0);
    expect(store.size).toBe(1);
    store.clear();
    expect(store.size).toBe(0);
  });
});

describe('the two acceptance scenarios (design doc §8.2)', () => {
  it('a user who never answers gets at most two greetings per silence episode, further apart each time', () => {
    let state = INITIAL_RECIPROCITY;
    const gaps: number[] = [];
    // Each delivered greeting goes unanswered; the threshold is what the next
    // greeting has to wait for.
    for (let greeting = 0; greeting < 2; greeting += 1) {
      expect(resumeMuted(state, SILENCE)).toBe(false);
      gaps.push(hours(silenceThresholdMs(state, SILENCE)));
      state = applyOutcome(state, { outcome: 'ignored', latencyMs: WINDOW, resolvedAt: 0 }, CONFIG);
    }
    expect(gaps[1]).toBeGreaterThan(gaps[0] as number);
    expect(resumeMuted(state, SILENCE)).toBe(true);
  });

  it('a user who answers within minutes converges below the 24h base', () => {
    let state = INITIAL_RECIPROCITY;
    for (let turn = 0; turn < 10; turn += 1) {
      state = applyOutcome(state, { outcome: 'engaged', latencyMs: 2 * 60_000, resolvedAt: 0 }, CONFIG);
    }
    expect(hours(silenceThresholdMs(state, SILENCE))).toBeLessThan(24);
    expect(hours(silenceThresholdMs(state, SILENCE))).toBeGreaterThanOrEqual(SILENCE.minSilenceHours);
  });
});
