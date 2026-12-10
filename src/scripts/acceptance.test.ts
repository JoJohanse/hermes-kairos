import { describe, expect, it } from 'vitest';
import {
  ACCEPTANCE_PROFILES,
  attentiveUserFactory,
  checkAcceptance,
  formatAcceptanceReport,
  parseAcceptanceArgs,
  runAcceptanceProfile,
  runAcceptanceSuite,
  type AcceptanceComparison,
} from './acceptance.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('attentiveUserFactory', () => {
  it('ignores outreach outside the active window', () => {
    const model = attentiveUserFactory()();
    // 03:00 UTC is outside 07:00–22:00.
    expect(model(1, Date.UTC(2026, 10, 2, 3, 0, 0))).toEqual({});
    // 09:00 is inside.
    expect(model(2, Date.UTC(2026, 10, 2, 9, 0, 0))).toEqual({ afterMs: 4 * MINUTE });
  });

  it('ignores outreach closer than the spacing floor to the last answer', () => {
    const model = attentiveUserFactory({ minSpacingMs: 8 * HOUR })();
    const at = Date.UTC(2026, 10, 2, 9, 0, 0);
    expect(model(1, at)).toEqual({ afterMs: 4 * MINUTE });
    // 5 h later: inside the 8 h floor → ignored.
    expect(model(2, at + 5 * HOUR)).toEqual({});
    // 9 h later: past the floor → answered.
    expect(model(3, at + 9 * HOUR)).toEqual({ afterMs: 4 * MINUTE });
  });

  it('measures spacing from the last answer, not the last outreach', () => {
    // An ignored outreach must not push the floor forward: otherwise a policy
    // that spams would keep resetting the clock and never be answered.
    const model = attentiveUserFactory({ minSpacingMs: 8 * HOUR })();
    const at = Date.UTC(2026, 10, 2, 9, 0, 0);
    expect(model(1, at)).toEqual({ afterMs: 4 * MINUTE });
    expect(model(2, at + 5 * HOUR)).toEqual({}); // ignored, no floor update
    expect(model(3, at + 8 * HOUR)).toEqual({ afterMs: 4 * MINUTE }); // 8 h after the answer
  });

  it('gives each run its own history (the factory is why)', () => {
    const factory = attentiveUserFactory();
    const first = factory();
    const second = factory();
    const at = Date.UTC(2026, 10, 2, 9, 0, 0);
    expect(first(1, at)).toEqual({ afterMs: 4 * MINUTE });
    // A shared instance would have returned `{}` here: this is the bug the
    // factory exists to prevent, and it silently corrupted a paired run.
    expect(second(1, at)).toEqual({ afterMs: 4 * MINUTE });
  });
});

describe('runAcceptanceProfile', () => {
  it('runs both policies against the same user and reports both sides', async () => {
    const comparison = await runAcceptanceProfile(ACCEPTANCE_PROFILES[0]!);

    // The arms differ only in policy.
    expect(comparison.score.policy).toBe('score');
    expect(comparison.utility.policy).toBe('utility');
    expect(comparison.score.options.replyModel).toBe(comparison.utility.options.replyModel);
    // Every outreach is resolved one way or the other, except possibly the last
    // one, which can still be open when the simulated window ends.
    for (const arm of [comparison.score, comparison.utility]) {
      const resolved = arm.result.engaged + arm.result.ignored;
      expect(resolved).toBeLessThanOrEqual(arm.result.sends);
      expect(resolved).toBeGreaterThanOrEqual(arm.result.sends - 1);
    }
    expect(comparison.scoreResponseRate).toBeGreaterThan(0);
    expect(comparison.utilityResponseRate).toBeGreaterThan(0);
  }, 60_000);

  it('is deterministic across runs', async () => {
    const first = await runAcceptanceProfile(ACCEPTANCE_PROFILES[0]!);
    const second = await runAcceptanceProfile(ACCEPTANCE_PROFILES[0]!);
    expect(second.score.result.sendTimes).toEqual(first.score.result.sendTimes);
    expect(second.utility.result.sendTimes).toEqual(first.utility.result.sendTimes);
  }, 60_000);
});

describe('checkAcceptance', () => {
  function comparison(overrides: {
    scoreSends: number;
    utilitySends: number;
    scoreRate: number;
    utilityRate: number;
  }): AcceptanceComparison {
    const arm = (policy: 'score' | 'utility', sends: number, rate: number) => ({
      policy,
      options: { days: 7, intervalMs: MINUTE, deliveryMode: 'delegate' as const },
      result: {
        sends,
        sendTimes: [],
        sendTimestamps: [],
        sendIntents: [],
        firstSend: undefined,
        gateCalls: 0,
        llmCalls: 0,
        heldEvents: 0,
        maxQueue: 0,
        candidateSends: 0,
        engaged: Math.round(rate * sends),
        ignored: sends - Math.round(rate * sends),
        resolutions: [],
      },
    });
    return {
      id: 'X',
      description: 'synthetic',
      score: arm('score', overrides.scoreSends, overrides.scoreRate),
      utility: arm('utility', overrides.utilitySends, overrides.utilityRate),
      scoreResponseRate: overrides.scoreRate,
      utilityResponseRate: overrides.utilityRate,
      scorePerDay: overrides.scoreSends / 7,
      utilityPerDay: overrides.utilitySends / 7,
      scoreMedianLatencyMinutes: 4,
      utilityMedianLatencyMinutes: 4,
    };
  }

  it('passes when utility speaks less and answers at least as well', () => {
    const problems = checkAcceptance(
      comparison({ scoreSends: 14, utilitySends: 7, scoreRate: 0.6, utilityRate: 0.7 }),
      {
        scoreSends: 14,
        utilitySends: 7,
        utilityResponseRateAtLeastScore: true,
        utilityNoNoisierThanScore: true,
      },
    );
    expect(problems).toEqual([]);
  });

  it('fails when utility is noisier, even with a better response rate', () => {
    const problems = checkAcceptance(
      comparison({ scoreSends: 7, utilitySends: 14, scoreRate: 0.6, utilityRate: 0.9 }),
      {
        scoreSends: 7,
        utilitySends: 14,
        utilityResponseRateAtLeastScore: true,
        utilityNoNoisierThanScore: true,
      },
    );
    expect(problems).toEqual(['utility spoke more often (2.00/day vs 1.00/day)']);
  });

  it('fails when utility answers less often, even while quieter', () => {
    const problems = checkAcceptance(
      comparison({ scoreSends: 14, utilitySends: 7, scoreRate: 0.9, utilityRate: 0.6 }),
      {
        scoreSends: 14,
        utilitySends: 7,
        utilityResponseRateAtLeastScore: true,
        utilityNoNoisierThanScore: true,
      },
    );
    expect(problems).toEqual(['utility answered less often (60.0% vs 90.0%)']);
  });
});

describe('parseAcceptanceArgs', () => {
  it('accepts --profile A1, --profile=A1 and a bare positional', () => {
    expect(parseAcceptanceArgs([])).toEqual({ profiles: [] });
    expect(parseAcceptanceArgs(['--profile', 'A1'])).toEqual({ profiles: ['A1'] });
    expect(parseAcceptanceArgs(['--profile=A1'])).toEqual({ profiles: ['A1'] });
    expect(parseAcceptanceArgs(['A1'])).toEqual({ profiles: ['A1'] });
    expect(parseAcceptanceArgs(['--profile', 'A1', 'A2'])).toEqual({ profiles: ['A1', 'A2'] });
  });

  it('ignores unknown flags and a dangling --profile', () => {
    expect(parseAcceptanceArgs(['--verbose', 'A1'])).toEqual({ profiles: ['A1'] });
    expect(parseAcceptanceArgs(['--profile'])).toEqual({ profiles: [] });
  });
});

describe('acceptance suite', () => {
  it('reproduces every pinned baseline', async () => {
    const results = await runAcceptanceSuite();
    for (const { comparison, problems } of results) {
      expect(problems, comparison.id).toEqual([]);
    }
    expect(formatAcceptanceReport(results)).toContain(
      `${results.length} profiles match their acceptance baselines.`,
    );
  }, 120_000);
});
