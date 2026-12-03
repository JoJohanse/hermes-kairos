/**
 * Shadow-stream comparison (design doc §8.2 phase 4: "影子模式对比").
 *
 * `utility-shadow` replaces the tick rather than running beside `score`, so the
 * comparison is reconstructed from the shadow stream: every line is one tick on
 * which the two policies would have *disagreed* about speaking. Nothing is
 * delivered during a shadow run, which is exactly what limits what this module
 * can answer:
 *
 * - **It answers "打扰度".** How often would each policy have spoken, when, and
 *   about what? A policy that speaks less is less intrusive, and the stream is a
 *   direct count of that.
 * - **It cannot answer "回应率".** Nothing was sent, so no user ever reacted.
 *   Response rate is a question for the paired simulation (`src/scripts/
 *   acceptance.ts`), not for a shadow run. Reporting a response rate from this
 *   data would be inventing one.
 *
 * Pure: lines in, metrics out. The report script does the I/O.
 *
 * PRIVACY: the stream carries ids, intents and numbers; nothing here reads or
 * emits text.
 */

import type { PolicyShadowLine } from './policy-shadow.js';

const DAY_MS = 24 * 3_600_000;

/** How the two policies agreed or disagreed over the recorded window. */
export interface PolicyComparisonAgreement {
  /** Ticks where both would have spoken. */
  both: number;
  /** Ticks where only the utility policy would have spoken. */
  utilityOnly: number;
  /** Ticks where only `score` would have spoken. */
  scoreOnly: number;
}

/** One intent's slice of the comparison. */
export interface PolicyComparisonIntentRow {
  intent: string;
  /** Ticks the utility policy would have sent this intent. */
  utilityWouldSend: number;
  /** Of those, ticks where `score` would also have generated. */
  scoreAlsoGenerates: number;
}

/** One session's slice of the comparison. */
export interface PolicyComparisonSessionRow {
  sessionId: string;
  utilityWouldSend: number;
  scoreOnly: number;
}

/** Full comparison of the shadow stream. */
export interface PolicyComparisonMetrics {
  /** Lines read (one per disagreement). */
  lines: number;
  /**
   * The window the per-day rates divide by. `derived` is false when the caller
   * declared it (`since`/`until`); true when it is the first→last line span,
   * which is a *disagreement* span, not the run duration.
   */
  window: { start: number; end: number; days: number; derived: boolean } | undefined;
  agreement: PolicyComparisonAgreement;
  /** Would-be sends each policy produced over the window. */
  utilityWouldSend: number;
  /** `score` would speak on: its own `generate` bands plus the `score-only` lines. */
  scoreWouldSend: number;
  /**
   * Per-day rates over `window`. `window.days` is the span the caller declared
   * (`since`/`until`) when one was given, and otherwise the first→last *line*
   * span — which is a disagreement span, not the run duration: quiet hours alone
   * make it shorter than the run. `window.derived` says which, so a reader never
   * mistakes a clustered stream for a low rate.
   */
  utilitySendsPerDay: number;
  scoreSendsPerDay: number;
  /** Why the utility policy declined on a `score-only` tick, by reason. */
  declineReasons: Record<string, number>;
  byIntent: PolicyComparisonIntentRow[];
  bySession: PolicyComparisonSessionRow[];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Read one parsed shadow line defensively.
 *
 * A hand-edited or partially-written line must not throw out the whole report:
 * a line with no usable `at` or `type` is dropped, and a `would-send` line whose
 * `actualOutcome` is missing is treated as a disagreement (the utility policy
 * spoke; whether `score` would have is unknown, so it does not count as
 * agreement).
 */
function parseLine(raw: unknown): PolicyShadowLine | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const at = finiteNumber(record['at']);
  if (at === undefined) return undefined;
  const type = record['type'];
  if (type === 'would-send') {
    const sessionId = record['sessionId'];
    const intent = record['intent'];
    if (typeof sessionId !== 'string' || typeof intent !== 'string') return undefined;
    const outcome = record['actualOutcome'];
    const actualOutcome =
      outcome === 'generate' || outcome === 'hold' || outcome === 'skip' ? outcome : 'skip';
    return {
      type: 'would-send',
      at,
      sessionId,
      intent,
      utility: finiteNumber(record['utility']) ?? 0,
      threshold: finiteNumber(record['threshold']) ?? 0,
      actualOutcome,
      ...(finiteNumber(record['scoreValue']) === undefined
        ? {}
        : { scoreValue: finiteNumber(record['scoreValue']) as number }),
    };
  }
  if (type === 'score-only') {
    const sessionId = record['sessionId'];
    if (typeof sessionId !== 'string') return undefined;
    return {
      type: 'score-only',
      at,
      sessionId,
      utilityReason: typeof record['utilityReason'] === 'string' ? record['utilityReason'] : 'unknown',
      ...(finiteNumber(record['utility']) === undefined
        ? {}
        : { utility: finiteNumber(record['utility']) as number }),
      ...(finiteNumber(record['threshold']) === undefined
        ? {}
        : { threshold: finiteNumber(record['threshold']) as number }),
      scoreValue: finiteNumber(record['scoreValue']) ?? 0,
    };
  }
  return undefined;
}

/** Options for {@link comparePolicies}. */
export interface PolicyComparisonOptions {
  /**
   * Declared window start (ms since epoch). When both `since` and `until` are
   * given the per-day rates divide by that span, which is the honest denominator:
   * deriving it from the lines makes quiet stretches vanish.
   */
  since?: number;
  /** Declared window end (ms since epoch). */
  until?: number;
}

/** Summarize a shadow stream into the numbers a switch decision is made on. */
export function comparePolicies(
  rawLines: readonly unknown[],
  options: PolicyComparisonOptions = {},
): PolicyComparisonMetrics {
  const lines: PolicyShadowLine[] = [];
  for (const raw of rawLines) {
    const parsed = parseLine(raw);
    if (parsed !== undefined) lines.push(parsed);
  }

  const agreement: PolicyComparisonAgreement = { both: 0, utilityOnly: 0, scoreOnly: 0 };
  const declineReasons: Record<string, number> = {};
  const intents = new Map<string, PolicyComparisonIntentRow>();
  const sessions = new Map<string, PolicyComparisonSessionRow>();
  let utilityWouldSend = 0;
  let scoreWouldSend = 0;
  let start: number | undefined;
  let end: number | undefined;

  const sessionRow = (sessionId: string): PolicyComparisonSessionRow => {
    let row = sessions.get(sessionId);
    if (row === undefined) {
      row = { sessionId, utilityWouldSend: 0, scoreOnly: 0 };
      sessions.set(sessionId, row);
    }
    return row;
  };
  const intentRow = (intent: string): PolicyComparisonIntentRow => {
    let row = intents.get(intent);
    if (row === undefined) {
      row = { intent, utilityWouldSend: 0, scoreAlsoGenerates: 0 };
      intents.set(intent, row);
    }
    return row;
  };

  for (const line of lines) {
    start = start === undefined ? line.at : Math.min(start, line.at);
    end = end === undefined ? line.at : Math.max(end, line.at);

    if (line.type === 'would-send') {
      utilityWouldSend += 1;
      const row = intentRow(line.intent);
      row.utilityWouldSend += 1;
      sessionRow(line.sessionId).utilityWouldSend += 1;
      if (line.actualOutcome === 'generate') {
        agreement.both += 1;
        scoreWouldSend += 1;
        row.scoreAlsoGenerates += 1;
      } else {
        agreement.utilityOnly += 1;
      }
    } else {
      agreement.scoreOnly += 1;
      scoreWouldSend += 1;
      declineReasons[line.utilityReason] = (declineReasons[line.utilityReason] ?? 0) + 1;
      sessionRow(line.sessionId).scoreOnly += 1;
    }
  }

  // The denominator: a declared window when the caller gave one, otherwise the
  // first→last line span. The latter is a *disagreement* span — a stream whose
  // lines cluster reports an inflated per-day rate — so `derived` records which
  // one was used and the report says so.
  const declared =
    options.since !== undefined && options.until !== undefined && options.until > options.since
      ? { start: options.since, end: options.until, derived: false }
      : undefined;
  const window =
    declared ??
    (start === undefined || end === undefined
      ? undefined
      : { start, end, derived: true });
  const days = window === undefined ? 0 : (window.end - window.start) / DAY_MS;
  return {
    lines: lines.length,
    window: window === undefined ? undefined : { ...window, days },
    agreement,
    utilityWouldSend,
    scoreWouldSend,
    utilitySendsPerDay: days > 0 ? utilityWouldSend / days : 0,
    scoreSendsPerDay: days > 0 ? scoreWouldSend / days : 0,
    declineReasons,
    byIntent: [...intents.values()].sort((a, b) => b.utilityWouldSend - a.utilityWouldSend),
    bySession: [...sessions.values()].sort(
      (a, b) =>
        b.utilityWouldSend + b.scoreOnly - (a.utilityWouldSend + a.scoreOnly) ||
        a.sessionId.localeCompare(b.sessionId),
    ),
  };
}

/**
 * The switch verdict the doc's acceptance criterion asks for, restricted to what
 * the shadow stream can actually prove.
 *
 * "Not worse on intrusiveness" means the utility policy would speak no more often
 * than `score` did. Response rate is deliberately not part of this verdict — see
 * the module comment; it belongs to the paired simulation.
 */
export interface PolicyComparisonVerdict {
  /** True when utility would speak no more often than score over the window. */
  intrusivenessNotWorse: boolean;
  /** `utilitySendsPerDay / scoreSendsPerDay`, or `undefined` when score was silent. */
  volumeRatio: number | undefined;
  /** True when there is enough data to say anything at all. */
  enoughData: boolean;
}

/** Minimum disagreement lines before a verdict is offered. */
export const MIN_COMPARISON_LINES = 20;

/**
 * Derive the (partial) switch verdict from the metrics.
 *
 * The one case that must not hide behind "not enough data" is `score` silent
 * while `utility` speaks: that is the clearest possible failure, not an absence
 * of evidence. So `enoughData` only requires *some* would-be send on either
 * side; a zero `score` count then means `intrusivenessNotWorse: false` outright
 * (utility spoke where score would not have), with no ratio to report.
 */
export function policyComparisonVerdict(
  metrics: PolicyComparisonMetrics,
): PolicyComparisonVerdict {
  const enoughData =
    metrics.lines >= MIN_COMPARISON_LINES && metrics.utilityWouldSend + metrics.scoreWouldSend > 0;
  if (!enoughData) {
    return { intrusivenessNotWorse: false, volumeRatio: undefined, enoughData: false };
  }
  if (metrics.scoreWouldSend === 0) {
    // Utility spoke and score never would have. That is the worst case for a
    // switch, so say so rather than reporting a missing denominator.
    return { intrusivenessNotWorse: false, volumeRatio: undefined, enoughData: true };
  }
  const ratio =
    metrics.scoreSendsPerDay > 0 ? metrics.utilitySendsPerDay / metrics.scoreSendsPerDay : undefined;
  return {
    intrusivenessNotWorse: metrics.utilitySendsPerDay <= metrics.scoreSendsPerDay,
    volumeRatio: ratio,
    enoughData: true,
  };
}
