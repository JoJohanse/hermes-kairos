/**
 * The `utility` sending policy (design doc §6.4.1), phase 1.
 *
 * `score` answers "is the number big enough?"; `utility` answers "is *now* the
 * best moment I can see?". Waiting becomes a first-class answer, which is what
 * stops every outreach from landing on the first minute of a time window.
 *
 *   send  ⟺  eligible(now)
 *          ∧  U(now) ≥ θ
 *          ∧  U(now) ≥ max(U(τ) for τ in (now, now + H]) − margin
 *   U(t)  =  value × timeFitness(t) × rhythm(t) × heat(t) × sendBudget(t)
 *
 * In phase 1 the only intent is `resume` (a silence greeting). It has no
 * competing candidate, so `value` is 1 and its θ is the configured
 * `sendThreshold`; `rhythm` and `heat` are not modelled yet and stay 1. Phase 2
 * introduces ranked candidates, where `value = priority × intentPrior × freshness`.
 *
 * Pure: every clock, count and state arrives as a parameter.
 */

import {
  DEFAULT_TIME_WINDOWS,
  evaluateGuardrails,
  ONE_DAY_MS,
  ONE_HOUR_MS,
  timeFitnessAt,
  type GuardrailInput,
} from './decision.js';
import type { ConversationClocks } from './clocks.js';
import { userAbsenceMs, userSideActivityAt } from './clocks.js';
import {
  isMutedAt,
  resumeMuted,
  silenceElapsed,
  silenceThresholdMs,
  type ReciprocityState,
  type SilenceThresholdConfig,
} from './reciprocity.js';
import type { ProactiveDecisionConfig } from './types.js';

/** Intent this policy can send in phase 1. */
export type UtilityIntent = 'resume';

/** Knobs for {@link evaluateUtility}. */
export interface UtilityPolicyConfig {
  /** How far ahead to compare moment quality, in minutes. */
  lookaheadMinutes: number;
  /** How much better a future moment must be to be worth waiting for. */
  margin: number;
  /** Upper bound of the deterministic delay applied to a `resume`, in minutes. */
  jitterMinutes: number;
}

/** Inputs to one utility evaluation. All state arrives here. */
export interface UtilityInput {
  now: number;
  clocks: ConversationClocks;
  reciprocity: ReciprocityState;
  silence: SilenceThresholdConfig;
  utility: UtilityPolicyConfig;
  /** The plugin's `decision` slice: thresholds, caps, windows, quiet hours. */
  decision: ProactiveDecisionConfig;
  /** IANA zone for the time windows and quiet hours; empty means server-local. */
  timeZone?: string;
  /** Deterministic seed for the jitter (the session id), so tests reproduce it. */
  jitterSeed: string;
  /** Proactive sends inside the trailing hour. */
  sentThisHour: number;
  /** Proactive sends inside the trailing day. */
  sentToday: number;
  /**
   * Whether an outreach is still awaiting the user's answer. A `resume` greeting
   * waits: with the previous one unresolved there is no evidence yet about
   * whether this user wants to be written to, and asking twice in one silence
   * episode is exactly the behaviour D1 exists to prevent.
   */
  openOutreach?: boolean;
}

/** What the policy decided, with the arithmetic behind it. */
export interface UtilityBreakdown {
  intent: UtilityIntent;
  /** Ranking value of the candidate. Always 1 for `resume` in phase 1. */
  value: number;
  timeFitness: number;
  sendBudget: number;
  utility: number;
  threshold: number;
  /** Best utility seen in the lookahead window, and when. */
  lookaheadBest: number;
  lookaheadAt: number | undefined;
  silenceMinutes: number;
  silenceThresholdMinutes: number;
}

/** Result of one utility evaluation. */
export type UtilityDecision =
  | { kind: 'none'; reason: string }
  | { kind: 'wait'; reason: string; breakdown: UtilityBreakdown }
  | {
      kind: 'send';
      intent: UtilityIntent;
      reason: string;
      utility: number;
      breakdown: UtilityBreakdown;
    };

/** The default `utility` slice. */
export const DEFAULT_UTILITY_POLICY: UtilityPolicyConfig = {
  lookaheadMinutes: 180,
  margin: 0.05,
  jitterMinutes: 20,
};

const MINUTE_MS = 60_000;

/**
 * FNV-1a over the seed: a stable 32-bit hash, so the same session on the same
 * local day always waits the same few minutes.
 */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Local `YYYY-MM-DD` for the jitter bucket; a UTC day keeps tests timezone-free. */
function dayKey(atMs: number): string {
  const date = new Date(atMs);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/**
 * Deterministic delay in `[0, jitterMaxMs]` for one (seed, local day) pair.
 *
 * It exists to break the "every outreach at 18:00 sharp" signature: the silence
 * threshold rarely lands mid-window, so without it every session would start
 * exactly at a window edge.
 */
export function jitterMs(seed: string, atMs: number, jitterMaxMinutes: number): number {
  const span = Math.max(0, jitterMaxMinutes) * MINUTE_MS;
  if (span === 0) return 0;
  return hash32(`${seed}|${dayKey(atMs)}`) % (span + 1);
}

/** The same guardrails `score` uses, but measured from the user-side clock. */
function guardrailInput(input: UtilityInput): GuardrailInput {
  const lastSend = input.clocks.lastOutreachAt;
  return {
    now: input.now,
    lastMessageAt: userSideActivityAt(input.clocks),
    lastProactiveSendAt: lastSend,
    sentThisHour: input.sentThisHour,
    sentToday: input.sentToday,
    config: input.decision,
    ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
  };
}

/**
 * How many sends happened inside the trailing hour and day. Exposed so the
 * caller can reuse one `sends.recent()` read for both policies.
 */
export function countSends(
  sends: readonly number[],
  now: number,
): { sentThisHour: number; sentToday: number } {
  return {
    sentThisHour: sends.filter((at) => now - at < ONE_HOUR_MS).length,
    sentToday: sends.filter((at) => now - at < ONE_DAY_MS).length,
  };
}

/** Moment quality: the product of every factor that makes a moment good. */
function timeQuality(atMs: number, input: UtilityInput, sendBudget: number): number {
  const windows =
    input.decision.timeWindows.length > 0 ? input.decision.timeWindows : DEFAULT_TIME_WINDOWS;
  return timeFitnessAt(atMs, windows, input.timeZone) * sendBudget;
}

/**
 * Evaluate the policy for one session at `now`.
 *
 * Order matters and is the contract: hard constraints first (a veto returns
 * `none` before any arithmetic that could send), then the intent's timing
 * condition, then the utility comparison.
 */
export function evaluateUtility(input: UtilityInput): UtilityDecision {
  const { now, clocks, reciprocity, silence, decision } = input;

  // 1. Hard guardrails. A veto here is final and costs nothing.
  const veto = evaluateGuardrails(guardrailInput(input));
  if (veto !== null) return { kind: 'none', reason: `veto:${veto}` };

  // 2. Negative feedback still silences the session outright.
  if (isMutedAt(reciprocity, now)) return { kind: 'none', reason: 'muted' };

  // 3. `resume` is a silence greeting: too many unanswered ones end the episode,
  //    and one still awaiting an answer blocks the next.
  if (resumeMuted(reciprocity, silence)) return { kind: 'none', reason: 'resume_exhausted' };
  if (input.openOutreach === true) return { kind: 'none', reason: 'outreach_pending' };

  // 4. The adaptive silence threshold (D1), plus the deterministic jitter.
  const absenceMs = userAbsenceMs(clocks, now);
  const thresholdMs = silenceThresholdMs(reciprocity, silence);
  if (!silenceElapsed(absenceMs, reciprocity, silence)) {
    return { kind: 'none', reason: 'silence_below_threshold' };
  }
  const jitter = jitterMs(input.jitterSeed, now, input.utility.jitterMinutes);
  const eligibleAt = (clocks.lastUserMessageAt ?? now) + thresholdMs + jitter;
  if (now < eligibleAt) return { kind: 'none', reason: 'jitter' };

  // 5. The arithmetic. `resume` has no competing candidate, so value is 1.
  const sentThisHour = input.sentThisHour;
  const sendBudget = Math.max(0.1, 1 - sentThisHour / Math.max(1, decision.maxPerHour));
  const timeFitness = timeQuality(now, input, 1);
  const utility = timeFitness * sendBudget;
  const threshold = decision.sendThreshold;

  // 6. Lookahead: wait when a materially better moment is within reach.
  const horizonMs = Math.max(0, input.utility.lookaheadMinutes) * MINUTE_MS;
  let lookaheadBest = utility;
  let lookaheadAt: number | undefined;
  for (let offset = 15 * MINUTE_MS; offset <= horizonMs; offset += 15 * MINUTE_MS) {
    const candidate = timeQuality(now + offset, input, sendBudget);
    if (candidate > lookaheadBest) {
      lookaheadBest = candidate;
      lookaheadAt = now + offset;
    }
  }

  const breakdown: UtilityBreakdown = {
    intent: 'resume',
    value: 1,
    timeFitness,
    sendBudget,
    utility,
    threshold,
    lookaheadBest,
    lookaheadAt,
    silenceMinutes: Number.isFinite(absenceMs) ? absenceMs / MINUTE_MS : Number.POSITIVE_INFINITY,
    silenceThresholdMinutes: thresholdMs / MINUTE_MS,
  };

  if (utility < threshold) {
    return { kind: 'wait', reason: 'below_threshold', breakdown };
  }
  if (lookaheadBest - utility > input.utility.margin) {
    // A better window opens within the horizon: arrive at it rather than early.
    return { kind: 'wait', reason: 'better_moment_ahead', breakdown };
  }
  return { kind: 'send', intent: 'resume', reason: 'best_moment', utility, breakdown };
}
