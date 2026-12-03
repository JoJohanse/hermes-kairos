/**
 * Offline shadow comparison (design doc §8.2 phase 4: "影子模式对比").
 *
 * Reads `<dataDir>/policy-shadow.jsonl` — the stream a `decision.policy:
 * "utility-shadow"` deployment writes — and answers the one question that stream
 * can answer: **would the utility policy have been quieter or noisier than
 * `score`?**
 *
 * It deliberately does *not* report a response rate. A shadow run sends nothing,
 * so no user ever reacted; a response rate computed from it would be invented.
 * That half of the acceptance criterion is measured by `npm run acceptance`,
 * which runs both policies against the same scripted user.
 *
 * Run with `npm run shadow -- --data-dir .hermes-data`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  comparePolicies,
  MIN_COMPARISON_LINES,
  policyComparisonVerdict,
  type PolicyComparisonMetrics,
  type PolicyComparisonVerdict,
} from '../builtins/proactive-chat/policy-comparison.js';
import { POLICY_SHADOW_FILE_NAME } from '../builtins/proactive-chat/policy-shadow.js';

/** Default data dir, matching `storage.dataDir`. */
export const DEFAULT_DATA_DIR = '.hermes-data';

/** Minimal filesystem surface used by the report. */
export interface ShadowReportFs {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, data: string): void;
  mkdir(path: string): void;
}

/** Default {@link ShadowReportFs} backed by `node:fs`. */
export const nodeShadowReportFs: ShadowReportFs = {
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, 'utf8'),
  writeFile: (path, data) => writeFileSync(path, 'utf8'),
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
};

/** Options for {@link runShadowReport}. */
export interface ShadowReportOptions {
  dataDir?: string;
  fs?: ShadowReportFs;
  now?: () => number;
  log?: (message: string) => void;
  /**
   * Declared window (ms since epoch). Without it the per-day rates divide by the
   * first→last *line* span, which is a disagreement span rather than the run
   * duration; the report labels which one it used.
   */
  since?: number;
  until?: number;
}

/** Result of one report run. */
export interface ShadowReportOutput {
  /** True when the shadow stream had no usable line (nothing was written). */
  noData: boolean;
  lineCount: number;
  metrics: PolicyComparisonMetrics;
  verdict: PolicyComparisonVerdict;
  jsonPath?: string;
  markdownPath?: string;
  markdown: string;
}

/** Parse `--data-dir`, `--since` and `--until` (or `--flag=value`); unknown flags are ignored. */
export function parseShadowArgs(argv: readonly string[]): {
  dataDir: string;
  since?: number;
  until?: number;
} {
  let values: Record<string, unknown>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        'data-dir': { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
      },
      strict: false,
      allowPositionals: true,
    });
    values = parsed.values as Record<string, unknown>;
  } catch {
    values = {};
  }
  const raw = values['data-dir'];
  const dataDir = typeof raw === 'string' && raw.trim() !== '' ? raw : DEFAULT_DATA_DIR;
  const instant = (value: unknown): number | undefined => {
    if (typeof value !== 'string' || value.trim() === '') return undefined;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const since = instant(values['since']);
  const until = instant(values['until']);
  return {
    dataDir,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  };
}

/** Read a JSONL file into parsed values, skipping blank/malformed lines. */
function readJsonl(fs: ShadowReportFs, path: string): unknown[] {
  try {
    if (!fs.exists(path)) return [];
    const values: unknown[] = [];
    for (const line of fs.readFile(path).split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        values.push(JSON.parse(trimmed));
      } catch {
        // Skip a partially-written line.
      }
    }
    return values;
  } catch {
    return [];
  }
}

/** `YYYYMMDD-HHmmss` in server-local time. */
function stamp(now: number): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function rate(value: number): string {
  return Number.isFinite(value) ? value.toFixed(4) : 'n/a';
}

/** Render the human Markdown summary. */
export function formatShadowMarkdown(
  metrics: PolicyComparisonMetrics,
  verdict: PolicyComparisonVerdict,
  meta: { dataDir: string; generatedAt: number },
): string {
  const lines: string[] = [];
  lines.push('# Shadow policy comparison');
  lines.push('');
  lines.push(`Generated: ${new Date(meta.generatedAt).toISOString()}`);
  lines.push(`Data dir: \`${meta.dataDir}\``);
  lines.push('');
  lines.push('> A shadow run delivers nothing, so this report cannot measure a');
  lines.push('> response rate — only intrusiveness. Use `npm run acceptance` for the');
  lines.push('> paired comparison that measures how users answer each policy.');
  lines.push('');
  lines.push('## Headline');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Disagreement lines | ${metrics.lines} |`);
  lines.push(
    `| Window | ${
      metrics.window === undefined
        ? 'n/a'
        : `${new Date(metrics.window.start).toISOString()} → ${new Date(metrics.window.end).toISOString()} (${metrics.window.days.toFixed(1)} d, ${metrics.window.derived ? 'derived from the first/last line — a disagreement span, not the run duration' : 'declared via --since/--until'})`
    } |`,
  );
  lines.push(`| utility would send | ${metrics.utilityWouldSend} |`);
  lines.push(`| score would send | ${metrics.scoreWouldSend} |`);
  lines.push(`| utility sends / day | ${rate(metrics.utilitySendsPerDay)} |`);
  lines.push(`| score sends / day | ${rate(metrics.scoreSendsPerDay)} |`);
  lines.push('');
  lines.push('## Agreement');
  lines.push('');
  lines.push('| Both speak | utility only | score only |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| ${metrics.agreement.both} | ${metrics.agreement.utilityOnly} | ${metrics.agreement.scoreOnly} |`,
  );
  lines.push('');
  lines.push('## Why utility declined on a `score only` tick');
  lines.push('');
  const reasons = Object.entries(metrics.declineReasons).sort((a, b) => b[1] - a[1]);
  if (reasons.length === 0) {
    lines.push('_No `score only` ticks._');
  } else {
    lines.push('| Reason | Ticks |');
    lines.push('| --- | --- |');
    for (const [reason, count] of reasons) lines.push(`| ${reason} | ${count} |`);
  }
  lines.push('');
  if (metrics.byIntent.length > 0) {
    lines.push('## By intent (utility)');
    lines.push('');
    lines.push('| Intent | utility would send | score would too |');
    lines.push('| --- | --- | --- |');
    for (const row of metrics.byIntent) {
      lines.push(`| ${row.intent} | ${row.utilityWouldSend} | ${row.scoreAlsoGenerates} |`);
    }
    lines.push('');
  }
  if (metrics.bySession.length > 0) {
    lines.push('## By session');
    lines.push('');
    lines.push('| Session | utility would send | score only |');
    lines.push('| --- | --- | --- |');
    for (const row of metrics.bySession) {
      lines.push(`| ${row.sessionId} | ${row.utilityWouldSend} | ${row.scoreOnly} |`);
    }
    lines.push('');
  }
  lines.push('## Verdict');
  lines.push('');
  if (!verdict.enoughData) {
    lines.push(
      `_Not enough data for a verdict (need ≥ ${MIN_COMPARISON_LINES} disagreement ticks and at least one \`score\` send)._`,
    );
  } else {
    lines.push(
      `- Intrusiveness not worse: **${verdict.intrusivenessNotWorse ? 'yes' : 'no'}**`,
    );
    lines.push(`- Volume ratio (utility / score): ${verdict.volumeRatio === undefined ? 'n/a' : rate(verdict.volumeRatio)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Build the report and write the JSON + Markdown artifacts.
 *
 * When the shadow stream has no usable line, nothing is written and a "no data
 * yet" message is logged; `markdown` still carries a short human summary.
 */
export function runShadowReport(options: ShadowReportOptions = {}): ShadowReportOutput {
  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  const fs = options.fs ?? nodeShadowReportFs;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((message) => console.log(message));

  const shadowPath = join(dataDir, POLICY_SHADOW_FILE_NAME);
  const rawLines = readJsonl(fs, shadowPath);
  const metrics = comparePolicies(rawLines, {
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.until === undefined ? {} : { until: options.until }),
  });
  const verdict = policyComparisonVerdict(metrics);

  if (metrics.lines === 0) {
    const markdown =
      '# Shadow policy comparison\n\nNo data yet — no shadow lines were found. Run a deployment with `decision.policy: "utility-shadow"` first.\n';
    log(
      `[shadow] no data yet in "${dataDir}" (looked for ${POLICY_SHADOW_FILE_NAME})`,
    );
    return { noData: true, lineCount: 0, metrics, verdict, markdown };
  }

  const generatedAt = now();
  const stampText = stamp(generatedAt);
  const reportsDir = join(dataDir, 'reports');
  const jsonPath = join(reportsDir, `shadow-${stampText}.json`);
  const markdownPath = join(reportsDir, `shadow-${stampText}.md`);
  const markdown = formatShadowMarkdown(metrics, verdict, { dataDir, generatedAt });

  try {
    fs.mkdir(reportsDir);
    fs.writeFile(
      jsonPath,
      `${JSON.stringify({ generatedAt, dataDir, verdict, ...metrics }, null, 2)}\n`,
    );
    fs.writeFile(markdownPath, markdown);
  } catch (error) {
    log(`[shadow] failed to write the report: ${String(error)}`);
    return { noData: false, lineCount: rawLines.length, metrics, verdict, markdown };
  }

  log(`[shadow] wrote ${jsonPath} and ${markdownPath}`);
  log(markdown);
  return {
    noData: false,
    lineCount: rawLines.length,
    metrics,
    verdict,
    jsonPath,
    markdownPath,
    markdown,
  };
}

/** Script entry: parse argv, then run against the resolved data dir. */
export function main(argv: readonly string[] = process.argv.slice(2)): void {
  const { dataDir, since, until } = parseShadowArgs(argv);
  runShadowReport({
    dataDir,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  });
}

// Only auto-run when executed directly, so tests can import the functions.
const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  main();
}
