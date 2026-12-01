/**
 * Offline calibration report for the KairosGate.
 *
 * Reads `<dataDir>/jev-audit.jsonl` and `<dataDir>/jev-outcomes.jsonl` and
 * writes both a machine-readable JSON report and a human Markdown summary under
 * `<dataDir>/reports/calibration-<YYYYMMDD-HHmmss>.{json,md}`. The filesystem and
 * clock are injectable so the whole thing is testable without touching disk.
 *
 * Run with `npm run report -- --data-dir .hermes-data` (the default data dir).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  buildCalibration,
  type CalibrationAuditLine,
  type CalibrationMetrics,
  type CalibrationOutcomeLine,
} from '../builtins/proactive-chat/calibration.js';
import { JEV_AUDIT_FILE_NAME } from '../builtins/proactive-chat/jev-audit.js';
import { OUTCOMES_FILE_NAME } from '../builtins/proactive-chat/outcomes.js';

/** Default data dir, matching `storage.dataDir`. */
export const DEFAULT_DATA_DIR = '.hermes-data';

/** Minimal filesystem surface used by the report. */
export interface CalibrationReportFs {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, data: string): void;
  mkdir(path: string): void;
}

/** Default {@link CalibrationReportFs} backed by `node:fs`. */
export const nodeCalibrationReportFs: CalibrationReportFs = {
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, 'utf8'),
  writeFile: (path, data) => writeFileSync(path, data, 'utf8'),
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
};

/** Options for {@link runCalibrationReport}. */
export interface CalibrationReportOptions {
  /** Directory holding the two JSONL streams. Defaults to `.hermes-data`. */
  dataDir?: string;
  /** Injectable filesystem. Defaults to the real `node:fs`. */
  fs?: CalibrationReportFs;
  /** Injectable clock (ms since epoch). Defaults to `Date.now`. */
  now?: () => number;
  /** Log sink. Defaults to `console.log`. */
  log?: (message: string) => void;
}

/** Result of one report run. */
export interface CalibrationReportOutput {
  /** True when neither stream had a single line (nothing was written). */
  noData: boolean;
  auditCount: number;
  outcomeCount: number;
  jsonPath?: string;
  markdownPath?: string;
  markdown: string;
}

/** Parse `--data-dir` (or `--data-dir=...`); unknown flags are ignored. */
export function parseCalibrationArgs(argv: readonly string[]): { dataDir: string } {
  let values: Record<string, unknown>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { 'data-dir': { type: 'string' } },
      strict: false,
      allowPositionals: true,
    });
    values = parsed.values as Record<string, unknown>;
  } catch {
    values = {};
  }
  const raw = values['data-dir'];
  const dataDir = typeof raw === 'string' && raw.trim() !== '' ? raw : DEFAULT_DATA_DIR;
  return { dataDir };
}

/** Read a JSONL file into parsed values, skipping blank/malformed lines. */
function readJsonl<T>(fs: CalibrationReportFs, path: string): T[] {
  try {
    if (!fs.exists(path)) return [];
    const values: T[] = [];
    for (const line of fs.readFile(path).split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        values.push(JSON.parse(trimmed) as T);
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
  return value.toFixed(4);
}

/** Render the human Markdown summary. */
export function formatCalibrationMarkdown(
  metrics: CalibrationMetrics,
  meta: { dataDir: string; generatedAt: number; auditCount: number; outcomeCount: number },
): string {
  const lines: string[] = [];
  lines.push('# KairosGate calibration report');
  lines.push('');
  lines.push(`Generated: ${new Date(meta.generatedAt).toISOString()}`);
  lines.push(`Data dir: \`${meta.dataDir}\``);
  lines.push('');
  lines.push('## Headline');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  lines.push(`| ECE | ${rate(metrics.ece)} |`);
  lines.push(`| Brier | ${rate(metrics.brier)} |`);
  lines.push(`| Coverage (predicted / resolved) | ${rate(metrics.coverage)} |`);
  lines.push(`| Judgments | ${metrics.judgments} |`);
  lines.push(`| Deliveries | ${metrics.deliveries} |`);
  lines.push(`| Resolved | ${metrics.resolved} |`);
  lines.push(`| Engaged / Ignored | ${metrics.engaged} / ${metrics.ignored} |`);
  lines.push(`| Unresolved pending | ${metrics.unresolvedPending} |`);
  lines.push('');
  lines.push(`## Reliability (${metrics.bins.length} bins)`);
  lines.push('');
  lines.push('| Bin | Count | Mean predicted | Actual engaged |');
  lines.push('| --- | --- | --- | --- |');
  for (const bin of metrics.bins) {
    lines.push(
      `| [${bin.lower.toFixed(1)}, ${bin.upper.toFixed(1)}${bin.upper >= 1 ? ']' : ')'} | ${bin.count} | ${rate(bin.meanPredicted)} | ${rate(bin.actualEngagedRate)} |`,
    );
  }
  lines.push('');
  lines.push('## By gate mode');
  lines.push('');
  lines.push('| Mode | Deliveries |');
  lines.push('| --- | --- |');
  lines.push(`| score | ${metrics.byGateMode.score} |`);
  lines.push(`| jev | ${metrics.byGateMode.jev} |`);
  lines.push(`| llm | ${metrics.byGateMode.llm} |`);
  lines.push('');
  lines.push('## Cost by mode');
  lines.push('');
  lines.push('| Mode | Gate calls | Gate tokens | Other tokens | Deliveries |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const mode of ['score', 'jev', 'llm'] as const) {
    const cost = metrics.cost.byMode[mode];
    lines.push(
      `| ${mode} | ${cost.gateCalls} | ${cost.gateTokens} | ${cost.otherTokens} | ${cost.deliveries} |`,
    );
  }
  lines.push('');
  lines.push(`Gate share (gate / total tokens): ${rate(metrics.cost.gateShare)}`);
  lines.push('');
  if (metrics.byIntent.length > 0) {
    lines.push('## By intent');
    lines.push('');
    lines.push('| Intent | Deliveries | Resolved | Engaged | Response rate | Reactions +/0/- |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const row of metrics.byIntent) {
      const reactions =
        `${row.reactions.positive}/${row.reactions.neutral}/` +
        `${row.reactions.dismissive + row.reactions.negative}`;
      lines.push(
        `| ${row.intent} | ${row.deliveries} | ${row.resolved} | ${row.engaged} | ` +
          `${rate(row.responseRate)} | ${reactions} |`,
      );
    }
    lines.push('');
  }
  lines.push('## Jev token usage');
  lines.push('');
  lines.push(`Input tokens: ${metrics.tokenUsage.inputTokens}`);
  lines.push(`Output tokens: ${metrics.tokenUsage.outputTokens}`);
  lines.push('');
  return lines.join('\n');
}

/**
 * Build the report and write the JSON + Markdown artifacts.
 *
 * When neither stream has content, nothing is written and a "no data yet"
 * message is logged; `markdown` still carries a short human summary.
 */
export function runCalibrationReport(
  options: CalibrationReportOptions = {},
): CalibrationReportOutput {
  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  const fs = options.fs ?? nodeCalibrationReportFs;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((message) => console.log(message));

  const auditPath = join(dataDir, JEV_AUDIT_FILE_NAME);
  const outcomesPath = join(dataDir, OUTCOMES_FILE_NAME);
  const auditLines = readJsonl<CalibrationAuditLine>(fs, auditPath);
  const outcomeLines = readJsonl<CalibrationOutcomeLine>(fs, outcomesPath);
  const metrics = buildCalibration(auditLines, outcomeLines);

  if (auditLines.length === 0 && outcomeLines.length === 0) {
    const markdown =
      '# KairosGate calibration report\n\nNo data yet — no audit or outcome lines were found.\n';
    log(
      `[calibration] no data yet in "${dataDir}" (looked for ${JEV_AUDIT_FILE_NAME} and ${OUTCOMES_FILE_NAME})`,
    );
    return { noData: true, auditCount: 0, outcomeCount: 0, markdown };
  }

  const generatedAt = now();
  const stampText = stamp(generatedAt);
  const reportsDir = join(dataDir, 'reports');
  const jsonPath = join(reportsDir, `calibration-${stampText}.json`);
  const markdownPath = join(reportsDir, `calibration-${stampText}.md`);
  const markdown = formatCalibrationMarkdown(metrics, {
    dataDir,
    generatedAt,
    auditCount: auditLines.length,
    outcomeCount: outcomeLines.length,
  });

  try {
    fs.mkdir(reportsDir);
    fs.writeFile(jsonPath, `${JSON.stringify({ generatedAt, dataDir, ...metrics }, null, 2)}\n`);
    fs.writeFile(markdownPath, markdown);
  } catch (error) {
    log(`[calibration] failed to write the report: ${String(error)}`);
    return {
      noData: false,
      auditCount: auditLines.length,
      outcomeCount: outcomeLines.length,
      markdown,
    };
  }

  log(`[calibration] wrote ${jsonPath} and ${markdownPath}`);
  log(markdown);
  return {
    noData: false,
    auditCount: auditLines.length,
    outcomeCount: outcomeLines.length,
    jsonPath,
    markdownPath,
    markdown,
  };
}

/** Script entry: parse argv, then run against the resolved data dir. */
export function main(argv: readonly string[] = process.argv.slice(2)): void {
  const { dataDir } = parseCalibrationArgs(argv);
  runCalibrationReport({ dataDir });
}

// Only auto-run when executed directly, so tests can import the functions.
const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  main();
}
