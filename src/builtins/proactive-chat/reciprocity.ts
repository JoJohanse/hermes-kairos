/**
 * Reciprocity: what the user's answers to our outreach have taught us, and the
 * adaptive silence threshold they drive (design doc §6.2.2, §6.4.2).
 *
 * One place owns the state and every transition is a pure function of it, so a
 * test can drive a hundred weeks of responses without a clock. The single source
 * of truth is the outcome stream: the plugin calls {@link applyOutcome} exactly
 * where it resolves a delivery, so every threshold change has a line in
 * `jev-outcomes.jsonl` behind it.
 *
 * The four numbers mean:
 *
 * - `engageEwma` — how often the user answers, weighted by how fast they did
 *   (a reply in a minute counts as ~1, twelve hours later as ~0.5, never as 0).
 * - `unansweredStreak` — consecutive deliveries the user let pass; doubles the
 *   threshold each time. Any user message clears it.
 * - `resolvedCount` — how many outcomes have shaped the average, so cold start
 *   (no data) is distinguishable from a genuinely unresponsive user.
 * - `mutedUntil` — a hard silence deadline set by negative feedback.
 */

import type { OutcomeResolution } from './outcomes.js';

/** Where the average starts before any outcome exists. */
export const RECIPROCITY_PRIOR = 0.5;

/** How far the adaptive factor may move the base threshold. */
export const RECIPROCITY_FACTOR_MIN = 0.25;
export const RECIPROCITY_FACTOR_MAX = 2;

export interface ReciprocityState {
  engageEwma: number;
  unansweredStreak: number;
  resolvedCount: number;
  mutedUntil: number | null;
}

/** A fresh state: the cold-start row of the design doc's table. */
export const INITIAL_RECIPROCITY: ReciprocityState = {
  engageEwma: RECIPROCITY_PRIOR,
  unansweredStreak: 0,
  resolvedCount: 0,
  mutedUntil: null,
};

/** Knobs for {@link applyOutcome}. */
export interface ReciprocityConfig {
  /** EWMA step. */
  ewmaAlpha: number;
  /** How long a delivery stays open, used to turn latency into a target. */
  engagementWindowMs: number;
  /** Deadline set by a `negative` label, in ms (0 disables). */
  negativeCooldownMs: number;
}

/** Whether a value is a well-formed state (used on restore). */
export function isReciprocityState(value: unknown): value is ReciprocityState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const ewma = record['engageEwma'];
  const streak = record['unansweredStreak'];
  const resolved = record['resolvedCount'];
  const muted = record['mutedUntil'];
  return (
    typeof ewma === 'number' &&
    Number.isFinite(ewma) &&
    ewma >= 0 &&
    ewma <= 1 &&
    typeof streak === 'number' &&
    Number.isInteger(streak) &&
    streak >= 0 &&
    typeof resolved === 'number' &&
    Number.isInteger(resolved) &&
    resolved >= 0 &&
    (muted === null || (typeof muted === 'number' && Number.isFinite(muted)))
  );
}

/** A copy of a state, clamped into the legal ranges (defense in depth). */
export function normalizeReciprocity(state: ReciprocityState): ReciprocityState {
  return {
    engageEwma: Math.min(1, Math.max(0, state.engageEwma)),
    unansweredStreak: Math.max(0, Math.trunc(state.unansweredStreak)),
    resolvedCount: Math.max(0, Math.trunc(state.resolvedCount)),
    mutedUntil: state.mutedUntil === null ? null : Math.trunc(state.mutedUntil),
  };
}

/**
 * The value an outcome teaches us, in `[0, 1]`.
 *
 * `engaged` is weighted by latency — answering in a minute is close to 1,
 * answering at the end of the window close to 0. "They would have answered
 * anyway" needs no counterfactual model: a slow answer simply teaches less.
 * `ignored` teaches 0. `negative` teaches 0 and additionally sets a mute.
 */
export function outcomeTarget(
  outcome: OutcomeResolution,
  latencyMs: number,
  engagementWindowMs: number,
): number {
  if (outcome !== 'engaged') return 0;
  if (!Number.isFinite(engagementWindowMs) || engagementWindowMs <= 0) return 1;
  const fraction = Math.min(1, Math.max(0, latencyMs / engagementWindowMs));
  return Math.max(0, 1 - fraction);
}

/**
 * Fold one resolution into the state.
 *
 * Pure: the caller stores the result. Returns the input unchanged for an
 * outcome the adaptive layer ignores (there are none today, but the union is
 * open) so callers need no branching.
 */
export function applyOutcome(
  state: ReciprocityState,
  event: { outcome: OutcomeResolution; latencyMs: number; resolvedAt: number },
  config: ReciprocityConfig,
): ReciprocityState {
  const target = outcomeTarget(event.outcome, event.latencyMs, config.engagementWindowMs);
  const alpha = Math.min(1, Math.max(0, config.ewmaAlpha));
  const engaged = event.outcome === 'engaged';
  return {
    engageEwma: state.engageEwma * (1 - alpha) + target * alpha,
    unansweredStreak: engaged ? 0 : state.unansweredStreak + 1,
    resolvedCount: state.resolvedCount + 1,
    mutedUntil:
      event.outcome === 'negative' && config.negativeCooldownMs > 0
        ? Math.max(state.mutedUntil ?? 0, event.resolvedAt + config.negativeCooldownMs)
        : state.mutedUntil,
  };
}

/**
 * The user spoke: they are present and the outreach clearly landed, so the
 * streak resets. The averaged response rate is untouched — one reply does not
 * rewrite history, it is the *streak* that says "still there".
 */
export function applyUserPresence(state: ReciprocityState): ReciprocityState {
  if (state.unansweredStreak === 0) return state;
  return { ...state, unansweredStreak: 0 };
}

/**
 * Refine the response average with a *reaction* label from the digest
 * (design doc §6.3.4).
 *
 * The resolution itself already moved `engageEwma` and the streak when the
 * outcome line was written; the label adds what the timing could not express —
 * a fast reply that was plainly annoyed, or a late one that was clearly warm.
 * So this only re-targets the average: it never counts the delivery a second
 * time (`resolvedCount` and the streak are untouched). `negative` additionally
 * starts the mute at the label, since that is when we learned of it.
 */
export function applyReaction(
  state: ReciprocityState,
  reaction: 'positive' | 'neutral' | 'dismissive' | 'negative',
  targetAtResolution: number,
  now: number,
  config: ReciprocityConfig,
): ReciprocityState {
  const alpha = Math.min(1, Math.max(0, config.ewmaAlpha));
  const target =
    reaction === 'positive'
      ? 1
      : reaction === 'neutral'
        ? targetAtResolution
        : reaction === 'dismissive'
          ? 0.2
          : 0;
  return {
    ...state,
    engageEwma: state.engageEwma * (1 - alpha) + target * alpha,
    mutedUntil:
      reaction === 'negative' && config.negativeCooldownMs > 0
        ? Math.max(state.mutedUntil ?? 0, now + config.negativeCooldownMs)
        : state.mutedUntil,
  };
}

/** Configuration of the adaptive threshold (design doc §6.4.2). */
export interface SilenceThresholdConfig {
  /** Threshold at the neutral prior (`engageEwma === 0.5`). */
  baseSilenceHours: number;
  minSilenceHours: number;
  maxSilenceHours: number;
  /** Consecutive unanswered deliveries at which muted intents stop. */
  maxUnanswered: number;
}

/** The driver factor: unresponsive users wait longer, engaged ones less. */
export function reciprocityFactor(engageEwma: number): number {
  const raw = 2 * (1 - Math.min(1, Math.max(0, engageEwma)));
  return Math.min(RECIPROCITY_FACTOR_MAX, Math.max(RECIPROCITY_FACTOR_MIN, raw));
}

/**
 * The silence threshold in ms.
 *
 * `base × factor`, then doubled once per consecutive unanswered delivery, then
 * clamped. A user who never answers therefore gets at most `maxSilenceHours`
 * between greetings, and a user who always answers within minutes converges on
 * `base × 0.25` (8h with the defaults — the floor binds above base × 0.25).
 */
export function silenceThresholdMs(
  state: ReciprocityState,
  config: SilenceThresholdConfig,
): number {
  const baseMs = Math.max(0, config.baseSilenceHours) * 3_600_000;
  const adaptive = baseMs * reciprocityFactor(state.engageEwma);
  const escalated = adaptive * 2 ** Math.min(30, Math.max(0, state.unansweredStreak));
  const minMs = Math.max(0, config.minSilenceHours) * 3_600_000;
  const maxMs = Math.max(minMs, Math.max(0, config.maxSilenceHours) * 3_600_000);
  return Math.min(maxMs, Math.max(minMs, escalated));
}

/**
 * Whether the user's absence has lasted long enough to speak — the `resume`
 * intent's timing condition.
 */
export function silenceElapsed(
  absenceMs: number,
  state: ReciprocityState,
  config: SilenceThresholdConfig,
): boolean {
  return absenceMs >= silenceThresholdMs(state, config);
}

/**
 * Whether `resume` greetings are exhausted for this silence episode: too many
 * consecutive deliveries went unanswered.
 */
export function resumeMuted(state: ReciprocityState, config: SilenceThresholdConfig): boolean {
  return state.unansweredStreak >= Math.max(1, config.maxUnanswered);
}

/** Whether a `negative` label still silences the session at `now`. */
export function isMutedAt(state: ReciprocityState, now: number): boolean {
  return state.mutedUntil !== null && now < state.mutedUntil;
}

/** Per-session store over {@link ReciprocityState}, in memory like the emotion store. */
export class ReciprocityStore {
  readonly #states = new Map<string, ReciprocityState>();

  get size(): number {
    return this.#states.size;
  }

  sessions(): string[] {
    return [...this.#states.keys()];
  }

  /** The stored state, or a fresh one (not stored until a transition writes it). */
  get(sessionId: string): ReciprocityState {
    return { ...(this.#states.get(sessionId) ?? INITIAL_RECIPROCITY) };
  }

  /** Read without creating. */
  peek(sessionId: string): ReciprocityState | undefined {
    const state = this.#states.get(sessionId);
    return state === undefined ? undefined : { ...state };
  }

  set(sessionId: string, state: ReciprocityState): void {
    this.#states.set(sessionId, normalizeReciprocity(state));
  }

  /** Restore from a snapshot entry, keeping the current state when it is absent. */
  restore(sessionId: string, raw: unknown): void {
    if (isReciprocityState(raw)) this.set(sessionId, raw);
  }

  /** A session is worth persisting when any field departs from the fresh state. */
  isPristine(sessionId: string): boolean {
    const state = this.#states.get(sessionId);
    if (state === undefined) return true;
    return (
      state.engageEwma === INITIAL_RECIPROCITY.engageEwma &&
      state.unansweredStreak === 0 &&
      state.resolvedCount === 0 &&
      state.mutedUntil === null
    );
  }

  delete(sessionId: string): void {
    this.#states.delete(sessionId);
  }

  clear(): void {
    this.#states.clear();
  }
}
