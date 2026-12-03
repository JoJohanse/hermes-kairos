import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { POLICY_SHADOW_FILE_NAME } from '../builtins/proactive-chat/policy-shadow.js';
import {
  parseShadowArgs,
  runShadowReport,
  type ShadowReportFs,
} from './shadow-report.js';

/** In-memory filesystem implementing the report surface. */
class MemoryFs implements ShadowReportFs {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  failWrite = false;

  exists(path: string): boolean {
    return this.files.has(path);
  }

  readFile(path: string): string {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`ENOENT: ${path}`);
    return data;
  }

  writeFile(path: string, data: string): void {
    if (this.failWrite) throw new Error('disk full');
    this.files.set(path, data);
  }

  mkdir(path: string): void {
    this.dirs.add(path);
  }
}

const NOW = new Date(2026, 0, 15, 12, 34, 56, 0).getTime();
const STAMP = '20260115-123456';
const BASE = Date.UTC(2026, 10, 2, 0, 0, 0);
const HOUR = 3_600_000;

/** A stream where utility speaks 10 times and score 30, over 10 days. */
function shadowJsonl(): string {
  const lines: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    lines.push(
      JSON.stringify({
        type: 'would-send',
        at: BASE + index * 24 * HOUR,
        sessionId: 's1',
        intent: index % 3 === 0 ? 'followup' : 'resume',
        utility: 0.7,
        threshold: 0.6,
        actualOutcome: 'hold',
        scoreValue: 0.5,
      }),
    );
  }
  for (let index = 0; index < 30; index += 1) {
    lines.push(
      JSON.stringify({
        type: 'score-only',
        at: BASE + index * 8 * HOUR,
        sessionId: index % 2 === 0 ? 's1' : 's2',
        utilityReason: index % 5 === 0 ? 'silence_below_threshold' : 'better_moment_ahead',
        scoreValue: 0.8,
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

describe('parseShadowArgs', () => {
  it('defaults the data dir and reads --data-dir', () => {
    expect(parseShadowArgs([])).toEqual({ dataDir: '.hermes-data' });
    expect(parseShadowArgs(['--data-dir', '/tmp/x'])).toEqual({ dataDir: '/tmp/x' });
    expect(parseShadowArgs(['--data-dir=/tmp/y'])).toEqual({ dataDir: '/tmp/y' });
  });

  it('reads --since and --until as ISO instants', () => {
    const parsed = parseShadowArgs([
      '--since',
      '2026-11-01T00:00:00Z',
      '--until=2026-11-08T00:00:00Z',
    ]);
    expect(parsed.since).toBe(Date.parse('2026-11-01T00:00:00Z'));
    expect(parsed.until).toBe(Date.parse('2026-11-08T00:00:00Z'));
  });

  it('ignores an unparseable --since', () => {
    expect(parseShadowArgs(['--since', 'not-a-date']).since).toBeUndefined();
  });
});

describe('runShadowReport', () => {
  it('reports "no data yet" and writes nothing when the stream is absent', () => {
    const fs = new MemoryFs();
    const logs: string[] = [];
    const result = runShadowReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(true);
    expect(result.lineCount).toBe(0);
    expect(result.jsonPath).toBeUndefined();
    expect(result.markdown).toContain('No data yet');
    expect(fs.files.size).toBe(0);
    expect(logs.some((line) => line.includes('no data yet'))).toBe(true);
  });

  it('builds the comparison and writes JSON + Markdown artifacts', () => {
    const fs = new MemoryFs();
    fs.files.set(join('data', POLICY_SHADOW_FILE_NAME), shadowJsonl());
    const logs: string[] = [];

    const result = runShadowReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(false);
    expect(result.jsonPath).toBe(join('data', 'reports', `shadow-${STAMP}.json`));
    expect(result.markdownPath).toBe(join('data', 'reports', `shadow-${STAMP}.md`));
    expect(result.metrics.utilityWouldSend).toBe(10);
    expect(result.metrics.scoreWouldSend).toBe(30);
    expect(result.metrics.agreement.utilityOnly).toBe(10);
    expect(result.metrics.agreement.scoreOnly).toBe(30);
    expect(result.verdict.enoughData).toBe(true);
    expect(result.verdict.intrusivenessNotWorse).toBe(true);

    const json = JSON.parse(fs.files.get(result.jsonPath as string) as string) as {
      generatedAt: number;
      verdict: { intrusivenessNotWorse: boolean };
      utilityWouldSend: number;
      declineReasons: Record<string, number>;
    };
    expect(json.generatedAt).toBe(NOW);
    expect(json.verdict.intrusivenessNotWorse).toBe(true);
    expect(json.utilityWouldSend).toBe(10);
    expect(json.declineReasons['better_moment_ahead']).toBe(24);
    expect(json.declineReasons['silence_below_threshold']).toBe(6);

    const markdown = fs.files.get(result.markdownPath as string) as string;
    expect(markdown).toContain('# Shadow policy comparison');
    expect(markdown).toContain('| Disagreement lines | 40 |');
    expect(markdown).toContain('## Agreement');
    expect(markdown).toContain('## By intent (utility)');
    expect(markdown).toContain('## By session');
    expect(markdown).toContain('Intrusiveness not worse: **yes**');
    // The report must not pretend to measure a response rate it cannot see.
    expect(markdown).toContain('cannot measure a');
    expect(markdown).not.toContain('Response rate');
  });

  it('tolerates a write failure and still returns the Markdown', () => {
    const fs = new MemoryFs();
    fs.files.set(join('data', POLICY_SHADOW_FILE_NAME), shadowJsonl());
    fs.failWrite = true;
    const logs: string[] = [];

    const result = runShadowReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(false);
    expect(result.jsonPath).toBeUndefined();
    expect(result.markdown).toContain('Disagreement lines');
    expect(logs.some((line) => line.includes('failed to write'))).toBe(true);
  });

  it('writes a no-verdict report when the stream is too small', () => {
    const fs = new MemoryFs();
    fs.files.set(
      join('data', POLICY_SHADOW_FILE_NAME),
      `${JSON.stringify({
        type: 'would-send',
        at: BASE,
        sessionId: 's1',
        intent: 'resume',
        utility: 0.7,
        threshold: 0.6,
        actualOutcome: 'hold',
      })}\n`,
    );

    const result = runShadowReport({ dataDir: 'data', fs, now: () => NOW, log: () => {} });

    expect(result.noData).toBe(false);
    expect(result.verdict.enoughData).toBe(false);
    expect(result.markdown).toContain('Not enough data for a verdict');
  });
});
