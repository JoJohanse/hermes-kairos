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

import type { DecisionOutcome, OutreachIntent } from './types.js';
import { intentOrDefault } from './intent.js';
import { JsonlLog, nodeJsonlFs, type JsonlFs } from './jsonl-log.js';

/** File name (under `dataDir`) holding the outcome stream. */
export const OUTCOMES_FILE_NAME = 'jev-outcomes.jsonl';

/** Default rotation threshold in bytes (512 KiB). */
export const DEFAULT_OUTCOMES_MAX_BYTES = 512 * 1024;

/** Default number of trailing lines retained after rotation. */
export const DEFAULT_OUTCOMES_KEEP_LINES = 2000;

/**
 * Upper bound on resolved-but-unlabelled deliveries remembered in memory.
 *
 * A deployment that never runs digests would otherwise grow this list without
 * limit while each tick resolves deliveries. Oldest entries are forgotten first;
 * forgetting one only means it will never be labelled, which is the same outcome
 * as a digest that was not run.
 */
export const MAX_AWAITING_ANNOTATION = 200;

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
  /**
   * What the outreach was for (design doc §6.3.1). Absent on a phase-1 line and
   * on the `resume` fallback, which is read back as `resume`.
   */
  intent?: string;
  /** The digest candidate behind the delivery, when there was one. */
  candidateId?: string;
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

/** How the user took the last outreach, as the digest read it. */
export type ReactionLabel = 'positive' | 'neutral' | 'dismissive' | 'negative';

/**
 * The digest's verdict on how one outreach landed (design doc §6.3.4).
 *
 * Written after the `resolved` line it refines, and never instead of it: the
 * timing-based resolution stays the deterministic record, and this adds what
 * only the text can say. PRIVACY: the label and the reference timestamp only —
 * no message text ever reaches this line.
 */
export interface AnnotatedOutcomeEvent {
  type: 'annotated';
  /** `deliveredAt` of the `delivered` line being annotated. */
  refDeliveredAt: number;
  sessionId: string;
  reaction: ReactionLabel;
  /** Wall-clock time the label was recorded (ms since epoch). */
  at: number;
}

/** One line of the outcome stream. */
export type OutcomeEvent = DeliveredOutcomeEvent | ResolvedOutcomeEvent | AnnotatedOutcomeEvent;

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

/** A resolved delivery awaiting the digest's reaction label. */
export interface AwaitingAnnotation {
  sessionId: string;
  refDeliveredAt: number;
  latencyMs: number;
  /** The intent the delivery belonged to; `resume` when the line carried none. */
  intent: OutreachIntent;
}

/** Payload emitted when a reaction label lands (`outcome:annotated`). */
export interface OutcomeAnnotatedPayload {
  sessionId: string;
  reaction: ReactionLabel;
  /** `deliveredAt` of the annotated delivery. */
  refDeliveredAt: number;
  /** The resolution's latency, so the caller can re-target the average. */
  latencyMs: number;
  /** The intent the annotated delivery belonged to (resolved by the listener). */
  intent: OutreachIntent;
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
  /**
   * Emit one `outcome:annotated` observation per reaction label. Absent means
   * labels are written to the stream but not observed (tests that only read disk).
   */
  emitAnnotated?: (payload: OutcomeAnnotatedPayload) => void;
  /** Annotations replayed from disk, so a restart cannot re-label the same delivery. */
  initialAnnotated?: readonly AnnotatedOutcomeEvent[];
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
  readonly #emitAnnotated: ((payload: OutcomeAnnotatedPayload) => void) | undefined;
  readonly #maxPerSweep: number;
  /** Unresolved deliveries in insertion (FIFO) order. */
  #pending: DeliveredOutcomeEvent[];
  /** Resolved deliveries the digest has not labelled yet (latest last). */
  #awaitingAnnotation: AwaitingAnnotation[];
  /** `sessionId:deliveredAt` keys already annotated, so a restart cannot re-label. */
  readonly #annotated = new Set<string>();

  constructor(options: OutcomeTrackerOptions) {
    this.#sink = options.sink;
    this.#windowMs = options.engagementWindowMs;
    this.#now = options.now;
    this.#emit = options.emit;
    this.#emitAnnotated = options.emitAnnotated;
    this.#maxPerSweep = options.maxResolutionsPerSweep ?? 10;
    this.#pending = options.initialDelivered ? [...options.initialDelivered] : [];
    this.#awaitingAnnotation = [];
    for (const event of options.initialAnnotated ?? []) {
      this.#annotated.add(`${event.sessionId}:${event.refDeliveredAt}`);
    }
  }

  /** Number of deliveries still awaiting an engaged/ignored resolution. */
  get pendingCount(): number {
    return this.#pending.length;
  }

  /** Number of resolved deliveries still awaiting a reaction label. */
  get awaitingAnnotationCount(): number {
    return this.#awaitingAnnotation.length;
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

  /**
   * Optionally re-arm the pending-label queue from the streams on disk.
   *
   * A restart between a `resolved` line and the digest that would have labelled
   * it would otherwise lose that label for good — including a `negative`, which
   * is the one signal that mutes a session. Deliveries already annotated are
   * skipped, so a replay can never double-label.
   */
  seedAnnotationQueue(
    resolved: readonly ResolvedOutcomeEvent[],
    deliveries: readonly DeliveredOutcomeEvent[],
  ): void {
    const byKey = new Map<string, DeliveredOutcomeEvent>();
    for (const delivery of deliveries) {
      byKey.set(`${delivery.sessionId}:${delivery.deliveredAt}`, delivery);
    }
    for (const line of resolved) {
      const key = `${line.sessionId}:${line.refDeliveredAt}`;
      if (this.#annotated.has(key)) continue;
      if (this.#awaitingAnnotation.some((entry) => `${entry.sessionId}:${entry.refDeliveredAt}` === key)) {
        continue;
      }
      this.#awaitingAnnotation.push({
        sessionId: line.sessionId,
        refDeliveredAt: line.refDeliveredAt,
        latencyMs: line.latencyMs,
        intent: intentOrDefault(byKey.get(key)?.intent),
      });
    }
    while (this.#awaitingAnnotation.length > MAX_AWAITING_ANNOTATION) {
      this.#awaitingAnnotation.shift();
    }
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
    // A resolved delivery that was never labelled is a candidate for the
    // digest's reaction read. `engaged`/`ignored` alone cannot tell a happy
    // reply from an annoyed one; only the text can (design doc §6.3.4).
    const key = `${event.sessionId}:${event.refDeliveredAt}`;
    if (!this.#annotated.has(key)) {
      this.#awaitingAnnotation.push({
        sessionId: event.sessionId,
        refDeliveredAt: event.refDeliveredAt,
        latencyMs: event.latencyMs,
        intent: intentOrDefault(delivered.intent),
      });
      while (this.#awaitingAnnotation.length > MAX_AWAITING_ANNOTATION) {
        this.#awaitingAnnotation.shift();
      }
    }
    this.#emit({ sessionId: event.sessionId, outcome: event.outcome, latencyMs: event.latencyMs });
  }

  /**
   * The most recent resolution of `sessionId` that has no reaction label yet,
   * which is the one a digest may label.
   */
  annotationTarget(sessionId: string): AwaitingAnnotation | undefined {
    for (let index = this.#awaitingAnnotation.length - 1; index >= 0; index -= 1) {
      const entry = this.#awaitingAnnotation[index];
      if (entry !== undefined && entry.sessionId === sessionId) return { ...entry };
    }
    return undefined;
  }

  /**
   * Record the digest's reaction label for one resolved delivery.
   *
   * Appends one `annotated` line (ids, label and timestamp only) and closes the
   * delivery's pending-label slot. Re-labelling the same delivery is a no-op, so
   * a retried digest cannot double-label.
   */
  annotate(sessionId: string, refDeliveredAt: number, reaction: ReactionLabel): void {
    const key = `${sessionId}:${refDeliveredAt}`;
    if (this.#annotated.has(key)) return;
    const index = this.#awaitingAnnotation.findIndex(
      (entry) => entry.sessionId === sessionId && entry.refDeliveredAt === refDeliveredAt,
    );
    const target = index >= 0 ? this.#awaitingAnnotation[index] : undefined;
    const latencyMs = target?.latencyMs ?? 0;
    const intent = target?.intent ?? 'resume';
    this.#annotated.add(key);
    if (index >= 0) this.#awaitingAnnotation.splice(index, 1);

    const event: AnnotatedOutcomeEvent = {
      type: 'annotated',
      refDeliveredAt,
      sessionId,
      reaction,
      at: this.#now(),
    };
    this.#sinkAppend(event);
    this.#emitAnnotated?.({ sessionId, reaction, refDeliveredAt, latencyMs, intent });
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
