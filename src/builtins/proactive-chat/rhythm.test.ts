/**
 * Tests for the rhythm histogram (design doc §6.2.4).
 *
 * Two properties decide whether this is safe to run against real traffic:
 *
 * - **Cold start is exactly neutral.** With no history the multiplier is 1, so
 *   enabling the model cannot change a single send until the user has been
 *   observed. Sim and every phase-1/2 test depend on that.
 * - **It only *scales* an open moment.** The static windows still decide whether
 *   a moment is open at all; the histogram only decides which open moment is
 *   best. These tests pin the multiplier, never a send decision.
 */

import { describe, expect, it } from 'vitest';
import {
  cellFor,
  decayFactor,
  decayRhythm,
  initialRhythm,
  isRhythmState,
  RHYTHM_CELLS,
  RHYTHM_MAX,
  RHYTHM_MIN,
  RHYTHM_MIN_SAMPLES,
  RHYTHM_PRIOR_WEIGHT,
  recordMessage,
  rhythmMultiplier,
  RhythmStore,
  weekdayFor,
} from './rhythm.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 2, 9, 0, 0); // Monday 09:00 UTC

describe('cold start', () => {
  it('is exactly neutral with no samples', () => {
    expect(rhythmMultiplier(initialRhythm(NOW), NOW, 'UTC')).toBe(1);
  });

  it('is neutral when samples exist but every count has decayed to zero', () => {
    const state = { counts: new Array<number>(RHYTHM_CELLS).fill(0), samples: 5, updatedAt: NOW };
    expect(rhythmMultiplier(state, NOW, 'UTC')).toBe(1);
  });

  it('barely moves on the first sample', () => {
    const state = recordMessage(initialRhythm(NOW), NOW, 30, 'UTC');
    const multiplier = rhythmMultiplier(state, NOW, 'UTC');
    // One message is one cell at the floor baseline, and the linear ramp gives it
    // 1/20 of its full effect: an almost perfect no-op, which is the point.
    expect(multiplier).toBeGreaterThanOrEqual(1);
    expect(multiplier).toBeLessThan(1.05);
  });
});

describe('learning', () => {
  /** A state with `count` messages in every weekday's `hour` cell. */
  function atHour(hour: number, count: number): ReturnType<typeof initialRhythm> {
    const base = initialRhythm(NOW);
    return {
      counts: base.counts.map((_, index) => (index % 24 === hour ? count : 0)),
      samples: count * 7,
      updatedAt: NOW,
    };
  }

  it('favours the hour the user actually writes in', () => {
    const state = atHour(9, 10);
    const nine = rhythmMultiplier(state, Date.UTC(2026, 10, 2, 9, 30, 0), 'UTC');
    const three = rhythmMultiplier(state, Date.UTC(2026, 10, 2, 3, 30, 0), 'UTC');
    expect(nine).toBeGreaterThan(1);
    expect(three).toBeLessThan(1);
  });

  it('never leaves the documented bounds', () => {
    const state = atHour(9, 1_000);
    for (const hour of [0, 3, 9, 15, 23]) {
      const value = rhythmMultiplier(state, Date.UTC(2026, 10, 2, hour, 0, 0), 'UTC');
      expect(value).toBeGreaterThanOrEqual(RHYTHM_MIN);
      expect(value).toBeLessThanOrEqual(RHYTHM_MAX);
    }
  });

  it('converges toward the learned ratio as samples accumulate', () => {
    const few = atHour(9, 1);
    const many = atHour(9, 500);
    const at9 = Date.UTC(2026, 10, 2, 9, 30, 0);
    expect(rhythmMultiplier(many, at9, 'UTC')).toBeGreaterThan(rhythmMultiplier(few, at9, 'UTC'));
  });
});

describe('decay', () => {
  it('halves after one half-life', () => {
    expect(decayFactor(30 * DAY, 30)).toBeCloseTo(0.5, 6);
    expect(decayFactor(60 * DAY, 30)).toBeCloseTo(0.25, 6);
    expect(decayFactor(0, 30)).toBe(1);
  });

  it('treats a non-positive half-life as immediate forgetting', () => {
    expect(decayFactor(DAY, 0)).toBe(0);
  });

  it('shrinks the counts and the sample weight together', () => {
    const state = recordMessage(initialRhythm(NOW), NOW, 30, 'UTC');
    const later = decayRhythm(state, NOW + 30 * DAY, 30);
    expect(later.counts[cellFor(NOW, 'UTC')]).toBeCloseTo(0.5, 6);
    expect(later.samples).toBeCloseTo(0.5, 6);
    expect(later.updatedAt).toBe(NOW + 30 * DAY);
  });

  it('does not move the state when no time passed', () => {
    const state = initialRhythm(NOW);
    expect(decayRhythm(state, NOW, 30)).toBe(state);
  });
});

describe('cells', () => {
  it('indexes weekday × hour', () => {
    // 2026-11-02 is a Monday (weekday 1).
    expect(cellFor(NOW, 'UTC')).toBe(1 * 24 + 9);
    expect(weekdayFor(NOW, 'UTC')).toBe(1);
  });

  it('reads the weekday in the given zone', () => {
    // 2026-11-02 23:00 UTC is 2026-11-03 07:00 in Shanghai (a Tuesday).
    const late = Date.UTC(2026, 10, 2, 23, 0, 0);
    expect(weekdayFor(late, 'UTC')).toBe(1);
    expect(weekdayFor(late, 'Asia/Shanghai')).toBe(2);
    expect(cellFor(late, 'Asia/Shanghai')).toBe(2 * 24 + 7);
  });
});

describe('RhythmStore', () => {
  it('accumulates samples per session and keeps sessions apart', () => {
    const store = new RhythmStore();
    store.record('s1', NOW, 30, 'UTC');
    store.record('s1', NOW + HOUR, 30, 'UTC');
    expect(store.has('s1')).toBe(true);
    expect(store.has('s2')).toBe(false);
    expect(store.get('s1', NOW + HOUR, 30).samples).toBeCloseTo(2, 2);
  });

  it('round-trips through serialize/restore', () => {
    const store = new RhythmStore();
    store.record('s1', NOW, 30, 'UTC');
    const serialized = store.serialize('s1', NOW, 30);
    expect(serialized).toBeDefined();

    const restored = new RhythmStore();
    restored.restore('s1', serialized);
    expect(restored.get('s1', NOW, 30).samples).toBeCloseTo(1, 2);
  });

  it('serializes nothing for a session it never observed', () => {
    expect(new RhythmStore().serialize('nope', NOW, 30)).toBeUndefined();
  });

  it('rejects a malformed histogram on restore', () => {
    const store = new RhythmStore();
    store.restore('s1', { counts: [1, 2, 3], samples: 1, updatedAt: NOW });
    store.restore('s1', { counts: new Array(168).fill(1), samples: -1, updatedAt: NOW });
    store.restore('s1', 'nope');
    expect(store.has('s1')).toBe(false);
  });
});

describe('isRhythmState', () => {
  it('accepts a well-formed state and rejects a wrong-length one', () => {
    expect(isRhythmState(initialRhythm(NOW))).toBe(true);
    expect(isRhythmState({ counts: [0], samples: 0, updatedAt: NOW })).toBe(false);
  });
});

describe('the minimum-sample gate', () => {
  it('stays exactly neutral below RHYTHM_MIN_SAMPLES, even with a clear habit', () => {
    // One message at 09:00 is not a habit. Without the gate its recorded cell
    // reads `learned = 1` and every other cell drops to 1 − 1/20: exactly the
    // default lookahead margin, so a greeting at a perfect window would slip.
    const counters = { counts: new Array<number>(RHYTHM_CELLS).fill(0), updatedAt: NOW };
    counters.counts[cellFor(NOW, 'UTC')] = RHYTHM_MIN_SAMPLES - 1;
    const state = { ...counters, samples: RHYTHM_MIN_SAMPLES - 1 };
    expect(rhythmMultiplier(state, NOW, 'UTC')).toBe(1);

    const armed = {
      counts: counters.counts,
      samples: RHYTHM_MIN_SAMPLES,
      updatedAt: NOW,
    };
    expect(rhythmMultiplier(armed, NOW, 'UTC')).not.toBe(1);
  });
});

describe('the sample weight actually ramps', () => {
  it('gives more weight to more evidence, at the same habit strength', () => {
    // Same shape, different evidence: mutating `weight` to a constant 1 would make
    // these equal, and would also blow past the "one message moves almost nothing"
    // promise that the cold-start tests rely on.
    const at9 = Date.UTC(2026, 10, 2, 9, 30, 0);
    const build = (count: number) => {
      const counts = new Array<number>(RHYTHM_CELLS).fill(0);
      counts[cellFor(at9, 'UTC')] = count;
      return { counts, samples: count, updatedAt: at9 };
    };
    const weak = rhythmMultiplier(build(RHYTHM_MIN_SAMPLES), at9, 'UTC');
    const strong = rhythmMultiplier(build(200), at9, 'UTC');
    expect(strong).toBeGreaterThan(weak);
  });

  it('stays exactly at the bounds for an extreme single-cell history', () => {
    const counts = new Array<number>(RHYTHM_CELLS).fill(0);
    counts[0] = 10_000;
    const state = { counts, samples: 10_000, updatedAt: NOW };
    expect(rhythmMultiplier(state, NOW + 9 * HOUR, 'UTC')).toBe(RHYTHM_MIN);
    expect(rhythmMultiplier({ ...state, updatedAt: NOW }, Date.UTC(2026, 10, 1, 0, 30, 0), 'UTC')).toBe(
      RHYTHM_MAX,
    );
  });
});
