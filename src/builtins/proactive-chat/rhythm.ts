/**
 * The user's rhythm: a 168-cell (weekday × hour) histogram of when they write,
 * used as a moment-quality multiplier (design doc §6.2.4).
 *
 * The static time windows say "evenings are usually good". The histogram says
 * "this user writes at 07:20 on weekdays", which is the part no configuration
 * can know. It is learned from user-message timestamps only — never from text —
 * and only ever *scales* a window: it can make a good moment better, never open
 * one the static windows keep shut.
 *
 * Two properties are load-bearing:
 *
 * - **Cold start is neutral.** With no (or too little) history the multiplier is
 *   exactly 1, so phase 1's behaviour is preserved byte-for-byte until the user
 *   has actually been observed. The learning weight is a count of samples, so the
 *   neutral value is the honest one.
 * - **It is relative, not absolute.** The output is a multiplier around 1 (peak
 *   cells above, empty cells below), never a probability. Multiplying it into
 *   `timeFitness` keeps the static windows in charge of *whether* a moment is
 *   open; the histogram only decides *which* of the open moments is best.
 *
 * Pure: every call takes the time and the counts. Nothing here reads a clock.
 */

import { minutesOfDay } from './decision.js';

/** Cells in the histogram: 7 weekdays × 24 hours. */
export const RHYTHM_CELLS = 7 * 24;

/** Samples at which the learned histogram weighs as much as the static window. */
export const RHYTHM_PRIOR_WEIGHT = 20;

/**
 * Samples before the histogram is trusted at all.
 *
 * A single message must not re-time anything. With one observation the recorded
 * cell reads `learned = 1` (the baseline floors at one message) while every other
 * cell drops to `1 − 1/20 = 0.95` — exactly the default lookahead `margin`, so a
 * greeting at a perfect window would flip to `wait` and slip up to three hours
 * because the user wrote once at another hour. Below this threshold the
 * multiplier stays exactly 1.
 */
export const RHYTHM_MIN_SAMPLES = 5;

/** How far the multiplier may move a moment, either way. */
export const RHYTHM_MIN = 0.5;
export const RHYTHM_MAX = 2;

/** The (weekday × hour) histogram plus the sample count it was built from. */
export interface RhythmState {
  /** 168 decayed counts, indexed `weekday * 24 + hour`, UTC or user zone per config. */
  counts: number[];
  /** Total decayed weight observed, which drives the cold-start blend. */
  samples: number;
  /** Wall-clock time these counts were last decayed to (ms since epoch). */
  updatedAt: number;
}

/** A fresh, empty histogram. */
export function initialRhythm(now: number): RhythmState {
  return { counts: new Array<number>(RHYTHM_CELLS).fill(0), samples: 0, updatedAt: now };
}

/** Whether a value is a well-formed histogram (restore path). */
export function isRhythmState(value: unknown): value is RhythmState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const counts = record['counts'];
  const samples = record['samples'];
  const updatedAt = record['updatedAt'];
  return (
    Array.isArray(counts) &&
    counts.length === RHYTHM_CELLS &&
    counts.every((entry) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0) &&
    typeof samples === 'number' &&
    Number.isFinite(samples) &&
    samples >= 0 &&
    typeof updatedAt === 'number' &&
    Number.isFinite(updatedAt)
  );
}

/**
 * The histogram cell for an instant, in the user's zone when one is configured.
 *
 * Weekday comes from the same zoned clock as the minute, so a user in
 * `Asia/Shanghai` buckets their Monday 07:00 into Monday, not into the server's
 * Sunday evening.
 */
export function cellFor(atMs: number, timeZone?: string): number {
  const minute = minutesOfDay(atMs, timeZone);
  const hour = Math.floor(minute / 60);
  return weekdayFor(atMs, timeZone) * 24 + hour;
}

/** Local weekday (0 = Sunday) for an instant, in `timeZone` when given. */
export function weekdayFor(atMs: number, timeZone?: string): number {
  if (timeZone === undefined || timeZone === '') return new Date(atMs).getDay();
  // Derive the weekday from a zoned y-m-d triple so DST shifts cannot land on the
  // wrong day, which a fixed-offset calculation would get wrong twice a year.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(atMs));
  const pick = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  // `Date.UTC(y, m, d).getUTCDay()` reads that calendar date's weekday.
  return new Date(Date.UTC(pick('year'), pick('month') - 1, pick('day'))).getUTCDay();
}

/** The exponential decay factor for `elapsedMs` at a `halfLifeDays` half-life. */
export function decayFactor(elapsedMs: number, halfLifeDays: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 0;
  const halvings = elapsedMs / (halfLifeDays * 24 * 3_600_000);
  return 0.5 ** halvings;
}

/**
 * Decay the histogram to `now` without recording anything.
 *
 * Called before every read and write so the counts always mean "weight as of
 * now"; this is the same discipline `EmotionStore` uses for its state.
 */
export function decayRhythm(state: RhythmState, now: number, halfLifeDays: number): RhythmState {
  const factor = decayFactor(now - state.updatedAt, halfLifeDays);
  if (factor === 1) return state;
  return {
    counts: state.counts.map((count) => count * factor),
    samples: state.samples * factor,
    updatedAt: now,
  };
}

/** Record one user message at `at` (already decayed to `at`). */
export function recordMessage(
  state: RhythmState,
  at: number,
  halfLifeDays: number,
  timeZone?: string,
): RhythmState {
  const decayed = decayRhythm(state, at, halfLifeDays);
  const cell = cellFor(at, timeZone);
  const counts = [...decayed.counts];
  counts[cell] = (counts[cell] ?? 0) + 1;
  return { counts, samples: decayed.samples + 1, updatedAt: at };
}

/**
 * The multiplier for `atMs`, in `[RHYTHM_MIN, RHYTHM_MAX]`.
 *
 * `1` means "no opinion": either the model is off, there is too little history
 * (`RHYTHM_MIN_SAMPLES`), or nothing has been observed. Above 1 means this cell is
 * busier than the user's own uniform baseline; below 1 means quieter.
 *
 * The weight ramps *linearly* with the sample count, so the multiplier converges
 * on the histogram as evidence accumulates instead of jumping there:
 *
 *   baseline   = max(1, observed / 168)               // floored at one message
 *   learned    = sqrt(cell / baseline)                // sqrt damps one big cell
 *   weight     = min(1, samples / RHYTHM_PRIOR_WEIGHT)
 *   multiplier = clamp(1 + weight × (learned − 1))
 *
 * The doc's formula writes this as a weighted mean against the static window; the
 * static window is *already* a separate factor in moment quality, so blending it
 * in here would count it twice. Blending against "typical for this user" is the
 * same idea without the double count, and it keeps the multiplier meaningful for
 * candidate intents (which do not wait for silence but are ranked by moment).
 */
export function rhythmMultiplier(
  state: RhythmState,
  atMs: number,
  timeZone?: string,
): number {
  if (state.samples < RHYTHM_MIN_SAMPLES) return 1;
  const observed = state.counts.reduce((sum, count) => sum + count, 0);
  if (observed <= 0) return 1;
  // The baseline is `max(1, observed / 168)`: the uniform share of the user's
  // own activity, floored at one message per cell. Without the floor the first
  // few observations would divide by a fraction of a message and read as a
  // spectacular habit; with it, ten messages at 09:00 read as 09:00 being
  // genuinely busier, which is the signal the model exists to find.
  const mean = Math.max(1, observed / RHYTHM_CELLS);
  const cell = state.counts[cellFor(atMs, timeZone)] ?? 0;
  // The raw ratio is bounded by 168 (one cell holding everything), which a single
  // message would already saturate. The square root keeps the *ordering* — busier
  // cells still score higher — while keeping one observation from looking like a
  // settled habit. The sample weight below is what makes it grow with evidence.
  const learned = Math.sqrt(cell / mean);
  // A *linear* ramp over the prior weight: the first message moves the multiplier
  // by one twentieth of its full effect, and the histogram owns it completely once
  // `RHYTHM_PRIOR_WEIGHT` messages have been seen. A saturating `s/(s+w)` curve
  // would let a single message jump a long way, which is the opposite of what a
  // learned-from-one-observation model should do.
  const weight = Math.min(1, state.samples / RHYTHM_PRIOR_WEIGHT);
  const blended = 1 + weight * (learned - 1);
  return Math.min(RHYTHM_MAX, Math.max(RHYTHM_MIN, blended));
}

/**
 * Whether the histogram favours `atMs` enough to count as a "rhythm-favoured"
 * moment: the multiplier is at or above the user's own median cell.
 *
 * Used only by the acceptance measurement (doc §9: "sends landing in the user's
 * top-20% rhythm cells"), never by the send decision.
 */
export function rhythmRank(state: RhythmState, atMs: number, timeZone?: string): number {
  const multiplier = rhythmMultiplier(state, atMs, timeZone);
  const sorted = [...state.counts].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const cell = state.counts[cellFor(atMs, timeZone)] ?? 0;
  if (median <= 0) return cell > 0 ? 1 : 0.5;
  return Math.min(1, cell / (median * 4));
}

/** Per-session rhythm store, in memory like the emotion store. */
export class RhythmStore {
  readonly #states = new Map<string, RhythmState>();

  sessions(): string[] {
    return [...this.#states.keys()];
  }

  /** The decayed state for a session, or a fresh empty one. */
  get(sessionId: string, now: number, halfLifeDays: number): RhythmState {
    const stored = this.#states.get(sessionId);
    if (stored === undefined) return initialRhythm(now);
    const decayed = decayRhythm(stored, now, halfLifeDays);
    this.#states.set(sessionId, decayed);
    return { counts: [...decayed.counts], samples: decayed.samples, updatedAt: decayed.updatedAt };
  }

  /** Record one user message at `at`. */
  record(sessionId: string, at: number, halfLifeDays: number, timeZone?: string): void {
    const current = this.get(sessionId, at, halfLifeDays);
    this.#states.set(sessionId, recordMessage(current, at, halfLifeDays, timeZone));
  }

  /** Whether anything has been learned for the session. */
  has(sessionId: string): boolean {
    const state = this.#states.get(sessionId);
    return state !== undefined && state.samples > 0;
  }

  /** Restore from a snapshot entry, ignoring malformed data. */
  restore(sessionId: string, raw: unknown): void {
    if (isRhythmState(raw)) {
      this.#states.set(sessionId, {
        counts: [...raw.counts],
        samples: raw.samples,
        updatedAt: raw.updatedAt,
      });
    }
  }

  /** The snapshot shape: `undefined` when nothing was learned. */
  serialize(sessionId: string, now: number, halfLifeDays: number): RhythmState | undefined {
    const stored = this.#states.get(sessionId);
    if (stored === undefined || stored.samples <= 0) return undefined;
    const decayed = decayRhythm(stored, now, halfLifeDays);
    return {
      counts: decayed.counts.map((count) => Math.round(count * 1000) / 1000),
      samples: Math.round(decayed.samples * 1000) / 1000,
      updatedAt: now,
    };
  }

  clear(): void {
    this.#states.clear();
  }
}
