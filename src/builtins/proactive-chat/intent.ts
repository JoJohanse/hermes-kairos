/**
 * Intent rules and priors (design doc §6.3.1, §6.3.5).
 *
 * An intent is what an outreach is *for*: continuing an unfinished thread,
 * honouring something the user asked for, reacting to emotion, and so on. Each
 * carries its own utility threshold, hard quota and lifetime, so "should we
 * speak?" is no longer one number for every kind of message.
 *
 * The prior is per session per intent: how often this user has answered *this
 * kind* of outreach. It multiplies into the candidate's value, so an intent the
 * user keeps ignoring sinks without silencing the others.
 *
 * Pure: no clock, no I/O. Everything arrives as a parameter.
 */

import type {
  OutreachCandidate,
  OutreachIntent,
  ProactiveIntentConfig,
  ProactiveIntentRuleConfig,
} from './types.js';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Every intent, in the fixed order used by selection tie-breaks and reports. */
export const OUTREACH_INTENTS: readonly OutreachIntent[] = [
  'followup',
  'fulfillment',
  'event',
  'care',
  'share',
  'resume',
];

/**
 * Default rules, straight from the design doc's table — with one correction.
 *
 * The doc's table gives `care` and `share` a θ of 0.7 against cold-start priors
 * of 0.5 and 0.4. Since `value = priority × prior × freshness` and priority ≤ 1,
 * that makes `value < θ` for every possible candidate: both intents were
 * unreachable at cold start, and because the prior only moves on a *send* of that
 * intent, they could never recover. θ is therefore capped at the prior for those
 * two: an intent must be able to fire once from a cold start, or its prior can
 * never learn.
 *
 * `resume` keeps phase 1's behaviour: its threshold is `decision.sendThreshold`
 * (resolved in `config.ts`, which overwrites this value) and it has no per-day
 * cap of its own — `maxUnanswered` and the hard `maxPerDay` already bound it.
 */
export const DEFAULT_INTENTS: ProactiveIntentConfig = {
  followup: {
    threshold: 0.5,
    dailyCap: 3,
    weeklyCap: 0,
    expireHours: 48,
    notBeforeMinutes: 120,
    muteable: true,
    prior: 0.8,
  },
  fulfillment: {
    threshold: 0.4,
    dailyCap: 0,
    weeklyCap: 0,
    expireHours: 48,
    notBeforeMinutes: 0,
    muteable: false,
    prior: 0.9,
  },
  event: {
    threshold: 0.5,
    dailyCap: 2,
    weeklyCap: 0,
    expireHours: 24,
    notBeforeMinutes: 0,
    muteable: true,
    prior: 0.6,
  },
  care: {
    threshold: 0.38,
    dailyCap: 1,
    weeklyCap: 0,
    expireHours: 24,
    notBeforeMinutes: 0,
    muteable: true,
    prior: 0.5,
  },
  share: {
    threshold: 0.35,
    dailyCap: 0,
    weeklyCap: 2,
    expireHours: 72,
    notBeforeMinutes: 0,
    muteable: true,
    prior: 0.4,
  },
  resume: {
    threshold: 0.6,
    dailyCap: 0,
    weeklyCap: 0,
    expireHours: 0,
    notBeforeMinutes: 0,
    muteable: true,
    prior: 0.5,
  },
};

/** Whether a value names one of the known intents. */
export function isOutreachIntent(value: unknown): value is OutreachIntent {
  return typeof value === 'string' && (OUTREACH_INTENTS as readonly string[]).includes(value);
}

/** The intent an outcome is attributed to, defaulting to the phase-1 fallback. */
export function intentOrDefault(value: unknown): OutreachIntent {
  return isOutreachIntent(value) ? value : 'resume';
}

/**
 * How much a candidate's own age erodes its value.
 *
 * A follow-up about yesterday's plan is worth more than the same follow-up two
 * days later. Linear from 1 at `notBefore` to {@link MIN_FRESHNESS} at expiry,
 * so a stale candidate still loses to a fresh one rather than dropping to zero
 * and letting luck decide.
 */
export const MIN_FRESHNESS = 0.2;

/** Freshness of a candidate at `now`, in `[MIN_FRESHNESS, 1]`. */
export function freshness(candidate: OutreachCandidate, now: number): number {
  const span = candidate.expireAt - candidate.notBefore;
  if (!Number.isFinite(span) || span <= 0) return 1;
  const progress = Math.min(1, Math.max(0, (now - candidate.notBefore) / span));
  return 1 - (1 - MIN_FRESHNESS) * progress;
}

/**
 * Ranking value of a candidate (design doc §6.3.2): priority, the intent's
 * learned prior, and its freshness, multiplied.
 */
export function candidateValue(
  candidate: OutreachCandidate,
  prior: number,
  now: number,
): number {
  const priority = Math.min(1, Math.max(0, candidate.priority));
  const learned = Math.min(1, Math.max(0, prior));
  return priority * learned * freshness(candidate, now);
}

/**
 * A candidate is selectable when it is due, unexpired and not parked.
 *
 * `deferred` candidates whose `deferUntil` has passed are eligible again: the
 * gate's `defer` is a "not yet", not a rejection.
 */
export function isCandidateSelectable(candidate: OutreachCandidate, now: number): boolean {
  if (candidate.state === 'sent' || candidate.state === 'resolved' || candidate.state === 'dropped') {
    return false;
  }
  if (now < candidate.notBefore) return false;
  if (now >= candidate.expireAt) return false;
  if (candidate.state === 'deferred') {
    return candidate.deferUntil !== undefined && now >= candidate.deferUntil;
  }
  return candidate.state === 'proposed' || candidate.state === 'eligible';
}

/** Why a candidate cannot be selected, for observability. */
export type CandidateSkipReason = 'not_due' | 'expired' | 'parked' | 'finished';

/** The reason `candidate` is not selectable at `now`, or `undefined` when it is. */
export function candidateSkipReason(
  candidate: OutreachCandidate,
  now: number,
): CandidateSkipReason | undefined {
  if (candidate.state === 'sent' || candidate.state === 'resolved' || candidate.state === 'dropped') {
    return 'finished';
  }
  if (candidate.state === 'deferred') return 'parked';
  if (now < candidate.notBefore) return 'not_due';
  if (now >= candidate.expireAt) return 'expired';
  return undefined;
}

/**
 * Pick the best candidate deterministically: highest `value`, ties broken by the
 * earlier deadline (the more perishable one goes first), then by id so the
 * order never depends on insertion luck.
 *
 * `thresholds` lets the caller drop candidates whose *ceiling* is below their own
 * utility bar. A candidate that can never clear its θ must not hold the session:
 * otherwise a high-priority but unreachable proposal blocks a reachable one
 * behind it for as long as it lives. The ceiling is `value × 1` (fitness and
 * budget are at most 1), so the test is exact, not a heuristic.
 *
 * `blocked` names intents the caller has already ruled out this tick (muted, or
 * out of quota). Selection returns one candidate and the policy ends the tick on
 * a refusal, so a blocked candidate that won would hold the session just as an
 * unreachable one would.
 */
export function selectCandidate(
  candidates: readonly OutreachCandidate[],
  priors: Readonly<Record<string, number>>,
  now: number,
  thresholds: Readonly<Record<string, number>> = {},
  blocked: ReadonlySet<string> = new Set<string>(),
): OutreachCandidate | undefined {
  let best: OutreachCandidate | undefined;
  let bestValue = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    if (!isCandidateSelectable(candidate, now)) continue;
    if (blocked.has(candidate.intent)) continue;
    const value = candidateValue(candidate, priors[candidate.intent] ?? 1, now);
    const threshold = thresholds[candidate.intent];
    if (threshold !== undefined && value < threshold) continue;
    if (
      best === undefined ||
      value > bestValue ||
      (value === bestValue &&
        (candidate.expireAt < best.expireAt ||
          (candidate.expireAt === best.expireAt && candidate.id < best.id)))
    ) {
      best = candidate;
      bestValue = value;
    }
  }
  return best;
}

/**
 * Fold a gate `silent` into a candidate (design doc §6.3.2).
 *
 * The re-ask interval quadruples per refusal, and the third refusal drops it:
 * a candidate the gate has declined three times is not going to become welcome.
 *
 * @returns the updated candidate, or `undefined` when it must be dropped.
 */
export function applySilent(
  candidate: OutreachCandidate,
  now: number,
  baseIntervalMs: number,
): OutreachCandidate | undefined {
  const silentCount = (candidate.silentCount ?? 0) + 1;
  if (silentCount >= SILENT_DROP_AFTER) return undefined;
  const wait = Math.max(0, baseIntervalMs) * 4 ** (silentCount - 1);
  return {
    ...candidate,
    state: 'deferred',
    silentCount,
    deferUntil: now + wait,
  };
}

/** Refusals after which a candidate is dropped. */
export const SILENT_DROP_AFTER = 3;

/** Fold a gate `defer` into a candidate: parked until the gate's minimum interval elapses. */
export function applyDefer(
  candidate: OutreachCandidate,
  now: number,
  baseIntervalMs: number,
): OutreachCandidate {
  return {
    ...candidate,
    state: 'deferred',
    deferUntil: now + Math.max(0, baseIntervalMs),
  };
}

/** Whether an intent is silenced by a consecutive-unanswered streak. */
export function intentMuted(
  intent: OutreachIntent,
  rules: ProactiveIntentConfig,
  unansweredStreak: number,
  maxUnanswered: number,
): boolean {
  if (intent === 'resume') return unansweredStreak >= Math.max(1, maxUnanswered);
  const rule = rules[intent];
  return rule.muteable && unansweredStreak >= Math.max(1, maxUnanswered);
}

/**
 * Whether the intent has room in its own quota.
 *
 * Counts are trailing-window send counts for this intent; the global
 * `maxPerHour` / `maxPerDay` guardrails are checked separately and can only
 * tighten these further.
 */
export function intentQuotaAllows(
  rule: ProactiveIntentRuleConfig,
  sentToday: number,
  sentThisWeek: number,
): boolean {
  if (rule.dailyCap > 0 && sentToday >= rule.dailyCap) return false;
  if (rule.weeklyCap > 0 && sentThisWeek >= rule.weeklyCap) return false;
  return true;
}

/** Build candidate `notBefore` / `expireAt` from a digest offset pair. */
export function candidateWindow(
  createdAt: number,
  rule: ProactiveIntentRuleConfig,
  notBeforeMinutes: number,
  expireMinutes: number,
): { notBefore: number; expireAt: number } {
  const notBeforeOffset = Math.max(0, notBeforeMinutes) * MINUTE_MS;
  const expireOffset = Math.max(1, expireMinutes) * MINUTE_MS;
  const notBefore = createdAt + notBeforeOffset;
  return { notBefore, expireAt: Math.max(notBefore + MINUTE_MS, createdAt + expireOffset) };
}

/** Default candidate lifetime in minutes for an intent (used when the digest omits it). */
export function defaultExpireMinutes(rule: ProactiveIntentRuleConfig): number {
  return Math.max(1, Math.round(rule.expireHours * (HOUR_MS / MINUTE_MS)));
}

/**
 * Per-session, per-intent response-rate priors.
 *
 * The prior starts at the design doc's cold-start value and is updated by the
 * same delay-weighted target the reciprocity EWMA uses — one outcome teaches one
 * intent, not the whole session.
 */
export class IntentPriorStore {
  readonly #priors = new Map<string, Map<OutreachIntent, number>>();

  /** The known prior for `(session, intent)`, or `fallback` when never updated. */
  get(sessionId: string, intent: OutreachIntent, fallback: number): number {
    return this.#priors.get(sessionId)?.get(intent) ?? fallback;
  }

  /** Every learned prior for a session, keyed by intent. */
  all(sessionId: string): Record<string, number> {
    const map = this.#priors.get(sessionId);
    const out: Record<string, number> = {};
    if (map !== undefined) for (const [intent, value] of map) out[intent] = value;
    return out;
  }

  /** Fold one outcome target into the intent's prior. */
  update(
    sessionId: string,
    intent: OutreachIntent,
    target: number,
    fallbackPrior: number,
    alpha: number,
  ): void {
    let map = this.#priors.get(sessionId);
    if (map === undefined) {
      map = new Map();
      this.#priors.set(sessionId, map);
    }
    const current = map.get(intent) ?? fallbackPrior;
    const step = Math.min(1, Math.max(0, alpha));
    const value = Math.min(1, Math.max(0, current * (1 - step) + target * step));
    map.set(intent, value);
  }

  /** Whether the session has learned anything (used by snapshot pruning). */
  has(sessionId: string): boolean {
    return this.#priors.has(sessionId);
  }

  sessions(): string[] {
    return [...this.#priors.keys()];
  }

  /** Restore from a snapshot entry (unknown intents and out-of-range values are dropped). */
  restore(sessionId: string, raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const map = new Map<OutreachIntent, number>();
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!isOutreachIntent(key) || typeof value !== 'number' || !Number.isFinite(value)) continue;
      map.set(key, Math.min(1, Math.max(0, value)));
    }
    if (map.size > 0) this.#priors.set(sessionId, map);
  }

  /** The snapshot shape: `undefined` when nothing was learned. */
  serialize(sessionId: string): Record<string, number> | undefined {
    const map = this.#priors.get(sessionId);
    if (map === undefined || map.size === 0) return undefined;
    return Object.fromEntries(map);
  }

  clear(): void {
    this.#priors.clear();
  }
}
