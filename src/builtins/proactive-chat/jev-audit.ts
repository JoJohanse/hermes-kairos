/**
 * Append-only JSONL audit log for the Jev gate (KairosGate).
 *
 * Deliberately separate from the plugin's `proactive-chat.json` snapshot: the
 * audit is a write-mostly observability stream, never re-read by the plugin, so
 * it is excluded from the snapshot and from restore. I/O follows the
 * best-effort edge contract used by `JsonStore`: failures are logged and
 * swallowed, never propagated into the heartbeat.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JevAnswer } from '../../jev/types.js';

/** File name (under `dataDir`) holding the audit stream. */
export const JEV_AUDIT_FILE_NAME = 'jev-audit.jsonl';

/** Default rotation threshold in bytes (512 KiB). */
export const DEFAULT_JEV_AUDIT_MAX_BYTES = 512 * 1024;

/** Default number of trailing lines retained after rotation. */
export const DEFAULT_JEV_AUDIT_KEEP_LINES = 200;

/** Subset of a {@link DecisionBreakdown} recorded for observability. */
export interface JevAuditBreakdown {
  intensity: number;
  timeFitness: number;
  silenceFactor: number;
  frequencyLimit: number;
}

/** One JSONL audit record for a completed Jev judgment. */
export interface JevAuditEntry {
  /** Wall-clock time of the judgment (ms since epoch). */
  ts: number;
  sessionId: string;
  /** The exact plain-facts state sent to Jev. */
  state: Record<string, unknown>;
  /** Question ids only (full questions are static prompt data). */
  questions: string[];
  /** Answers keyed by question id. */
  answers: Record<string, JevAnswer>;
  /** Outcome the Jev mapping produced. */
  mappedOutcome: string;
  /** Outcome the legacy score banding produced before the override. */
  legacyOutcome: string;
  score: number;
  /** A trimmed decision breakdown (the four multiplies). */
  breakdown: JevAuditBreakdown;
}

/** Minimal append-only sink the heartbeat writes audit records to. */
export interface JevAuditSink {
  append(entry: JevAuditEntry): void;
}

/** Minimal synchronous filesystem surface used by {@link JevAuditLog}. */
export interface JevAuditFs {
  /** Whether `path` exists. */
  exists(path: string): boolean;
  /** Read a UTF-8 text file (may throw when missing/unreadable). */
  readFile(path: string): string;
  /** Write a UTF-8 text file (overwrites). */
  writeFile(path: string, data: string): void;
  /** Rename `from` onto `to`, replacing any existing file. */
  rename(from: string, to: string): void;
  /** Create a directory and any missing parents. */
  mkdir(path: string): void;
  /** Append a UTF-8 string to `path`, creating it when missing. */
  appendFile(path: string, data: string): void;
}

/** Default {@link JevAuditFs} backed by `node:fs`. */
export const nodeJevAuditFs: JevAuditFs = {
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, 'utf8'),
  writeFile: (path, data) => writeFileSync(path, data, 'utf8'),
  rename: (from, to) => renameSync(from, to),
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
  appendFile: (path, data) => {
    appendFileSync(path, data, 'utf8');
  },
};

/** Options for {@link JevAuditLog}. */
export interface JevAuditOptions {
  /** Directory holding the audit file. Created lazily on first write. */
  dataDir: string;
  /** Injectable filesystem. Defaults to the real `node:fs`. */
  fs?: JevAuditFs;
  /** Rotate when the file exceeds this many bytes. Defaults to 512 KiB. */
  maxBytes?: number;
  /** Lines retained after rotation. Defaults to 200. */
  keepLines?: number;
  /** Warning sink for tolerated I/O failures. Defaults to `console.warn`. */
  onWarn?: (message: string, error?: unknown) => void;
}

/**
 * Append-only JSONL audit log under `<dataDir>/jev-audit.jsonl`.
 *
 * The file is rotated whenever it exceeds `maxBytes`: once at startup and again
 * in place the moment a live append pushes the tracked byte count past the
 * threshold, keeping only the last `keepLines` lines (rewritten atomically via
 * tmp+rename). Every I/O operation is wrapped: a failure logs once and continues.
 */
export class JevAuditLog implements JevAuditSink {
  readonly dataDir: string;
  readonly #path: string;
  readonly #fs: JevAuditFs;
  readonly #maxBytes: number;
  readonly #keepLines: number;
  readonly #onWarn: (message: string, error?: unknown) => void;
  #dirReady = false;
  /** UTF-8 bytes currently in the file, tracked across appends. */
  #bytes = 0;

  constructor(options: JevAuditOptions) {
    this.dataDir = options.dataDir;
    this.#fs = options.fs ?? nodeJevAuditFs;
    this.#path = join(this.dataDir, JEV_AUDIT_FILE_NAME);
    this.#maxBytes = options.maxBytes ?? DEFAULT_JEV_AUDIT_MAX_BYTES;
    this.#keepLines = options.keepLines ?? DEFAULT_JEV_AUDIT_KEEP_LINES;
    this.#onWarn =
      options.onWarn ??
      ((message, error) => {
        console.warn(message, error ?? '');
      });
    this.#rotateIfNeeded();
  }

  /** Absolute-or-relative path backing the audit stream. */
  get path(): string {
    return this.#path;
  }

  /** Append one JSON line, rotating in place once the threshold is crossed. */
  append(entry: JevAuditEntry): void {
    try {
      this.#ensureDir();
      const line = `${JSON.stringify(entry)}\n`;
      this.#fs.appendFile(this.#path, line);
      this.#bytes += Buffer.byteLength(line, 'utf8');
      if (this.#bytes > this.#maxBytes) this.#rotateIfNeeded();
    } catch (error) {
      this.#onWarn('[jev-audit] failed to append an audit entry; continuing', error);
    }
  }

  /**
   * Rewrite an oversized file down to its last `keepLines` lines and reseed the
   * byte counter from the retained content (or from the untouched size when the
   * file is already small, and `0` when it is absent).
   */
  #rotateIfNeeded(): void {
    try {
      if (!this.#fs.exists(this.#path)) {
        this.#bytes = 0;
        return;
      }
      const text = this.#fs.readFile(this.#path);
      const size = Buffer.byteLength(text, 'utf8');
      if (size <= this.#maxBytes) {
        this.#bytes = size;
        return;
      }
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      const kept = lines.slice(-this.#keepLines);
      const tmpPath = `${this.#path}.tmp`;
      this.#ensureDir();
      const content = kept.length > 0 ? `${kept.join('\n')}\n` : '';
      this.#fs.writeFile(tmpPath, content);
      this.#fs.rename(tmpPath, this.#path);
      this.#bytes = Buffer.byteLength(content, 'utf8');
    } catch (error) {
      this.#onWarn('[jev-audit] failed to rotate the audit log; continuing', error);
    }
  }

  #ensureDir(): void {
    if (this.#dirReady) return;
    this.#fs.mkdir(this.dataDir);
    this.#dirReady = true;
  }
}
