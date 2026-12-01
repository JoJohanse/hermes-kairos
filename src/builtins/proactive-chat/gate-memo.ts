/**
 * Memory for the judgment gate (design doc §6.4.3).
 *
 * Without it the gate is asked on every eligible tick — about 950 calls a day
 * per session at a one-minute heartbeat — although the state it judges changes
 * only a few times an hour. The memo remembers, per session, the state a
 * judgment was made on (a coarse fingerprint) and what it decided, and the
 * verdict is reused while that fingerprint is unchanged.
 *
 * When a session is judged:
 * - never judged, or forgotten (a user message arrived, an outreach went out):
 *   immediately — either event makes an earlier verdict stale;
 * - fingerprint changed: once `minIntervalMs` has passed since the last attempt,
 *   so a score flickering across a bucket edge cannot re-ask every tick;
 * - fingerprint unchanged: once {@link GATE_REJUDGE_FACTOR} intervals have
 *   passed, because the gate also reads what the fingerprint does not carry
 *   (how long the user has been idle, the hour of the day).
 *
 * A failed attempt is remembered too, without a verdict: the tick fails open to
 * the legacy banding either way, so retrying sooner would only repeat the error.
 * `minIntervalMs: 0` asks on every eligible tick.
 *
 * Pure: the clock arrives with every call and nothing is imported.
 */

import type { GateProvider } from './jev-audit.js';
import type { DecisionOutcome } from './types.js';

/** Width of the score bucket in the fingerprint: a fifth of the send threshold. */
export const GATE_SCORE_BUCKET = 0.05;

/** How many minimum intervals an unchanged state waits before it is judged again. */
export const GATE_REJUDGE_FACTOR = 4;

/** Sessions remembered at once; the oldest is dropped first. */
export const GATE_MEMO_MAX_SESSIONS = 1000;

/** The inputs of {@link gateFingerprint}: the decision as the gate sees it, coarsely. */
export interface GateFingerprintInput {
  score: number;
  timeFitness: number;
  silenceFactor: number;
  heldStubCount: number;
  sentThisHour: number;
  /** The gate reads the daily count too; a send aging out of the window is a change. */
  sentToday: number;
  /**
   * The candidate being judged (phase 2). Two different candidates at the same
   * moment are two different questions, so a verdict about one must never be
   * reused for the other. Absent for the `resume` fallback.
   */
  candidateId?: string;
}

/**
 * Coarse identity of the state a gate judgment was made on. The score is
 * bucketed so that its slow drift does not count as a change; the time window,
 * the silence band and the send counters step, so each step is a change.
 */
export function gateFingerprint(input: GateFingerprintInput): string {
  const bucket = Number.isFinite(input.score) ? Math.floor(input.score / GATE_SCORE_BUCKET) : 'na';
  return [
    bucket,
    input.timeFitness,
    input.silenceFactor,
    input.heldStubCount,
    input.sentThisHour,
    input.sentToday,
    input.candidateId ?? '-',
  ].join(':');
}

/** What a completed judgment decided, minus what was specific to that tick. */
export interface GateVerdict {
  outcome: DecisionOutcome;
  pInitiate?: number;
  provider: GateProvider;
  /** The answers as the audit line records them (a reused verdict audits the same shape). */
  answers: Record<string, unknown>;
}

interface MemoEntry {
  /** The fingerprint that was judged; `undefined` when the attempt failed. */
  fingerprint: string | undefined;
  attemptedAt: number;
  verdict: GateVerdict | undefined;
  /**
   * Which gate failed, when the attempt failed. A reused failure must still be
   * attributed to that gate in the outcome stream (`gateFailed`), not silently to
   * `score` — otherwise a gate outage moves deliveries into the score bucket of
   * the calibration table for the length of the interval.
   */
  failedProvider?: GateProvider;
}

/** Options for {@link GateMemo}. */
export interface GateMemoOptions {
  /** Minimum gap between two attempts of one session. `0` disables the memo. */
  minIntervalMs: number;
}

/** Per-session memory of the last gate attempt. */
export class GateMemo {
  readonly #entries = new Map<string, MemoEntry>();
  readonly #minIntervalMs: number;

  constructor(options: GateMemoOptions) {
    this.#minIntervalMs = Math.max(0, options.minIntervalMs);
  }

  /** Whether the gate should be asked on this tick, or its last verdict reused. */
  shouldJudge(sessionId: string, fingerprint: string, now: number): boolean {
    const entry = this.#entries.get(sessionId);
    if (entry === undefined) return true;
    const elapsed = now - entry.attemptedAt;
    if (elapsed < 0) return true; // the clock went backwards: nothing can be concluded
    const wait = fingerprint === entry.fingerprint ? this.#minIntervalMs * GATE_REJUDGE_FACTOR : this.#minIntervalMs;
    return elapsed >= wait;
  }

  /** The verdict a memo hit reuses; `undefined` when the last attempt failed. */
  verdict(sessionId: string): GateVerdict | undefined {
    return this.#entries.get(sessionId)?.verdict;
  }

  /** Which gate the remembered failed attempt was made against, if any. */
  failedGate(sessionId: string): GateProvider | undefined {
    return this.#entries.get(sessionId)?.failedProvider;
  }

  /** Remember a completed judgment. */
  recordJudged(sessionId: string, fingerprint: string, verdict: GateVerdict, now: number): void {
    this.#store(sessionId, { fingerprint, attemptedAt: now, verdict });
  }

  /**
   * Remember a failed attempt: no verdict to reuse, and no retry before the
   * interval. The failing gate is kept so a reused failure is attributed to it.
   */
  recordFailed(sessionId: string, now: number, failedProvider?: GateProvider): void {
    this.#store(sessionId, {
      fingerprint: undefined,
      attemptedAt: now,
      verdict: undefined,
      ...(failedProvider === undefined ? {} : { failedProvider }),
    });
  }

  /**
   * Drop the session's memory. A user message or a successful delivery makes any
   * earlier verdict stale, so the next eligible tick asks afresh.
   */
  forget(sessionId: string): void {
    this.#entries.delete(sessionId);
  }

  #store(sessionId: string, entry: MemoEntry): void {
    this.#entries.delete(sessionId); // re-insert so Map order tracks recency
    this.#entries.set(sessionId, entry);
    while (this.#entries.size > GATE_MEMO_MAX_SESSIONS) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
  }
}
