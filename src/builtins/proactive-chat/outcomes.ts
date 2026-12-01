/**
 * Append-only outcome feedback stream for the KairosGate.
 *
 * Every successful proactive delivery appends one `delivered` line; a later user
 * message (`engaged`) or the engagement-window sweep (`ignored`) appends a
 * `resolved` line. Lines are never rewritten, and the file is deliberately
 * **not** part of the `proactive-chat.json` snapshot: like `jev-audit.jsonl`, it
 * is a write-almost-entirely stream read only by the offline calibration report.
 *
 * PRIVACY: outcomes contain ids, timestamps and probabilities only — never
 * message text.
 *
 * The `'negative'` resolution is a **reserved** future class for manual /
 * `hermes`-command annotation (an explicit "not welcome" signal). It is part of
 * the {@link OutcomeResolution} union and the file contract, but the tracker
 * never auto-detects it.
 */

import type { DecisionOutcome } from './types.js';
import { JsonlLog, nodeJsonlFs, type JsonlFs } from './jsonl-log.js';

/** File name (under `dataDir`) holding the outcome stream. */
export const OUTCOMES_FILE_NAME = 'jev-outcomes.jsonl';

/** Default rotation threshold in bytes (512 KiB). */
export const DEFAULT_OUTCOMES_MAX_BYTES = 512 * 1024;

/** Default number of trailing lines retained after rotation. */
export const DEFAULT_OUTCOMES_KEEP_LINES = 2000;

/** Gate engine that produced the delivered outreach. */
export type OutcomeGateMode = 'score' | 'jev' | 'llm';

/**
 * How a delivered outreach was resolved.
 *
 * `engaged` / `ignored` are the two auto-detected classes; `negative` is
 * reserved for a future manual/hermes-command annotation and is never emitted
 * by {@link OutcomeTracker}.
 */
export type OutcomeResolution = 'engaged' | 'ignored' | 'negative';

/** A successful proactive delivery. */
export interface DeliveredOutcomeEvent {
  type: 'delivered';
  /** Wall-clock time the outreach was sent (ms since epoch). */
  deliveredAt: number;
  sessionId: string;
  gateMode: OutcomeGateMode;
  /** Winning jev/llm judgment's `initiate` probability, when one applied. */
  pInitiate?: number;
  /**
   * True when the configured gate failed and the delivery was the fail-open
   * legacy banding. `gateMode` then carries the *configured* mode
   * (`jev`/`llm`), not `score`, so calibration can attribute fail-open
   * deliveries to the gate they attempted.
   */
  gateFailed?: boolean;
  /** The deterministic banded outcome before any gate override. */
  legacyOutcome: DecisionOutcome | string;
}

/** Resolution of an earlier `delivered` line. */
export interface ResolvedOutcomeEvent {
  type: 'resolved';
  /** `deliveredAt` of the resolved `delivered` line. */
  refDeliveredAt: number;
  sessionId: string;
  outcome: OutcomeResolution;
  /** Wall-clock time the resolution was recorded (ms since epoch). */
  resolvedAt: number;
  /** `resolvedAt - refDeliveredAt`. */
  latencyMs: number;
}

/** One line of the outcome stream. */
export type OutcomeEvent = DeliveredOutcomeEvent | ResolvedOutcomeEvent;

/** Minimal append-only sink the tracker writes outcome records to. */
export interface OutcomesSink {
  append(event: OutcomeEvent): void;
}

/** Options for {@link OutcomesLog}. */
export interface OutcomesLogOptions {
  /** Directory holding the outcome file. Created lazily on first write. */
  dataDir: string;
  /** Injectable filesystem. Defaults to the real `node:fs`. */
  fs?: JsonlFs;
  /** Rotate when the file exceeds this many bytes. Defaults to 512 KiB. */
  maxBytes?: number;
  /**
   * Lines retained after rotation. Defaults to {@link DEFAULT_OUTCOMES_KEEP_LINES}
   * (2000): much larger than the audit log's 200 so a high-volume rotation in a
   * 24h engagement window cannot evict unresolved deliveries.
   */
  keepLines?: number;
  /** Warning sink for tolerated I/O failures. Defaults to `console.warn`. */
  onWarn?: (message: string, error?: unknown) => void;
}

/**
 * Append-only JSONL outcome log under `<dataDir>/jev-outcomes.jsonl`.
 *
 * Delegates rotation/append to {@link JsonlLog}: oversized files rotate to their
 * last `keepLines` lines and every I/O failure logs once and continues.
 */
export class OutcomesLog implements OutcomesSink {
  readonly dataDir: string;
  readonly #log: JsonlLog;

  constructor(options: OutcomesLogOptions) {
    this.dataDir = options.dataDir;
    this.#log = new JsonlLog({
      dataDir: options.dataDir,
      fileName: OUTCOMES_FILE_NAME,
      warnPrefix: '[outcomes]',
      fs: options.fs,
      maxBytes: options.maxBytes ?? DEFAULT_OUTCOMES_MAX_BYTES,
      keepLines: options.keepLines ?? DEFAULT_OUTCOMES_KEEP_LINES,
      onWarn: options.onWarn,
    });
  }

  /** Absolute-or-relative path backing the outcome stream. */
  get path(): string {
    return this.#log.path;
  }

  /** Append one JSON line, rotating in place once the threshold is crossed. */
  append(event: OutcomeEvent): void {
    this.#log.append(event);
  }

  /** Read every parseable outcome line (best-effort; `[]` when absent). */
  read(): OutcomeEvent[] {
    return this.#log.read() as OutcomeEvent[];
  }
}

function isDelivered(event: OutcomeEvent): event is DeliveredOutcomeEvent {
  return event.type === 'delivered';
}

function isResolved(event: OutcomeEvent): event is ResolvedOutcomeEvent {
  return event.type === 'resolved';
}

/**
 * Reconstruct the still-unresolved deliveries from a replayed stream.
 *
 * A delivery is resolved when a `resolved` line references its
 * `(sessionId, deliveredAt)`. Used at plugin init so an engagement sweep that
 * spans a restart still closes the right lines; a `delivered` line whose
 * resolution never arrived stays pending forever (reported as
 * `unresolvedPending` by the calibration report).
 */
export function pendingDeliveries(events: readonly OutcomeEvent[]): DeliveredOutcomeEvent[] {
  const resolved = new Set<string>();
  for (const event of events) {
    if (isResolved(event)) resolved.add(`${event.sessionId}:${event.refDeliveredAt}`);
  }
  return events
    .filter(isDelivered)
    .filter((event) => !resolved.has(`${event.sessionId}:${event.deliveredAt}`));
}

/** Payload emitted for each resolved outcome (`outcome:resolved`). */
export interface OutcomeResolvedPayload {
  sessionId: string;
  outcome: OutcomeResolution;
  latencyMs: number;
}

/** Options for {@link OutcomeTracker}. */
export interface OutcomeTrackerOptions {
  /** Append-only sink for the two event types. */
  sink: OutcomesSink;
  /** A delivery is `ignored` once it is strictly older than this window. */
  engagementWindowMs: number;
  /** Injectable clock (ms since epoch). */
  now: () => number;
  /** Emit one `outcome:resolved` observation per resolution. */
  emit: (payload: OutcomeResolvedPayload) => void;
  /** Maximum `ignored` resolutions per {@link OutcomeTracker.sweep} call. Defaults to 10. */
  maxResolutionsPerSweep?: number;
  /** Deliveries replayed from disk, so a sweep can span a restart. */
  initialDelivered?: readonly DeliveredOutcomeEvent[];
}

/**
 * Tracks unresolved deliveries and appends `resolved` lines.
 *
 * Resolution rules (deterministic):
 * - **engaged**: a user-role message for the session resolves its *earliest*
 *   unresolved delivery (FIFO).
 * - **ignored**: a lazy sweep resolves deliveries older than the engagement
 *   window, bounded to {@link OutcomeTrackerOptions.maxResolutionsPerSweep} per
 *   call.
 * - **negative**: reserved; never auto-detected.
 */
export class OutcomeTracker {
  readonly #sink: OutcomesSink;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #emit: (payload: OutcomeResolvedPayload) => void;
  readonly #maxPerSweep: number;
  /** Unresolved deliveries in insertion (FIFO) order. */
  #pending: DeliveredOutcomeEvent[];

  constructor(options: OutcomeTrackerOptions) {
    this.#sink = options.sink;
    this.#windowMs = options.engagementWindowMs;
    this.#now = options.now;
    this.#emit = options.emit;
    this.#maxPerSweep = options.maxResolutionsPerSweep ?? 10;
    this.#pending = options.initialDelivered ? [...options.initialDelivered] : [];
  }

  /** Number of deliveries still awaiting an engaged/ignored resolution. */
  get pendingCount(): number {
    return this.#pending.length;
  }

  /**
   * Whether the session has a delivery still awaiting an answer.
   *
   * The `utility` policy's `resume` intent reads this: a silence episode gets one
   * greeting at a time, because until the previous one is resolved there is no
   * evidence yet about whether it was wanted.
   */
  hasPending(sessionId: string): boolean {
    return this.#pending.some((event) => event.sessionId === sessionId);
  }

  /** Record a successful delivery: append `delivered` and track it as pending. */
  recordDelivered(event: DeliveredOutcomeEvent): void {
    this.#pending.push(event);
    this.#sinkAppend(event);
  }

  /**
   * Resolve the session's earliest unresolved delivery as `engaged` (FIFO).
   * No-op when the session has nothing pending.
   */
  resolveOnUserMessage(sessionId: string): void {
    const index = this.#pending.findIndex((event) => event.sessionId === sessionId);
    if (index < 0) return;
    const [delivered] = this.#pending.splice(index, 1);
    if (delivered) this.#resolve(delivered, 'engaged', this.#now());
  }

  /**
   * Lazily resolve deliveries older than the engagement window as `ignored`,
   * at most {@link OutcomeTrackerOptions.maxResolutionsPerSweep} per call.
   * Returns how many lines were closed (observability/tests).
   */
  sweep(atMs: number): number {
    let resolved = 0;
    let index = 0;
    while (index < this.#pending.length && resolved < this.#maxPerSweep) {
      const delivered = this.#pending[index];
      if (delivered && atMs - delivered.deliveredAt > this.#windowMs) {
        this.#pending.splice(index, 1);
        this.#resolve(delivered, 'ignored', atMs);
        resolved += 1;
      } else {
        index += 1;
      }
    }
    return resolved;
  }

  #resolve(
    delivered: DeliveredOutcomeEvent,
    outcome: OutcomeResolution,
    resolvedAt: number,
  ): void {
    const event: ResolvedOutcomeEvent = {
      type: 'resolved',
      refDeliveredAt: delivered.deliveredAt,
      sessionId: delivered.sessionId,
      outcome,
      resolvedAt,
      latencyMs: Math.max(0, resolvedAt - delivered.deliveredAt),
    };
    this.#sinkAppend(event);
    this.#emit({ sessionId: event.sessionId, outcome: event.outcome, latencyMs: event.latencyMs });
  }

  #sinkAppend(event: OutcomeEvent): void {
    try {
      this.#sink.append(event);
    } catch (error) {
      // A sink should already swallow its own I/O failures; guard anyway so a
      // custom sink can never break the heartbeat.
      console.warn('[outcomes] failed to append an outcome event; continuing', error);
    }
  }
}

export { nodeJsonlFs as nodeOutcomesFs };
