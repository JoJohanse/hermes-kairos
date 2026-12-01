/**
 * Pure calibration metrics for the KairosGate.
 *
 * Joins the audit stream (`jev-audit.jsonl`) with the outcome stream
 * (`jev-outcomes.jsonl`) and reports how well the gate's `initiate` probability
 * predicts actual engagement:
 *
 * - **reliability bins** (default 5): per-bin `{ count, meanPredicted,
 *   actualEngagedRate }`.
 * - **ECE** (expected calibration error): `Σ (n_bin / n_total) · |actual − mean|`.
 * - **Brier** score: `mean((predicted − engaged)²)`.
 *
 * No I/O and no clock: callers (the report script) parse the JSONL files and
 * pass the lines in. Empty input yields zeros, never `NaN`.
 */

/** One parsed `jev-audit.jsonl` line (defensively typed). */
export interface CalibrationAuditLine {
  ts?: number;
  sessionId?: string;
  /** Answers keyed by question id; the `gate` choice carries the probability. */
  answers?: unknown;
  provider?: string;
  usage?: unknown;
  /** Per-tick token usage by purpose (`assessment`/`gate`/`generation`). */
  tickUsage?: unknown;
  mappedOutcome?: string;
  legacyOutcome?: string;
  /** True on a line that reused an earlier verdict instead of judging (see `gate-memo.ts`). */
  memoHit?: unknown;
}

/** One parsed `jev-outcomes.jsonl` line (defensively typed). */
export interface CalibrationOutcomeLine {
  type?: string;
  deliveredAt?: number;
  refDeliveredAt?: number;
  sessionId?: string;
  gateMode?: string;
  pInitiate?: number;
  outcome?: string;
  latencyMs?: number;
  /** The intent that produced the delivery (phase 2); absent means `resume`. */
  intent?: string;
  candidateId?: string;
  /** The digest's reaction label on an `annotated` line. */
  reaction?: string;
  /** When an `annotated` line's label was recorded. */
  at?: number;
}

/** Per-intent response and reaction figures (design doc §6.6). */
export interface CalibrationIntentStats {
  intent: string;
  deliveries: number;
  resolved: number;
  engaged: number;
  ignored: number;
  /** `engaged / resolved`, or 0 when nothing was resolved. */
  responseRate: number;
  /** Reaction labels, by label, for deliveries of this intent. */
  reactions: { positive: number; neutral: number; dismissive: number; negative: number };
}

/** One reliability bin. */
export interface CalibrationBin {
  lower: number;
  /** Exclusive upper bound except for the final bin, which includes 1.0. */
  upper: number;
  count: number;
  meanPredicted: number;
  actualEngagedRate: number;
}

/** Delivered counts per gate engine. */
export interface CalibrationGateModeCounts {
  score: number;
  jev: number;
  llm: number;
}

/** Cost attribution for one mode (all token counts are input + output). */
export interface CalibrationModeCost {
  /** Gate judgments attributed to this mode (audit lines) — 0 for `score`. */
  gateCalls: number;
  /** Tokens spent on the gate call itself. */
  gateTokens: number;
  /** Tokens spent on everything else (assessment + generation) for this mode. */
  otherTokens: number;
  /** Deliveries attributed to this mode (from the outcome stream). */
  deliveries: number;
}

/** The per-mode cost table plus the derived global gate share. */
export interface CalibrationCost {
  byMode: { score: CalibrationModeCost; jev: CalibrationModeCost; llm: CalibrationModeCost };
  gateTokens: number;
  otherTokens: number;
  /** `gateTokens / (gateTokens + otherTokens)`; 0 when no tokens were spent. */
  gateShare: number;
}

/** Full calibration report. */
export interface CalibrationMetrics {
  /** Audit lines read (one per completed judgment). */
  judgments: number;
  /** `delivered` outcome lines. */
  deliveries: number;
  /** `resolved` outcome lines. */
  resolved: number;
  engaged: number;
  ignored: number;
  /** Reserved manual class; normally 0. */
  negative: number;
  /** Deliveries with no matching `resolved` line. */
  unresolvedPending: number;
  byGateMode: CalibrationGateModeCounts;
  bins: CalibrationBin[];
  /** Expected calibration error over resolved outcomes with a prediction. */
  ece: number;
  /** Brier score over resolved outcomes with a prediction. */
  brier: number;
  /** Fraction of resolved outcomes that carried a prediction. */
  coverage: number;
  /** Token usage summed across audit lines. */
  tokenUsage: { inputTokens: number; outputTokens: number };
  /** Per-mode cost breakdown (gate calls/tokens, other tokens, deliveries). */
  cost: CalibrationCost;
  /**
   * Per-intent response rates and reaction counts (phase 2). Empty when no line
   * carried an intent — every phase-1 delivery is implicitly `resume`, so a
   * phase-1 stream reports one `resume` row rather than nothing.
   */
  byIntent: CalibrationIntentStats[];
}

/** Options for {@link buildCalibration}. */
export interface CalibrationOptions {
  /** Number of equal-width reliability bins (default 5). */
  bins?: number;
  /** Audit judgment ↔ delivery join tolerance in milliseconds (default 2000). */
  joinToleranceMs?: number;
}

/** Default number of reliability bins. */
export const DEFAULT_CALIBRATION_BINS = 5;

/** Default audit ↔ delivery join tolerance (±2s). */
export const DEFAULT_CALIBRATION_JOIN_TOLERANCE_MS = 2_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Sum a token pair `{ inputTokens, outputTokens }` (absent fields count as 0). */
function tokenTotal(value: unknown): number | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const input = finiteNumber(record['inputTokens']);
  const output = finiteNumber(record['outputTokens']);
  if (input === undefined && output === undefined) return undefined;
  return (input ?? 0) + (output ?? 0);
}

/** A zeroed per-mode cost row. */
function emptyModeCost(): CalibrationModeCost {
  return { gateCalls: 0, gateTokens: 0, otherTokens: 0, deliveries: 0 };
}

/** Extract `answers.gate.probabilities.initiate` from an audit line. */
function initiateProbability(answers: unknown): number | undefined {
  const record = asRecord(answers);
  if (!record) return undefined;
  const gate = asRecord(record['gate']);
  if (!gate) return undefined;
  const probabilities = asRecord(gate['probabilities']);
  if (!probabilities) return undefined;
  return finiteNumber(probabilities['initiate']);
}

function isDeliveredType(type: unknown): boolean {
  return type === 'delivered';
}

function isResolvedType(type: unknown): boolean {
  return type === 'resolved';
}

/**
 * Join and score the two streams.
 *
 * A resolved outcome is calibrated only when a prediction is available: the
 * `initiate` probability of the audit judgment matching `(sessionId, ts within
 * joinToleranceMs of the delivery)`, falling back to the delivered line's own
 * `pInitiate`. Score-mode deliveries (no gate judgment, no `pInitiate`) are
 * counted as resolved but excluded from calibration and from coverage's
 * numerator.
 */
export function buildCalibration(
  auditLines: readonly CalibrationAuditLine[],
  outcomeLines: readonly CalibrationOutcomeLine[],
  options: CalibrationOptions = {},
): CalibrationMetrics {
  const binCount = Math.max(1, Math.floor(options.bins ?? DEFAULT_CALIBRATION_BINS));
  const tolerance = options.joinToleranceMs ?? DEFAULT_CALIBRATION_JOIN_TOLERANCE_MS;

  const delivered = outcomeLines.filter((line) => isDeliveredType(line.type));
  const resolved = outcomeLines.filter((line) => isResolvedType(line.type));

  const byGateMode: CalibrationGateModeCounts = { score: 0, jev: 0, llm: 0 };
  for (const line of delivered) {
    if (line.gateMode === 'score' || line.gateMode === 'jev' || line.gateMode === 'llm') {
      byGateMode[line.gateMode] += 1;
    }
  }

  let engaged = 0;
  let ignored = 0;
  let negative = 0;
  for (const line of resolved) {
    if (line.outcome === 'engaged') engaged += 1;
    else if (line.outcome === 'ignored') ignored += 1;
    else if (line.outcome === 'negative') negative += 1;
  }

  const deliveredByKey = new Map<string, CalibrationOutcomeLine>();
  for (const line of delivered) {
    if (typeof line.sessionId !== 'string' || typeof line.deliveredAt !== 'number') continue;
    deliveredByKey.set(`${line.sessionId}:${line.deliveredAt}`, line);
  }

  const bins: CalibrationBin[] = Array.from({ length: binCount }, (_, i) => ({
    lower: i / binCount,
    upper: (i + 1) / binCount,
    count: 0,
    meanPredicted: 0,
    actualEngagedRate: 0,
  }));
  const predictedSums = new Array<number>(binCount).fill(0);
  const engagedSums = new Array<number>(binCount).fill(0);

  let total = 0;
  let squaredErrorSum = 0;
  for (const line of resolved) {
    if (line.outcome !== 'engaged' && line.outcome !== 'ignored') continue;
    if (typeof line.sessionId !== 'string' || typeof line.refDeliveredAt !== 'number') continue;

    const delivery = deliveredByKey.get(`${line.sessionId}:${line.refDeliveredAt}`);
    const prediction = predictFor(line.sessionId, line.refDeliveredAt, auditLines, delivery, tolerance);
    if (prediction === undefined) continue;

    const engagedValue = line.outcome === 'engaged' ? 1 : 0;
    const binIndex = Math.min(binCount - 1, Math.floor(prediction * binCount));
    const bin = bins[binIndex];
    if (bin) {
      bin.count += 1;
      predictedSums[binIndex] = (predictedSums[binIndex] ?? 0) + prediction;
      engagedSums[binIndex] = (engagedSums[binIndex] ?? 0) + engagedValue;
    }
    total += 1;
    squaredErrorSum += (prediction - engagedValue) ** 2;
  }

  let ece = 0;
  for (let i = 0; i < binCount; i += 1) {
    const bin = bins[i];
    if (!bin || bin.count === 0) continue;
    bin.meanPredicted = (predictedSums[i] ?? 0) / bin.count;
    bin.actualEngagedRate = (engagedSums[i] ?? 0) / bin.count;
    ece += (bin.count / total) * Math.abs(bin.actualEngagedRate - bin.meanPredicted);
  }

  const tokenUsage = { inputTokens: 0, outputTokens: 0 };
  for (const line of auditLines) {
    const usage = asRecord(line.usage);
    if (!usage) continue;
    const input = finiteNumber(usage['inputTokens']);
    const output = finiteNumber(usage['outputTokens']);
    if (input !== undefined) tokenUsage.inputTokens += input;
    if (output !== undefined) tokenUsage.outputTokens += output;
  }

  const cost = buildCost(auditLines, byGateMode);
  const byIntent = buildIntentStats(delivered, resolved, outcomeLines);

  return {
    judgments: auditLines.filter((line) => line.memoHit !== true).length,
    deliveries: delivered.length,
    resolved: resolved.length,
    engaged,
    ignored,
    negative,
    unresolvedPending: Math.max(0, delivered.length - resolved.length),
    byGateMode,
    bins,
    ece,
    brier: total > 0 ? squaredErrorSum / total : 0,
    coverage: resolved.length > 0 ? total / resolved.length : 0,
    tokenUsage,
    cost,
    byIntent,
  };
}

/**
 * Group deliveries, resolutions and reaction labels by intent.
 *
 * The join key is `(sessionId, deliveredAt)` from a `delivered` line to its
 * `resolved` and `annotated` lines — the same key the rest of this module uses,
 * so a stream that already calibrates per mode calibrates per intent for free.
 * A phase-1 line carries no `intent`, and is reported as `resume`: that is what
 * it was.
 */
function buildIntentStats(
  delivered: readonly CalibrationOutcomeLine[],
  resolved: readonly CalibrationOutcomeLine[],
  allLines: readonly CalibrationOutcomeLine[],
): CalibrationIntentStats[] {
  const rows = new Map<string, CalibrationIntentStats>();
  const rowFor = (intent: string): CalibrationIntentStats => {
    let row = rows.get(intent);
    if (row === undefined) {
      row = {
        intent,
        deliveries: 0,
        resolved: 0,
        engaged: 0,
        ignored: 0,
        responseRate: 0,
        reactions: { positive: 0, neutral: 0, dismissive: 0, negative: 0 },
      };
      rows.set(intent, row);
    }
    return row;
  };

  /** intent of a delivery, keyed by `sessionId:deliveredAt`. */
  const intentByKey = new Map<string, string>();
  for (const line of delivered) {
    const intent = typeof line.intent === 'string' && line.intent !== '' ? line.intent : 'resume';
    if (typeof line.sessionId === 'string' && typeof line.deliveredAt === 'number') {
      intentByKey.set(`${line.sessionId}:${line.deliveredAt}`, intent);
    }
    rowFor(intent).deliveries += 1;
  }

  for (const line of resolved) {
    if (typeof line.sessionId !== 'string' || typeof line.refDeliveredAt !== 'number') continue;
    const intent = intentByKey.get(`${line.sessionId}:${line.refDeliveredAt}`);
    if (intent === undefined) continue;
    const row = rowFor(intent);
    row.resolved += 1;
    if (line.outcome === 'engaged') row.engaged += 1;
    else if (line.outcome === 'ignored') row.ignored += 1;
  }

  for (const line of allLines) {
    if (line.type !== 'annotated') continue;
    if (typeof line.sessionId !== 'string' || typeof line.refDeliveredAt !== 'number') continue;
    const intent = intentByKey.get(`${line.sessionId}:${line.refDeliveredAt}`);
    if (intent === undefined) continue;
    const reaction = line.reaction;
    if (
      reaction === 'positive' ||
      reaction === 'neutral' ||
      reaction === 'dismissive' ||
      reaction === 'negative'
    ) {
      rowFor(intent).reactions[reaction] += 1;
    }
  }

  for (const row of rows.values()) {
    row.responseRate = row.resolved > 0 ? row.engaged / row.resolved : 0;
  }
  // Stable order: the fixed intent list first, then anything unexpected.
  const known = ['followup', 'fulfillment', 'event', 'care', 'share', 'resume'];
  return [...rows.values()].sort((a, b) => {
    const ai = known.indexOf(a.intent);
    const bi = known.indexOf(b.intent);
    if (ai < 0 && bi < 0) return a.intent.localeCompare(b.intent);
    if (ai < 0) return 1;
    if (bi < 0) return -1;
    return ai - bi;
  });
}

/**
 * Aggregate per-tick provider usage into a per-mode cost table.
 *
 * Tokens are read from `tickUsage` (F-COST); when a jev line predates that field
 * the back-compat top-level `usage` is used for its gate tokens. Audit lines
 * with an unset/unknown `provider` are attributed to `llm`. Deliveries come from
 * the outcome stream's per-mode counts.
 */
function buildCost(
  auditLines: readonly CalibrationAuditLine[],
  byGateMode: CalibrationGateModeCounts,
): CalibrationCost {
  const byMode = {
    score: emptyModeCost(),
    jev: emptyModeCost(),
    llm: emptyModeCost(),
  };
  let gateTokens = 0;
  let otherTokens = 0;

  for (const line of auditLines) {
    const mode = line.provider === 'jev' ? 'jev' : 'llm';
    const row = byMode[mode];

    const tick = asRecord(line.tickUsage);
    let other = 0;
    if (tick) {
      other += tokenTotal(tick['assessment']) ?? 0;
      other += tokenTotal(tick['generation']) ?? 0;
    }
    if (line.memoHit === true) {
      // A reused verdict spent no gate call. Only what the tick went on to spend
      // under it is its cost, and it must not count as a judgment.
      if (other > 0) {
        row.otherTokens += other;
        otherTokens += other;
      }
      continue;
    }

    row.gateCalls += 1;

    const gatePair = (tick ? tokenTotal(tick['gate']) : undefined) ?? tokenTotal(line.usage);
    if (gatePair !== undefined) {
      row.gateTokens += gatePair;
      gateTokens += gatePair;
    }

    if (other > 0) {
      row.otherTokens += other;
      otherTokens += other;
    }
  }

  byMode.score.deliveries = byGateMode.score;
  byMode.jev.deliveries = byGateMode.jev;
  byMode.llm.deliveries = byGateMode.llm;

  const totalTokens = gateTokens + otherTokens;
  return {
    byMode,
    gateTokens,
    otherTokens,
    gateShare: totalTokens > 0 ? gateTokens / totalTokens : 0,
  };
}

/** Find the best prediction for one resolved delivery, or `undefined`. */
function predictFor(
  sessionId: string,
  deliveredAt: number,
  auditLines: readonly CalibrationAuditLine[],
  delivery: CalibrationOutcomeLine | undefined,
  tolerance: number,
): number | undefined {
  let best: { distance: number; initiate: number } | undefined;
  for (const line of auditLines) {
    if (line.sessionId !== sessionId) continue;
    const ts = finiteNumber(line.ts);
    if (ts === undefined) continue;
    const distance = Math.abs(ts - deliveredAt);
    if (distance > tolerance) continue;
    const initiate = initiateProbability(line.answers);
    if (initiate === undefined) continue;
    if (!best || distance < best.distance) best = { distance, initiate };
  }
  if (best) return best.initiate;
  return finiteNumber(delivery?.pInitiate);
}
