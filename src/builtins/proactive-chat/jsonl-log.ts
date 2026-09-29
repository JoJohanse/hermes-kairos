/**
 * Shared append-only JSONL file log.
 *
 * The rotation/append/read discipline used by the Jev audit stream and the
 * outcome feedback stream is factored here so both streams behave identically:
 * append one JSON value per line, rotate down to the last `keepLines` lines when
 * the file exceeds `maxBytes` (checked at startup and again in place once a live
 * append crosses the threshold), and wrap every I/O operation so a failure logs
 * once and continues instead of propagating into a heartbeat.
 *
 * This module owns no domain types: callers wrap {@link JsonlLog} with their own
 * sink interface and warning prefix.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Default rotation threshold in bytes (512 KiB). */
export const DEFAULT_JSONL_MAX_BYTES = 512 * 1024;

/** Default number of trailing lines retained after rotation. */
export const DEFAULT_JSONL_KEEP_LINES = 200;

/** Minimal synchronous filesystem surface used by {@link JsonlLog}. */
export interface JsonlFs {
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

/** Default {@link JsonlFs} backed by `node:fs`. */
export const nodeJsonlFs: JsonlFs = {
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

/** Options for {@link JsonlLog}. */
export interface JsonlLogOptions {
  /** Directory holding the log file. Created lazily on first write. */
  dataDir: string;
  /** Base file name (e.g. `jev-audit.jsonl`). */
  fileName: string;
  /** Prefix used in tolerated-failure warnings (e.g. `[jev-audit]`). */
  warnPrefix: string;
  /** Injectable filesystem. Defaults to the real `node:fs`. */
  fs?: JsonlFs;
  /** Rotate when the file exceeds this many bytes. Defaults to 512 KiB. */
  maxBytes?: number;
  /** Lines retained after rotation. Defaults to 200. */
  keepLines?: number;
  /** Warning sink for tolerated I/O failures. Defaults to `console.warn`. */
  onWarn?: (message: string, error?: unknown) => void;
}

/**
 * Append-only JSONL log for a single file under `dataDir`.
 *
 * The file is rotated whenever it exceeds `maxBytes`: once at construction and
 * again in place the moment a live append pushes the tracked byte count past the
 * threshold, keeping only the last `keepLines` lines (rewritten atomically via
 * tmp+rename). Every I/O operation is wrapped: a failure logs once and continues.
 */
export class JsonlLog {
  /** Absolute-or-relative path backing the log. */
  readonly path: string;
  readonly #dataDir: string;
  readonly #fs: JsonlFs;
  readonly #prefix: string;
  readonly #maxBytes: number;
  readonly #keepLines: number;
  readonly #onWarn: (message: string, error?: unknown) => void;
  #dirReady = false;
  /** UTF-8 bytes currently in the file, tracked across appends. */
  #bytes = 0;

  constructor(options: JsonlLogOptions) {
    this.#fs = options.fs ?? nodeJsonlFs;
    this.#dataDir = options.dataDir;
    this.path = join(options.dataDir, options.fileName);
    this.#prefix = options.warnPrefix;
    this.#maxBytes = options.maxBytes ?? DEFAULT_JSONL_MAX_BYTES;
    this.#keepLines = options.keepLines ?? DEFAULT_JSONL_KEEP_LINES;
    this.#onWarn =
      options.onWarn ??
      ((message, error) => {
        console.warn(message, error ?? '');
      });
    this.#rotateIfNeeded();
  }

  /** Append one JSON line, rotating in place once the threshold is crossed. */
  append(value: unknown): void {
    try {
      this.#ensureDir();
      const line = `${JSON.stringify(value)}\n`;
      this.#fs.appendFile(this.path, line);
      this.#bytes += Buffer.byteLength(line, 'utf8');
      if (this.#bytes > this.#maxBytes) this.#rotateIfNeeded();
    } catch (error) {
      this.#onWarn(`${this.#prefix} failed to append a line; continuing`, error);
    }
  }

  /**
   * Read every parseable JSON value, one per non-empty line. Malformed lines are
   * skipped, and a missing/unreadable file yields `[]` (with one warning).
   */
  read(): unknown[] {
    try {
      if (!this.#fs.exists(this.path)) return [];
      const text = this.#fs.readFile(this.path);
      const values: unknown[] = [];
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        try {
          values.push(JSON.parse(trimmed));
        } catch {
          // Skip a partially-written / tampered line rather than failing the read.
        }
      }
      return values;
    } catch (error) {
      this.#onWarn(`${this.#prefix} failed to read the log; continuing`, error);
      return [];
    }
  }

  /**
   * Rewrite an oversized file down to its last `keepLines` lines and reseed the
   * byte counter from the retained content (or from the untouched size when the
   * file is already small, and `0` when it is absent).
   */
  #rotateIfNeeded(): void {
    try {
      if (!this.#fs.exists(this.path)) {
        this.#bytes = 0;
        return;
      }
      const text = this.#fs.readFile(this.path);
      const size = Buffer.byteLength(text, 'utf8');
      if (size <= this.#maxBytes) {
        this.#bytes = size;
        return;
      }
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      const kept = lines.slice(-this.#keepLines);
      const tmpPath = `${this.path}.tmp`;
      this.#ensureDir();
      const content = kept.length > 0 ? `${kept.join('\n')}\n` : '';
      this.#fs.writeFile(tmpPath, content);
      this.#fs.rename(tmpPath, this.path);
      this.#bytes = Buffer.byteLength(content, 'utf8');
    } catch (error) {
      this.#onWarn(`${this.#prefix} failed to rotate the log; continuing`, error);
    }
  }

  #ensureDir(): void {
    if (this.#dirReady) return;
    this.#fs.mkdir(this.#dataDir);
    this.#dirReady = true;
  }
}
