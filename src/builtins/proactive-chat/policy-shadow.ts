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

/**
 * A tick where the utility policy would have sent.
 *
 * `actualOutcome` is what `score`'s arithmetic would have banded at the same
 * instant, so the line already says whether the two agree.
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
  /** `score`'s arithmetic at the same instant, so the magnitudes can be compared. */
  scoreValue?: number;
}

/**
 * The other half of the disagreement: a tick where `score` would have spoken and
 * the utility policy would not.
 *
 * Without this the stream could only answer "when utility speaks, would score
 * have too?", which makes utility's restraint invisible — exactly the property a
 * switch is supposed to trade on. Only *disagreements* are recorded here: a quiet
 * tick both policies agree on is not worth a line, and logging every heartbeat
 * would bury the signal (the same reason `wait`/`none` are not recorded above).
 */
export interface PolicyShadowDeclinedEvent {
  type: 'score-only';
  at: number;
  sessionId: string;
  /** Why the utility policy declined (`wait`/`none` reason: `better_moment_ahead`, …). */
  utilityReason: string;
  /** Utility's value at `now`, when the policy got far enough to compute one. */
  utility?: number;
  threshold?: number;
  /** `score`'s arithmetic — it would have banded `generate`. */
  scoreValue: number;
}

/** One line of the shadow stream. */
export type PolicyShadowLine = PolicyShadowEvent | PolicyShadowDeclinedEvent;

/** Minimal append-only sink. */
export interface PolicyShadowSink {
  append(event: PolicyShadowLine): void;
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

  append(event: PolicyShadowLine): void {
    this.#log.append(event);
  }

  read(): unknown[] {
    return this.#log.read();
  }
}
