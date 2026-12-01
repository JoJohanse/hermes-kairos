import { describe, expect, it } from 'vitest';
import {
  buildCalibration,
  type CalibrationAuditLine,
  type CalibrationOutcomeLine,
} from './calibration.js';

/** One audit line carrying an `initiate` probability. */
function auditLine(sessionId: string, ts: number, initiate: number): CalibrationAuditLine {
  return {
    ts,
    sessionId,
    answers: {
      gate: { type: 'choice', choice: 'initiate', probabilities: { initiate } },
    },
    mappedOutcome: 'generate',
    legacyOutcome: 'hold',
  };
}

function deliveredLine(
  sessionId: string,
  deliveredAt: number,
  gateMode: 'score' | 'jev' | 'llm',
  pInitiate?: number,
): CalibrationOutcomeLine {
  return {
    type: 'delivered',
    sessionId,
    deliveredAt,
    gateMode,
    ...(pInitiate === undefined ? {} : { pInitiate }),
  };
}

function resolvedLine(
  sessionId: string,
  refDeliveredAt: number,
  outcome: 'engaged' | 'ignored' | 'negative',
): CalibrationOutcomeLine {
  return { type: 'resolved', sessionId, refDeliveredAt, outcome };
}

describe('buildCalibration', () => {
  it('returns zeros (never NaN) for empty input', () => {
    const metrics = buildCalibration([], []);
    expect(metrics).toEqual({
      judgments: 0,
      deliveries: 0,
      resolved: 0,
      engaged: 0,
      ignored: 0,
      negative: 0,
      unresolvedPending: 0,
      byGateMode: { score: 0, jev: 0, llm: 0 },
      bins: [
        { lower: 0, upper: 0.2, count: 0, meanPredicted: 0, actualEngagedRate: 0 },
        { lower: 0.2, upper: 0.4, count: 0, meanPredicted: 0, actualEngagedRate: 0 },
        { lower: 0.4, upper: 0.6, count: 0, meanPredicted: 0, actualEngagedRate: 0 },
        { lower: 0.6, upper: 0.8, count: 0, meanPredicted: 0, actualEngagedRate: 0 },
        { lower: 0.8, upper: 1, count: 0, meanPredicted: 0, actualEngagedRate: 0 },
      ],
      ece: 0,
      brier: 0,
      coverage: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
      cost: {
        byMode: {
          score: { gateCalls: 0, gateTokens: 0, otherTokens: 0, deliveries: 0 },
          jev: { gateCalls: 0, gateTokens: 0, otherTokens: 0, deliveries: 0 },
          llm: { gateCalls: 0, gateTokens: 0, otherTokens: 0, deliveries: 0 },
        },
        gateTokens: 0,
        otherTokens: 0,
        gateShare: 0,
      },
      byIntent: [],
    });
  });

  it('scores perfectly calibrated predictions with ECE 0', () => {
    const audits: CalibrationAuditLine[] = [];
    const outcomes: CalibrationOutcomeLine[] = [];
    const truth: Array<'engaged' | 'ignored'> = ['engaged', 'ignored', 'engaged', 'ignored'];
    truth.forEach((outcome, i) => {
      const deliveredAt = 1_000 + i;
      audits.push(auditLine(`s${i}`, deliveredAt, 0.5));
      outcomes.push(deliveredLine(`s${i}`, deliveredAt, 'jev'));
      outcomes.push(resolvedLine(`s${i}`, deliveredAt, outcome));
    });

    const metrics = buildCalibration(audits, outcomes);

    expect(metrics.ece).toBeCloseTo(0, 10);
    expect(metrics.brier).toBeCloseTo(0.25, 10);
    expect(metrics.coverage).toBe(1);
    expect(metrics.engaged).toBe(2);
    expect(metrics.ignored).toBe(2);
    expect(metrics.byGateMode).toEqual({ score: 0, jev: 4, llm: 0 });
    const bin = metrics.bins[2];
    expect(bin?.count).toBe(4);
    expect(bin?.meanPredicted).toBeCloseTo(0.5, 10);
    expect(bin?.actualEngagedRate).toBeCloseTo(0.5, 10);
  });

  it('reports a large ECE for inverted calibration', () => {
    const audits = [auditLine('a', 1_000, 0.1), auditLine('b', 2_000, 0.9)];
    const outcomes = [
      deliveredLine('a', 1_000, 'jev'),
      resolvedLine('a', 1_000, 'engaged'),
      deliveredLine('b', 2_000, 'jev'),
      resolvedLine('b', 2_000, 'ignored'),
    ];

    const metrics = buildCalibration(audits, outcomes);

    expect(metrics.ece).toBeCloseTo(0.9, 10);
    expect(metrics.brier).toBeCloseTo(0.81, 10);
  });

  it('excludes score-mode deliveries with no judgment from calibration but counts them', () => {
    const outcomes = [
      deliveredLine('s1', 1_000, 'score'),
      resolvedLine('s1', 1_000, 'engaged'),
    ];

    const metrics = buildCalibration([], outcomes);

    expect(metrics.deliveries).toBe(1);
    expect(metrics.resolved).toBe(1);
    expect(metrics.engaged).toBe(1);
    expect(metrics.coverage).toBe(0);
    expect(metrics.ece).toBe(0);
    expect(metrics.brier).toBe(0);
    expect(metrics.byGateMode.score).toBe(1);
    expect(metrics.unresolvedPending).toBe(0);
  });

  it('falls back to the delivered pInitiate when the audit line rotated away', () => {
    const outcomes = [
      deliveredLine('s1', 1_000, 'llm', 0.7),
      resolvedLine('s1', 1_000, 'engaged'),
    ];

    const metrics = buildCalibration([], outcomes);

    expect(metrics.coverage).toBe(1);
    expect(metrics.ece).toBeCloseTo(0.3, 10);
    expect(metrics.bins[3]?.count).toBe(1);
    expect(metrics.bins[3]?.meanPredicted).toBeCloseTo(0.7, 10);
    expect(metrics.bins[3]?.actualEngagedRate).toBe(1);
  });

  it('joins an audit judgment within ±2s of the delivery', () => {
    const withinTolerance = buildCalibration(
      [auditLine('s1', 2_500, 0.8)],
      [deliveredLine('s1', 1_000, 'jev'), resolvedLine('s1', 1_000, 'engaged')],
    );
    expect(withinTolerance.coverage).toBe(1);
    expect(withinTolerance.bins[4]?.count).toBe(1);

    const outsideTolerance = buildCalibration(
      [auditLine('s1', 3_500, 0.8)],
      [deliveredLine('s1', 1_000, 'jev'), resolvedLine('s1', 1_000, 'engaged')],
    );
    expect(outsideTolerance.coverage).toBe(0);
    expect(outsideTolerance.ece).toBe(0);
  });

  it('sums provider token usage across audit lines', () => {
    const audits: CalibrationAuditLine[] = [
      { ...auditLine('s1', 1, 0.5), usage: { inputTokens: 10, outputTokens: 2 } },
      { ...auditLine('s2', 2, 0.5), usage: { inputTokens: 5 } },
    ];
    const metrics = buildCalibration(audits, []);
    expect(metrics.tokenUsage).toEqual({ inputTokens: 15, outputTokens: 2 });
    expect(metrics.judgments).toBe(2);
  });

  it('counts per mode and leaves unmatched deliveries pending', () => {
    const outcomes = [
      deliveredLine('a', 1, 'score'),
      deliveredLine('b', 2, 'jev'),
      deliveredLine('c', 3, 'llm'),
      resolvedLine('a', 1, 'engaged'),
    ];
    const metrics = buildCalibration([], outcomes);
    expect(metrics.byGateMode).toEqual({ score: 1, jev: 1, llm: 1 });
    expect(metrics.unresolvedPending).toBe(2);
  });

  it('counts the reserved negative class but excludes it from calibration', () => {
    const outcomes = [
      deliveredLine('a', 1, 'jev'),
      resolvedLine('a', 1, 'negative'),
    ];
    const metrics = buildCalibration([], outcomes);
    expect(metrics.negative).toBe(1);
    expect(metrics.engaged).toBe(0);
    expect(metrics.ignored).toBe(0);
    expect(metrics.resolved).toBe(1);
    expect(metrics.coverage).toBe(0);
  });

  it('supports a custom bin count', () => {
    const outcomes = [
      deliveredLine('a', 1, 'jev', 0.9),
      resolvedLine('a', 1, 'engaged'),
    ];
    const metrics = buildCalibration([], outcomes, { bins: 2 });
    expect(metrics.bins).toHaveLength(2);
    expect(metrics.bins[1]?.count).toBe(1);
    expect(metrics.ece).toBeCloseTo(0.1, 10); // |1 - 0.9|
  });

  it('aggregates per-mode gate/other token cost and deliveries (F-COST)', () => {
    const audits: CalibrationAuditLine[] = [
      {
        ...auditLine('s1', 1, 0.5),
        provider: 'jev',
        usage: { inputTokens: 12, outputTokens: 3 },
        tickUsage: {
          gate: { inputTokens: 12, outputTokens: 3 },
          assessment: { inputTokens: 4, outputTokens: 1 },
          generation: { inputTokens: 10, outputTokens: 5 },
        },
      },
      {
        ...auditLine('s2', 2, 0.5),
        provider: 'llm',
        tickUsage: { gate: { inputTokens: 2, outputTokens: 1 } },
      },
      // A pre-tickUsage jev line falls back to the top-level `usage`.
      { ...auditLine('s3', 3, 0.5), provider: 'jev', usage: { inputTokens: 5, outputTokens: 5 } },
    ];
    const outcomes = [deliveredLine('s1', 1, 'jev'), deliveredLine('s2', 2, 'llm')];

    const metrics = buildCalibration(audits, outcomes);

    expect(metrics.cost.byMode.jev).toEqual({
      gateCalls: 2,
      gateTokens: 25, // 15 (tickUsage.gate) + 10 (top-level usage fallback)
      otherTokens: 20, // assessment 4+1 + generation 10+5
      deliveries: 1,
    });
    expect(metrics.cost.byMode.llm).toEqual({
      gateCalls: 1,
      gateTokens: 3,
      otherTokens: 0,
      deliveries: 1,
    });
    expect(metrics.cost.byMode.score).toEqual({
      gateCalls: 0,
      gateTokens: 0,
      otherTokens: 0,
      deliveries: 0,
    });
    expect(metrics.cost.gateTokens).toBe(28);
    expect(metrics.cost.otherTokens).toBe(20);
    expect(metrics.cost.gateShare).toBeCloseTo(28 / 48, 10);
  });

  it('counts a reused verdict as cost, never as a judgment or a gate call', () => {
    const audits: CalibrationAuditLine[] = [
      // The judgment.
      { ...auditLine('s1', 1, 0.5), provider: 'llm', tickUsage: { gate: { inputTokens: 2, outputTokens: 1 } } },
      // A later tick that reused the verdict and went on to generate.
      {
        ...auditLine('s1', 2, 0.5),
        provider: 'llm',
        memoHit: true,
        tickUsage: { generation: { inputTokens: 10, outputTokens: 5 } },
      },
      // One that reused it and spent nothing: there is no such line in practice.
      { ...auditLine('s1', 3, 0.5), provider: 'llm', memoHit: true },
    ];
    // The delivery happened under the reused verdict, so only that line is near it.
    const outcomes = [deliveredLine('s1', 2, 'llm'), resolvedLine('s1', 2, 'engaged')];

    const metrics = buildCalibration(audits, outcomes);

    expect(metrics.judgments).toBe(1);
    expect(metrics.cost.byMode.llm).toEqual({
      gateCalls: 1,
      gateTokens: 3,
      otherTokens: 15,
      deliveries: 1,
    });
    // The probability a reused verdict carries still calibrates its delivery.
    expect(metrics.coverage).toBe(1);
    expect(metrics.brier).toBeCloseTo(0.25, 10); // (0.5 - 1)^2
  });
});

describe('buildCalibration: per intent (phase 2)', () => {
  const deliveredWithIntent = (
    sessionId: string,
    at: number,
    intent?: string,
  ): CalibrationOutcomeLine => ({
    type: 'delivered',
    sessionId,
    deliveredAt: at,
    gateMode: 'score',
    ...(intent === undefined ? {} : { intent }),
  });

  it('attributes resolutions and reaction labels to the delivery\'s intent', () => {
    const outcomes: CalibrationOutcomeLine[] = [
      deliveredWithIntent('s1', 1_000, 'followup'),
      resolvedLine('s1', 1_000, 'engaged'),
      { type: 'annotated', sessionId: 's1', refDeliveredAt: 1_000, reaction: 'positive', at: 2_000 },
      deliveredWithIntent('s1', 5_000, 'care'),
      resolvedLine('s1', 5_000, 'ignored'),
      { type: 'annotated', sessionId: 's1', refDeliveredAt: 5_000, reaction: 'negative', at: 6_000 },
    ];
    const metrics = buildCalibration([], outcomes);

    const followup = metrics.byIntent.find((row) => row.intent === 'followup');
    expect(followup).toMatchObject({ deliveries: 1, resolved: 1, engaged: 1, responseRate: 1 });
    expect(followup?.reactions.positive).toBe(1);

    const care = metrics.byIntent.find((row) => row.intent === 'care');
    expect(care).toMatchObject({ deliveries: 1, resolved: 1, engaged: 0, responseRate: 0 });
    expect(care?.reactions.negative).toBe(1);
  });

  it('reports a phase-1 delivery with no intent as resume', () => {
    const outcomes: CalibrationOutcomeLine[] = [
      deliveredWithIntent('s1', 1_000),
      resolvedLine('s1', 1_000, 'engaged'),
    ];
    const metrics = buildCalibration([], outcomes);
    expect(metrics.byIntent).toEqual([
      {
        intent: 'resume',
        deliveries: 1,
        resolved: 1,
        engaged: 1,
        ignored: 0,
        responseRate: 1,
        reactions: { positive: 0, neutral: 0, dismissive: 0, negative: 0 },
      },
    ]);
  });

  it('orders intents by the fixed list, unknown ones last', () => {
    const outcomes: CalibrationOutcomeLine[] = [
      deliveredWithIntent('s1', 1, 'mystery'),
      deliveredWithIntent('s1', 2, 'resume'),
      deliveredWithIntent('s1', 3, 'care'),
    ];
    expect(buildCalibration([], outcomes).byIntent.map((row) => row.intent)).toEqual([
      'care',
      'resume',
      'mystery',
    ]);
  });
});
