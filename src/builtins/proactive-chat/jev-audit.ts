/**
 * Append-only JSONL audit log for the KairosGate (Jev or LLM).
 *
 * Deliberately separate from the plugin's `proactive-chat.json` snapshot: the
 * audit is a write-mostly observability stream, never re-read by the plugin, so
 * it is excluded from the snapshot and from restore. I/O follows the
 * best-effort edge contract used by `JsonStore`: failures are logged and
 * swallowed, never propagated into the heartbeat. The file rotation/append
 * discipline is shared with the outcomes stream via {@link JsonlLog}.
 */

import type { JudgmentUsage } from '../../jev/types.js';
import { JsonlLog, nodeJsonlFs, type JsonlFs } from './jsonl-log.js';

/** File name (under `dataDir`) holding the audit stream. */
export const JEV_AUDIT_FILE_NAME = 'jev-audit.jsonl';

/**
 * Default rotation threshold in bytes (4 MiB). Rotation keeps the last
 * {@link DEFAULT_JEV_AUDIT_KEEP_LINES} lines, so the cap has to leave room for
 * them: a real line measures 400–700 bytes, and the cap allows 2 KiB each.
 */
export const DEFAULT_JEV_AUDIT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Default number of trailing lines retained after rotation. Judgments are sparse
 * (the gate memo asks a few times an hour at most), so 2000 lines span weeks.
 */
export const DEFAULT_JEV_AUDIT_KEEP_LINES = 2000;

/** Subset of a {@link DecisionBreakdown} recorded for observability. */
export interface JevAuditBreakdown {
  intensity: number;
  timeFitness: number;
  silenceFactor: number;
  frequencyLimit: number;
}

/** Which gate engine produced an audit line. */
export type GateProvider = 'jev' | 'llm';

/** Token accounting per pipeline purpose within one heartbeat tick. */
export interface JevAuditTickUsage {
  /** Optional emotion-assessment call. */
  assessment?: JudgmentUsage;
  /** The gate call (jev `judge()` or the llm-mode completion). */
  gate?: JudgmentUsage;
  /** The thought-engine generation call (self delivery only). */
  generation?: JudgmentUsage;
}

/** One JSONL audit record for a completed gate judgment. */
export interface JevAuditEntry {
  /** Wall-clock time of the judgment (ms since epoch). */
  ts: number;
  sessionId: string;
  /** The exact plain-facts state sent to the gate. */
  state: Record<string, unknown>;
  /** Question ids only (full questions are static prompt data). */
  questions: string[];
  /** Answers keyed by question id. LLM-gate lines synthesize a `gate` choice. */
  answers: Record<string, unknown>;
  /** Outcome the gate mapping produced. */
  mappedOutcome: string;
  /** Outcome the legacy score banding produced before the override. */
  legacyOutcome: string;
  score: number;
  /** A trimmed decision breakdown (the four multiplies). */
  breakdown: JevAuditBreakdown;
  /** Which engine produced this line (`jev` for Jev, `llm` for the LLM gate). */
  provider?: GateProvider;
  /** Measured latency of the gate call, in milliseconds. */
  latencyMs?: number;
  /** Token usage reported by the provider, when available. */
  usage?: JudgmentUsage;
  /**
   * Every provider call made during this tick, keyed by purpose (the calibration
   * report's cost table reads this; `usage` above is kept for back-compat).
   */
  tickUsage?: JevAuditTickUsage;
  /**
   * True on a line that recorded no judgment: the tick reused an earlier verdict
   * (see `gate-memo.ts`) and then spent tokens, which the cost table must still
   * see. Such lines are not judgments and have no latency.
   */
  memoHit?: true;
  /**
   * Which sending policy asked (design doc §6.6). Absent on phase-1 lines, which
   * were all `score`-policy judgments.
   */
  policy?: 'score' | 'utility' | 'utility-shadow';
  /** What the outreach was for, when a candidate (or `resume`) was being sent. */
  intent?: string;
  /** The digest candidate behind the judgment, when there was one. */
  candidateId?: string;
  /** The utility arithmetic behind a `utility` judgment (absent under `score`). */
  utility?: {
    value: number;
    timeFitness: number;
    sendBudget: number;
    utility: number;
    threshold: number;
  };
}

/** Minimal append-only sink the heartbeat writes audit records to. */
export interface JevAuditSink {
  append(entry: JevAuditEntry): void;
}

/** Synchronous filesystem surface used by {@link JevAuditLog}. */
export type JevAuditFs = JsonlFs;

/** Default {@link JevAuditFs} backed by `node:fs`. */
export const nodeJevAuditFs: JevAuditFs = nodeJsonlFs;

/** Options for {@link JevAuditLog}. */
export interface JevAuditOptions {
  /** Directory holding the audit file. Created lazily on first write. */
  dataDir: string;
  /** Injectable filesystem. Defaults to the real `node:fs`. */
  fs?: JevAuditFs;
  /** Rotate when the file exceeds this many bytes. Defaults to 4 MiB. */
  maxBytes?: number;
  /** Lines retained after rotation. Defaults to 2000. */
  keepLines?: number;
  /** Warning sink for tolerated I/O failures. Defaults to `console.warn`. */
  onWarn?: (message: string, error?: unknown) => void;
}

/**
 * Append-only JSONL audit log under `<dataDir>/jev-audit.jsonl`.
 *
 * Wraps {@link JsonlLog}: rotation happens once at construction and again in
 * place whenever a live append crosses the byte threshold, keeping only the last
 * `keepLines` lines. Every I/O operation is wrapped: a failure logs once and
 * continues.
 */
export class JevAuditLog implements JevAuditSink {
  readonly dataDir: string;
  readonly #log: JsonlLog;

  constructor(options: JevAuditOptions) {
    this.dataDir = options.dataDir;
    this.#log = new JsonlLog({
      dataDir: options.dataDir,
      fileName: JEV_AUDIT_FILE_NAME,
      warnPrefix: '[jev-audit]',
      fs: options.fs,
      maxBytes: options.maxBytes ?? DEFAULT_JEV_AUDIT_MAX_BYTES,
      keepLines: options.keepLines ?? DEFAULT_JEV_AUDIT_KEEP_LINES,
      onWarn: options.onWarn,
    });
  }

  /** Absolute-or-relative path backing the audit stream. */
  get path(): string {
    return this.#log.path;
  }

  /** Append one JSON line, rotating in place once the threshold is crossed. */
  append(entry: JevAuditEntry): void {
    this.#log.append(entry);
  }

  /** Read every parseable audit line (best-effort; `[]` when absent). */
  read(): JevAuditEntry[] {
    return this.#log.read() as JevAuditEntry[];
  }
}
