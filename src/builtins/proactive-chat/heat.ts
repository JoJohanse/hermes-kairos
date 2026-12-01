/**
 * Cross-session heat: how receptive *this* user is to a message right now,
 * judged from what they are doing in *other* sessions (design doc §6.4.4).
 *
 * Two effects, both with fixed, non-negotiable numbers from the doc:
 *
 * - **Busy guard** — the user wrote ≥ 2 messages in another session within the
 *   last 10 minutes: they are mid-conversation somewhere else, so `heat = 0`.
 *   A zero makes the moment quality zero, which the send condition cannot clear:
 *   this is a hard silence, not a nudge.
 * - **Boundary bonus** — another session's host *turn ended* within the last 20
 *   minutes: they just finished a conversation there, which is a natural place
 *   to be reached. `heat = 1.2`.
 *
 * The bonus only ever applies when the user is not busy; a busy user who also
 * just finished a turn is busy.
 *
 * Pure: the caller passes the other sessions' events and the clock.
 */

const MINUTE_MS = 60_000;

/** How recent another session's user messages must be to count as "busy". */
export const BUSY_WINDOW_MS = 10 * MINUTE_MS;

/**
 * How far ahead of `now` a stamp may be and still be counted.
 *
 * `Date.now()` in the caller and the tick's clock are not the same read, so a
 * message can carry a stamp a few milliseconds in the future. Treating that as
 * "the clock ran backwards, ignore it" silently dropped the most recent messages
 * — exactly the ones the busy guard is about.
 */
const CLOCK_SKEW_TOLERANCE_MS = 5 * MINUTE_MS;

/** How many messages inside that window count as busy. */
export const BUSY_MESSAGE_THRESHOLD = 2;

/** How recent another session's finished turn must be to earn the bonus. */
export const BOUNDARY_WINDOW_MS = 20 * MINUTE_MS;

/** The multiplier for the boundary bonus. */
export const BOUNDARY_BONUS = 1.2;

/** One observation taken from another session. */
export interface OtherSessionActivity {
  /** Timestamps of user messages, newest last. */
  userMessages: readonly number[];
  /** Timestamps of finished host turns, newest last. */
  turnEnds: readonly number[];
}

/** What produced the heat value, for observability. */
export type HeatReason = 'busy' | 'boundary' | 'neutral';

/** The heat value and why. */
export interface HeatReading {
  heat: number;
  reason: HeatReason;
  /** Messages from other sessions inside the busy window (diagnostics). */
  busyMessages: number;
}

/** Knobs for {@link readHeat}; the defaults are the doc's numbers. */
export interface HeatConfig {
  busyWindowMs?: number;
  busyMessageThreshold?: number;
  boundaryWindowMs?: number;
  boundaryBonus?: number;
}

/**
 * Read heat for one session from every *other* session's activity.
 *
 * `selfSessionId` is excluded: the user talking to us in this session is already
 * covered by the `recent_activity` guardrail, and counting it twice would make
 * every follow-up to a live conversation impossible.
 */
export function readHeat(
  selfSessionId: string,
  others: ReadonlyMap<string, OtherSessionActivity>,
  now: number,
  config: HeatConfig = {},
): HeatReading {
  const busyWindow = config.busyWindowMs ?? BUSY_WINDOW_MS;
  const threshold = config.busyMessageThreshold ?? BUSY_MESSAGE_THRESHOLD;
  const boundaryWindow = config.boundaryWindowMs ?? BOUNDARY_WINDOW_MS;
  const bonus = config.boundaryBonus ?? BOUNDARY_BONUS;

  let busyMessages = 0;
  let boundaryAt: number | undefined;
  for (const [sessionId, activity] of others) {
    if (sessionId === selfSessionId) continue;
    for (let index = activity.userMessages.length - 1; index >= 0; index -= 1) {
      const at = activity.userMessages[index];
      if (at === undefined) continue;
      const age = now - at;
      // A stamp a few milliseconds ahead of `now` is ordinary clock skew between
      // the stamper and the tick, not a reason to ignore the message: clamp it.
      if (age < -CLOCK_SKEW_TOLERANCE_MS) continue;
      if (age < 0) { busyMessages += 1; continue; }
      // No `break` on the first out-of-window stamp: this is an exported pure
      // helper, and a caller that hands over an unsorted list would otherwise
      // stop counting early. These arrays are tiny, so the full scan is free.
      if (age > busyWindow) continue;
      busyMessages += 1;
    }
    for (let index = activity.turnEnds.length - 1; index >= 0; index -= 1) {
      const at = activity.turnEnds[index];
      if (at === undefined) continue;
      const age = now - at;
      if (age < -CLOCK_SKEW_TOLERANCE_MS) continue;
      if (age > boundaryWindow) continue;
      if (boundaryAt === undefined || at > boundaryAt) boundaryAt = at;
    }
  }

  if (busyMessages >= threshold) return { heat: 0, reason: 'busy', busyMessages };
  if (boundaryAt !== undefined) return { heat: bonus, reason: 'boundary', busyMessages };
  return { heat: 1, reason: 'neutral', busyMessages };
}

/**
 * Per-session ring of recent user-message and turn-end timestamps.
 *
 * Bounded on purpose: heat only looks back 20 minutes, so keeping a longer tail
 * would be memory spent to answer a question nobody asks. Pruning happens on
 * every record, which keeps it O(window) rather than O(history).
 */
export class ActivityWindow {
  readonly #activity = new Map<string, { userMessages: number[]; turnEnds: number[] }>();
  readonly #retainMs: number;

  constructor(options: { retainMs?: number } = {}) {
    this.#retainMs = Math.max(BUSY_WINDOW_MS, options.retainMs ?? BOUNDARY_WINDOW_MS);
  }

  /** Record one user message. */
  noteUserMessage(sessionId: string, at: number): void {
    const entry = this.#entry(sessionId, at);
    entry.userMessages.push(at);
    this.#prune(entry, at);
  }

  /** Record one finished host turn. */
  noteTurnEnd(sessionId: string, at: number): void {
    const entry = this.#entry(sessionId, at);
    entry.turnEnds.push(at);
    this.#prune(entry, at);
  }

  /** Every other session's activity, keyed by session id. */
  snapshot(now: number): Map<string, OtherSessionActivity> {
    const out = new Map<string, OtherSessionActivity>();
    for (const [sessionId, entry] of this.#activity) {
      this.#prune(entry, now);
      if (entry.userMessages.length === 0 && entry.turnEnds.length === 0) {
        this.#activity.delete(sessionId);
        continue;
      }
      out.set(sessionId, {
        userMessages: [...entry.userMessages],
        turnEnds: [...entry.turnEnds],
      });
    }
    return out;
  }

  sessions(): string[] {
    return [...this.#activity.keys()];
  }

  clear(): void {
    this.#activity.clear();
  }

  #entry(sessionId: string, at: number): { userMessages: number[]; turnEnds: number[] } {
    let entry = this.#activity.get(sessionId);
    if (entry === undefined) {
      entry = { userMessages: [], turnEnds: [] };
      this.#activity.set(sessionId, entry);
    }
    this.#prune(entry, at);
    return entry;
  }

  #prune(entry: { userMessages: number[]; turnEnds: number[] }, now: number): void {
    const cutoff = now - this.#retainMs;
    entry.userMessages = entry.userMessages.filter((at) => at >= cutoff);
    entry.turnEnds = entry.turnEnds.filter((at) => at >= cutoff);
  }
}
