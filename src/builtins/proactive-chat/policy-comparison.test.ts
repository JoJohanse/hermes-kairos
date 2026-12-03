import { describe, expect, it } from 'vitest';
import {
  comparePolicies,
  MIN_COMPARISON_LINES,
  policyComparisonVerdict,
} from './policy-comparison.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 10, 2, 0, 0, 0);

function wouldSend(
  at: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'would-send',
    at,
    sessionId: 's1',
    intent: 'resume',
    utility: 0.7,
    threshold: 0.6,
    actualOutcome: 'generate',
    ...overrides,
  };
}

function scoreOnly(at: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'score-only',
    at,
    sessionId: 's1',
    utilityReason: 'better_moment_ahead',
    scoreValue: 0.8,
    ...overrides,
  };
}

describe('comparePolicies', () => {
  it('returns zeros for an empty stream rather than NaN', () => {
    const metrics = comparePolicies([]);
    expect(metrics.lines).toBe(0);
    expect(metrics.window).toBeUndefined();
    expect(metrics.agreement).toEqual({ both: 0, utilityOnly: 0, scoreOnly: 0 });
    expect(metrics.utilitySendsPerDay).toBe(0);
    expect(metrics.scoreSendsPerDay).toBe(0);
    expect(metrics.byIntent).toEqual([]);
    expect(metrics.bySession).toEqual([]);
  });

  it('splits agreement into both / utility-only / score-only', () => {
    const metrics = comparePolicies([
      wouldSend(BASE, { actualOutcome: 'generate' }),
      wouldSend(BASE + HOUR, { actualOutcome: 'hold' }),
      wouldSend(BASE + 2 * HOUR, { actualOutcome: 'skip' }),
      scoreOnly(BASE + 3 * HOUR),
    ]);
    expect(metrics.agreement).toEqual({ both: 1, utilityOnly: 2, scoreOnly: 1 });
    // `score` would speak on its own `generate` bands plus its `score-only` lines.
    expect(metrics.utilityWouldSend).toBe(3);
    expect(metrics.scoreWouldSend).toBe(2);
  });

  it('counts a would-send with a missing outcome as utility-only, not agreement', () => {
    // An unknown `actualOutcome` must not be read as "score would have too":
    // that would inflate agreement on a hand-edited line.
    const metrics = comparePolicies([{ ...wouldSend(BASE), actualOutcome: undefined }]);
    expect(metrics.agreement.utilityOnly).toBe(1);
    expect(metrics.agreement.both).toBe(0);
  });

  it('groups decline reasons, intents and sessions', () => {
    const metrics = comparePolicies([
      wouldSend(BASE, { intent: 'followup' }),
      wouldSend(BASE + HOUR, { intent: 'followup', actualOutcome: 'hold' }),
      wouldSend(BASE + 2 * HOUR, { intent: 'care', actualOutcome: 'hold' }),
      scoreOnly(BASE + 3 * HOUR, { utilityReason: 'better_moment_ahead' }),
      scoreOnly(BASE + 4 * HOUR, { utilityReason: 'silence_below_threshold', sessionId: 's2' }),
    ]);
    expect(metrics.declineReasons).toEqual({
      better_moment_ahead: 1,
      silence_below_threshold: 1,
    });
    expect(metrics.byIntent).toEqual([
      { intent: 'followup', utilityWouldSend: 2, scoreAlsoGenerates: 1 },
      { intent: 'care', utilityWouldSend: 1, scoreAlsoGenerates: 0 },
    ]);
    expect(metrics.bySession).toEqual([
      { sessionId: 's1', utilityWouldSend: 3, scoreOnly: 1 },
      { sessionId: 's2', utilityWouldSend: 0, scoreOnly: 1 },
    ]);
  });

  it('computes the window and per-day rates from the line timestamps', () => {
    const metrics = comparePolicies([
      wouldSend(BASE),
      wouldSend(BASE + DAY),
      wouldSend(BASE + 2 * DAY),
    ]);
    // Derived from the first→last line: a disagreement span, flagged as such.
    expect(metrics.window).toMatchObject({ start: BASE, end: BASE + 2 * DAY, days: 2, derived: true });
    expect(metrics.utilitySendsPerDay).toBeCloseTo(1.5, 10);
    expect(metrics.scoreSendsPerDay).toBeCloseTo(1.5, 10);
  });

  it('uses a declared window for the denominator when one is given', () => {
    // Lines cluster in one day, but the run lasted ten: the declared window is
    // the honest denominator, and it must not be flagged as derived.
    const metrics = comparePolicies(
      [wouldSend(BASE), wouldSend(BASE + HOUR)],
      { since: BASE, until: BASE + 10 * DAY },
    );
    expect(metrics.window).toMatchObject({ days: 10, derived: false });
    expect(metrics.utilitySendsPerDay).toBeCloseTo(0.2, 10);
  });

  it('drops malformed lines without discarding the rest', () => {
    const metrics = comparePolicies([
      { type: 'would-send' }, // no `at`
      { type: 'nonsense', at: BASE },
      null,
      'text',
      wouldSend(BASE),
    ]);
    expect(metrics.lines).toBe(1);
    expect(metrics.utilityWouldSend).toBe(1);
  });
});

describe('policyComparisonVerdict', () => {
  /**
   * A stream with `utilityOnly` utility-only ticks and `scoreOnly` score-only
   * ticks. The utility-only lines use `actualOutcome: 'hold'` so they do not also
   * count as `score` sends — otherwise every utility send would inflate the
   * denominator it is being compared against.
   */
  function stream(utilityOnly: number, scoreOnlyCount: number): unknown[] {
    const lines: unknown[] = [];
    for (let index = 0; index < utilityOnly; index += 1) {
      lines.push(wouldSend(BASE + index * HOUR, { actualOutcome: 'hold' }));
    }
    for (let index = 0; index < scoreOnlyCount; index += 1) {
      lines.push(scoreOnly(BASE + index * HOUR));
    }
    return lines;
  }

  it('refuses a verdict below the data threshold', () => {
    const metrics = comparePolicies(stream(5, 5));
    expect(metrics.lines).toBe(10);
    expect(policyComparisonVerdict(metrics)).toEqual({
      intrusivenessNotWorse: false,
      volumeRatio: undefined,
      enoughData: false,
    });
  });

  it('says utility is worse when score never spoke and utility did', () => {
    // The clearest failure a switch can have — utility speaking where score would
    // not have — must not hide behind "not enough data": it *is* the evidence.
    const metrics = comparePolicies(stream(MIN_COMPARISON_LINES + 5, 0));
    expect(metrics.scoreWouldSend).toBe(0);
    expect(metrics.utilityWouldSend).toBe(MIN_COMPARISON_LINES + 5);
    expect(policyComparisonVerdict(metrics)).toEqual({
      intrusivenessNotWorse: false,
      volumeRatio: undefined,
      enoughData: true,
    });
  });

  it('refuses a verdict when neither policy spoke', () => {
    // Only agreement lines, no would-be sends on either side: nothing to judge.
    const lines: unknown[] = [];
    for (let index = 0; index < MIN_COMPARISON_LINES; index += 1) {
      lines.push(wouldSend(BASE + index * HOUR, { actualOutcome: 'hold' }));
    }
    // Strip the utility count by using lines that are neither type.
    const metrics = comparePolicies(lines.map((line) => ({ ...(line as object), type: 'unknown' })));
    expect(policyComparisonVerdict(metrics).enoughData).toBe(false);
  });

  it('says utility is no noisier when it speaks less often', () => {
    const metrics = comparePolicies(stream(10, 30));
    const verdict = policyComparisonVerdict(metrics);
    expect(verdict.enoughData).toBe(true);
    expect(verdict.intrusivenessNotWorse).toBe(true);
    // utility 10 against score 30 over the same window.
    expect(verdict.volumeRatio).toBeCloseTo(10 / 30, 10);
  });

  it('says utility is noisier when it speaks more often', () => {
    const metrics = comparePolicies(stream(30, 10));
    const verdict = policyComparisonVerdict(metrics);
    expect(verdict.intrusivenessNotWorse).toBe(false);
    expect(verdict.volumeRatio).toBeCloseTo(3, 10);
  });
});
