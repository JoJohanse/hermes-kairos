/**
 * Shadow-policy record (design doc §6.6): what the `utility` policy *would* have
 * sent while `score` was actually deciding.
 *
 * Deliberately its own file rather than a row in `jev-audit.jsonl`: the audit
 * stream backs the gate's cost and calibration tables, and a shadow row is
 * neither a judgment nor a send. Keeping them apart means a comparison run can
 * be read without re-teaching every consumer to filter.
 *
 * PRIVACY: ids, intents, numbers and timestamps only — never message text.
 */

import { JsonlLog, type JsonlFs } from './jsonl-log.js';

/** File name (under `dataDir`) holding the shadow stream. */
export const POLICY_SHADOW_FILE_NAME = 'policy-shadow.jsonl';

/** Default rotation threshold in bytes (512 KiB). */
export const DEFAULT_POLICY_SHADOW_MAX_BYTES = 512 * 1024;

/** Default number of trailing lines retained after rotation. */
export const DEFAULT_POLICY_SHADOW_KEEP_LINES = 2000;

/** One line: a send the utility policy would have made.
 *
 * The `wait` / `none` outcomes are not recorded — a shadow run's question is
 * "did it want to speak when we also spoke", and logging every quiet tick would
 * bury it.
 */
export interface PolicyShadowEvent {
  type: 'would-send';
  /** When the shadow policy would have sent (this tick's clock). */
  at: number;
  sessionId: string;
  intent: string;
  utility: number;
  threshold: number;
  /** What the shipping policy actually did on that tick. */
  actualOutcome: 'generate' | 'hold' | 'skip';
}

/** Minimal append-only sink. */
export interface PolicyShadowSink {
  append(event: PolicyShadowEvent): void;
}

/** Options for {@link PolicyShadowLog}. */
export interface PolicyShadowLogOptions {
  dataDir: string;
  fs?: JsonlFs;
  maxBytes?: number;
  keepLines?: number;
  onWarn?: (message: string, error?: unknown) => void;
}

/** Append-only shadow log under `<dataDir>/policy-shadow.jsonl`. */
export class PolicyShadowLog implements PolicyShadowSink {
  readonly dataDir: string;
  readonly #log: JsonlLog;

  constructor(options: PolicyShadowLogOptions) {
    this.dataDir = options.dataDir;
    this.#log = new JsonlLog({
      dataDir: options.dataDir,
      fileName: POLICY_SHADOW_FILE_NAME,
      warnPrefix: '[policy-shadow]',
      fs: options.fs,
      maxBytes: options.maxBytes ?? DEFAULT_POLICY_SHADOW_MAX_BYTES,
      keepLines: options.keepLines ?? DEFAULT_POLICY_SHADOW_KEEP_LINES,
      onWarn: options.onWarn,
    });
  }

  get path(): string {
    return this.#log.path;
  }

  append(event: PolicyShadowEvent): void {
    this.#log.append(event);
  }

  read(): unknown[] {
    return this.#log.read();
  }
}
