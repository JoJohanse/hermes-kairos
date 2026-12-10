/**
 * Paired policy acceptance run (design doc §8.2 phase 4).
 *
 * The shadow stream can only say how often each policy *would* have spoken. The
 * acceptance criterion in §8.2 is two-sided — "utility is no worse on response
 * rate **and** intrusiveness" — and response rate requires a user who reacts to
 * what was actually sent. So this script runs the **same scripted user** against
 * both policies and compares the two runs.
 *
 * The user model decides the answer from **spacing and time of day**, not from a
 * per-day quota. That distinction matters: a quota model ("answer the first N of
 * the day") makes a 1/day policy win and a 2/day policy lose *by construction*,
 * whatever the timing — the result would be a property of the parameter, not of
 * the policy. The model here instead says:
 *
 * - an outreach outside the user's active window (07:00–22:00 UTC) is ignored;
 * - an outreach closer than `minSpacingMs` to the last *answered* one is ignored
 *   (fatigue — people dislike being contacted twice in quick succession).
 *
 * Neither policy is guaranteed to win. `score` fires at window edges (07:00,
 * 18:00 — 11 h apart) regardless of the user; `utility` starts around the same
 * times but, when the user answers, the reciprocity EWMA shortens its threshold
 * and it contacts *more* often — which can push it below the spacing floor and
 * start costing replies. The feedback loop is the thing under test.
 *
 * Everything is deterministic: the reaction is a pure function of the clock and
 * the answered history, so the baselines are exact and machine-independent.
 *
 * Run with `npm run acceptance`.
 */

import { fileURLToPath } from 'node:url';
import { runSimulation, type SimOptions, type SimResult } from './sim.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** One arm of a paired comparison. */
export interface AcceptanceArm {
  policy: 'score' | 'utility';
  options: SimOptions;
  result: SimResult;
}

/** The two-sided comparison of one profile. */
export interface AcceptanceComparison {
  id: string;
  description: string;
  score: AcceptanceArm;
  utility: AcceptanceArm;
  /** `engaged / (engaged + ignored)` for each arm; `undefined` with no resolution. */
  scoreResponseRate: number | undefined;
  utilityResponseRate: number | undefined;
  /** Outreaches per day for each arm. */
  scorePerDay: number;
  utilityPerDay: number;
  /**
   * Median latency of an engaged resolution, in minutes, or `undefined`.
   *
   * Resolution is FIFO (the plugin's `OutcomeTracker` rule), so this is the
   * latency of the resolution *line*, which can be booked against an earlier
   * delivery than the one the user was answering. It is a like-for-like
   * comparison between the two arms, not a true reply time.
   */
  scoreMedianLatencyMinutes: number | undefined;
  utilityMedianLatencyMinutes: number | undefined;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function responseRate(result: SimResult): number | undefined {
  const resolved = result.engaged + result.ignored;
  return resolved === 0 ? undefined : result.engaged / resolved;
}

function medianLatency(result: SimResult): number | undefined {
  const engaged = result.resolutions
    .filter((entry) => entry.outcome === 'engaged')
    .map((entry) => entry.latencyMs / MINUTE);
  return median(engaged);
}

/**
 * A user who answers on their own terms: in their active hours, and only when the
 * last answered outreach is not too recent.
 *
 * Two rules, both about *when* rather than *how many*:
 *
 * - an outreach outside `activeFromHour`..`activeToHour` (UTC) is ignored;
 * - an outreach closer than `minSpacingMs` to the last **answered** one is
 *   ignored — the fatigue rule. It is measured from the answer, not the previous
 *   outreach, so a policy that spaces its contacts is rewarded.
 *
 * The spacing floor is set below what either policy normally does (`score`'s two
 * windows are 11 h apart; `utility` starts at the same windows but shortens its
 * threshold as the user answers), so neither side wins by construction: a policy
 * only loses when its own feedback loop drives it inside the floor.
 *
 * It is deliberately a **model**, not evidence: the numbers below say what
 * happens *if* users behave this way. Real evidence has to come from the shadow
 * stream of a deployment (`npm run shadow`), which is why the switch decision is
 * recorded in the design doc rather than made here.
 *
 * A factory, not a model: the answered-history is state, and sharing one instance
 * between two runs would let the first run's sends decide the second run's
 * replies.
 */
export function attentiveUserFactory(options: {
  /** Answers within this long of an outreach that clears both rules. */
  promptMs?: number;
  /** Active-window start (UTC hour, inclusive). */
  activeFromHour?: number;
  /** Active-window end (UTC hour, exclusive). */
  activeToHour?: number;
  /** Minimum gap between two *answered* outreaches. */
  minSpacingMs?: number;
} = {}): () => (index: number, at: number) => { afterMs?: number } {
  const promptMs = options.promptMs ?? 4 * MINUTE;
  const from = options.activeFromHour ?? 7;
  const to = options.activeToHour ?? 22;
  const minSpacingMs = options.minSpacingMs ?? 8 * HOUR;
  return () => {
    /** When the user last answered. */
    let lastAnsweredAt: number | undefined;
    return (_index: number, at: number): { afterMs?: number } => {
      const hour = new Date(at).getUTCHours();
      if (hour < from || hour >= to) return {};
      if (lastAnsweredAt !== undefined && at - lastAnsweredAt < minSpacingMs) return {};
      lastAnsweredAt = at;
      return { afterMs: promptMs };
    };
  };
}

/** The profiles the acceptance run measures. */
export const ACCEPTANCE_PROFILES: readonly {
  id: string;
  description: string;
  startAt: number;
  days: number;
}[] = [
  {
    id: 'A1',
    description: 'attentive user (active hours + spacing floor), one week, both policies',
    startAt: Date.UTC(2026, 10, 2, 9, 0, 0),
    days: 7,
  },
  {
    id: 'A2',
    description: 'attentive user (active hours + spacing floor), four weeks, both policies',
    startAt: Date.UTC(2026, 10, 2, 9, 0, 0),
    days: 28,
  },
];

/**
 * Run both policies against one profile.
 *
 * The only difference between the arms is `policy`; every other option, the
 * clock, the user model and the config slice are shared, so any difference in
 * the numbers is the policy's.
 */
export async function runAcceptanceProfile(profile: {
  id: string;
  description: string;
  startAt: number;
  days: number;
}): Promise<AcceptanceComparison> {
  const base: SimOptions = {
    days: profile.days,
    intervalMs: 5 * MINUTE,
    deliveryMode: 'delegate',
    activityEchoMs: 5 * MINUTE,
    replyModel: attentiveUserFactory(),
  };
  const scoreOptions: SimOptions = { ...base, policy: 'score' };
  const utilityOptions: SimOptions = { ...base, policy: 'utility' };
  const [scoreResult, utilityResult] = await Promise.all([
    runSimulation(profile.startAt, scoreOptions),
    runSimulation(profile.startAt, utilityOptions),
  ]);
  const scoreArm: AcceptanceArm = { policy: 'score', options: scoreOptions, result: scoreResult };
  const utilityArm: AcceptanceArm = {
    policy: 'utility',
    options: utilityOptions,
    result: utilityResult,
  };
  return {
    id: profile.id,
    description: profile.description,
    score: scoreArm,
    utility: utilityArm,
    scoreResponseRate: responseRate(scoreResult),
    utilityResponseRate: responseRate(utilityResult),
    scorePerDay: scoreResult.sends / profile.days,
    utilityPerDay: utilityResult.sends / profile.days,
    scoreMedianLatencyMinutes: medianLatency(scoreResult),
    utilityMedianLatencyMinutes: medianLatency(utilityResult),
  };
}

/** What each profile is expected to show; a drift fails the run. */
export interface AcceptanceExpectation {
  scoreSends: number;
  utilitySends: number;
  /** `utility` must answer at least as well as `score`. */
  utilityResponseRateAtLeastScore: boolean;
  /** `utility` must speak no more often than `score`. */
  utilityNoNoisierThanScore: boolean;
}

/** The pinned expectations (measured, like `sim`'s baselines). */
export const ACCEPTANCE_EXPECTATIONS: Readonly<Record<string, AcceptanceExpectation>> = {
  A1: {
    scoreSends: 14,
    utilitySends: 12,
    // Phase 5: the reciprocity floor now holds `utility` at ≥8h, so it no
    // longer spends a cycle being ignored inside the user model's 8h spacing
    // floor. Both halves of §8.2 now hold — 12 sends / 1.71/day / 100% vs
    // 14 / 2.00 / 100% — at the cost of the old "quieter" selling point:
    // 1.71 is close to 2.00, so the claim is now "no discount on response
    // rate", not "quieter".
    utilityResponseRateAtLeastScore: true,
    utilityNoNoisierThanScore: true,
  },
  A2: {
    scoreSends: 56,
    utilitySends: 54,
    // Same mechanism at the high-engagement profile: 54 sends / 1.93/day /
    // 100% vs 56 / 2.00 / 100%. Still under the 2.00 ceiling, but only just.
    utilityResponseRateAtLeastScore: true,
    utilityNoNoisierThanScore: true,
  },
};

function pct(value: number | undefined): string {
  return value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

/** Check one comparison against its expectation; empty when it matches. */
export function checkAcceptance(
  comparison: AcceptanceComparison,
  expected: AcceptanceExpectation,
): string[] {
  const problems: string[] = [];
  if (comparison.score.result.sends !== expected.scoreSends) {
    problems.push(`score sends: expected ${expected.scoreSends}, got ${comparison.score.result.sends}`);
  }
  if (comparison.utility.result.sends !== expected.utilitySends) {
    problems.push(
      `utility sends: expected ${expected.utilitySends}, got ${comparison.utility.result.sends}`,
    );
  }
  if (expected.utilityNoNoisierThanScore && comparison.utilityPerDay > comparison.scorePerDay) {
    problems.push(
      `utility spoke more often (${comparison.utilityPerDay.toFixed(2)}/day vs ${comparison.scorePerDay.toFixed(2)}/day)`,
    );
  }
  if (expected.utilityResponseRateAtLeastScore) {
    const scoreRate = comparison.scoreResponseRate ?? 0;
    const utilityRate = comparison.utilityResponseRate ?? 0;
    if (utilityRate + 1e-9 < scoreRate) {
      problems.push(
        `utility answered less often (${pct(comparison.utilityResponseRate)} vs ${pct(comparison.scoreResponseRate)})`,
      );
    }
  }
  return problems;
}

/** Render the comparison table plus any mismatches. */
export function formatAcceptanceReport(
  comparisons: readonly { comparison: AcceptanceComparison; problems: string[] }[],
): string {
  const lines: string[] = [
    'id   policy   sends  /day   answered  median reply',
  ];
  for (const { comparison, problems } of comparisons) {
    for (const arm of [comparison.score, comparison.utility]) {
      const perDay = arm.result.sends / (comparison.utility.options.days);
      const rate = arm.policy === 'score' ? comparison.scoreResponseRate : comparison.utilityResponseRate;
      const latency =
        arm.policy === 'score'
          ? comparison.scoreMedianLatencyMinutes
          : comparison.utilityMedianLatencyMinutes;
      lines.push(
        `${comparison.id.padEnd(5)}${arm.policy.padEnd(9)}${String(arm.result.sends).padEnd(7)}` +
          `${perDay.toFixed(2).padEnd(7)}${pct(rate).padEnd(10)}` +
          `${latency === undefined ? 'n/a' : `${latency.toFixed(0)} min`}`,
      );
    }
    for (const problem of problems) lines.push(`     MISMATCH: ${problem}`);
  }
  const failed = comparisons.filter((entry) => entry.problems.length > 0).length;
  lines.push(
    failed === 0
      ? `${comparisons.length} profiles match their acceptance baselines.`
      : `${failed} of ${comparisons.length} profiles drifted from their baselines.`,
  );
  return lines.join('\n');
}

/** Run every profile and compare against the pinned expectations. */
export async function runAcceptanceSuite(ids?: readonly string[]): Promise<
  { comparison: AcceptanceComparison; problems: string[] }[]
> {
  const out: { comparison: AcceptanceComparison; problems: string[] }[] = [];
  for (const profile of ACCEPTANCE_PROFILES) {
    if (ids !== undefined && ids.length > 0 && !ids.includes(profile.id)) continue;
    const comparison = await runAcceptanceProfile(profile);
    const expected = ACCEPTANCE_EXPECTATIONS[profile.id];
    out.push({
      comparison,
      problems: expected === undefined ? [] : checkAcceptance(comparison, expected),
    });
  }
  return out;
}

/**
 * Parse the profile ids to run.
 *
 * Accepts `--profile A1`, `--profile=A1` and a bare positional `A1`, because
 * `npm run acceptance -- A1` is the shortest form people actually type. Unknown
 * flags are ignored.
 */
export function parseAcceptanceArgs(argv: readonly string[]): { profiles: string[] } {
  const profiles: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--profile') {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        profiles.push(next);
        index += 1;
      }
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (value !== '') profiles.push(value);
    } else if (!arg.startsWith('--')) {
      profiles.push(arg);
    }
  }
  return { profiles };
}

/** CLI entry: `npm run acceptance [-- --profile A1]`. Exit code 1 on drift. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { profiles } = parseAcceptanceArgs(argv);
  const results = await runAcceptanceSuite(profiles);
  console.log(formatAcceptanceReport(results));
  return results.some((entry) => entry.problems.length > 0) ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
