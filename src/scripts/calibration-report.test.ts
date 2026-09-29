import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JEV_AUDIT_FILE_NAME } from '../builtins/proactive-chat/jev-audit.js';
import { OUTCOMES_FILE_NAME } from '../builtins/proactive-chat/outcomes.js';
import {
  parseCalibrationArgs,
  runCalibrationReport,
  type CalibrationReportFs,
} from './calibration-report.js';

/** In-memory filesystem implementing the report surface. */
class MemoryFs implements CalibrationReportFs {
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

function auditJsonl(): string {
  return [
    JSON.stringify({
      ts: 1_000,
      sessionId: 's1',
      answers: { gate: { type: 'choice', choice: 'initiate', probabilities: { initiate: 0.9 } } },
      provider: 'jev',
      usage: { inputTokens: 12, outputTokens: 3 },
      tickUsage: {
        gate: { inputTokens: 12, outputTokens: 3 },
        assessment: { inputTokens: 4, outputTokens: 1 },
      },
    }),
    JSON.stringify({
      ts: 2_000,
      sessionId: 's2',
      answers: { gate: { type: 'choice', choice: 'initiate', probabilities: { initiate: 0.1 } } },
      provider: 'jev',
    }),
  ].join('\n') + '\n';
}

function outcomesJsonl(): string {
  return [
    JSON.stringify({ type: 'delivered', deliveredAt: 1_000, sessionId: 's1', gateMode: 'jev' }),
    JSON.stringify({ type: 'resolved', refDeliveredAt: 1_000, sessionId: 's1', outcome: 'engaged' }),
    JSON.stringify({ type: 'delivered', deliveredAt: 2_000, sessionId: 's2', gateMode: 'jev' }),
    JSON.stringify({ type: 'resolved', refDeliveredAt: 2_000, sessionId: 's2', outcome: 'ignored' }),
  ].join('\n') + '\n';
}

describe('parseCalibrationArgs', () => {
  it('defaults the data dir and reads --data-dir', () => {
    expect(parseCalibrationArgs([])).toEqual({ dataDir: '.hermes-data' });
    expect(parseCalibrationArgs(['--data-dir', '/tmp/x'])).toEqual({ dataDir: '/tmp/x' });
    expect(parseCalibrationArgs(['--data-dir=/tmp/y'])).toEqual({ dataDir: '/tmp/y' });
  });
});

describe('runCalibrationReport', () => {
  it('reports "no data yet" and writes nothing when both streams are absent', () => {
    const fs = new MemoryFs();
    const logs: string[] = [];
    const result = runCalibrationReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(true);
    expect(result.auditCount).toBe(0);
    expect(result.outcomeCount).toBe(0);
    expect(result.jsonPath).toBeUndefined();
    expect(result.markdown).toContain('No data yet');
    expect(fs.files.size).toBe(0);
    expect(logs.some((line) => line.includes('no data yet'))).toBe(true);
  });

  it('builds the metrics and writes JSON + Markdown artifacts', () => {
    const fs = new MemoryFs();
    fs.files.set(join('data', JEV_AUDIT_FILE_NAME), auditJsonl());
    fs.files.set(join('data', OUTCOMES_FILE_NAME), outcomesJsonl());
    const logs: string[] = [];

    const result = runCalibrationReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(false);
    expect(result.auditCount).toBe(2);
    expect(result.outcomeCount).toBe(4);
    expect(result.jsonPath).toBe(join('data', 'reports', `calibration-${STAMP}.json`));
    expect(result.markdownPath).toBe(join('data', 'reports', `calibration-${STAMP}.md`));
    expect(fs.dirs.has(join('data', 'reports'))).toBe(true);

    const json = JSON.parse(fs.files.get(result.jsonPath as string) as string) as {
      generatedAt: number;
      ece: number;
      brier: number;
      coverage: number;
      tokenUsage: { inputTokens: number; outputTokens: number };
      byGateMode: { score: number; jev: number; llm: number };
      cost: {
        byMode: Record<
          string,
          { gateCalls: number; gateTokens: number; otherTokens: number; deliveries: number }
        >;
        gateTokens: number;
        otherTokens: number;
        gateShare: number;
      };
    };
    expect(json.generatedAt).toBe(NOW);
    expect(json.ece).toBeCloseTo(0.1, 10);
    expect(json.brier).toBeCloseTo(0.01, 10);
    expect(json.coverage).toBe(1);
    expect(json.tokenUsage).toEqual({ inputTokens: 12, outputTokens: 3 });
    expect(json.byGateMode.jev).toBe(2);
    expect(json.cost.byMode['jev']).toEqual({
      gateCalls: 2,
      gateTokens: 15,
      otherTokens: 5,
      deliveries: 2,
    });
    expect(json.cost.gateTokens).toBe(15);
    expect(json.cost.otherTokens).toBe(5);
    expect(json.cost.gateShare).toBeCloseTo(0.75, 10);

    const markdown = fs.files.get(result.markdownPath as string) as string;
    expect(markdown).toContain('# KairosGate calibration report');
    expect(markdown).toContain('| ECE | 0.1000 |');
    expect(markdown).toContain('## Reliability (5 bins)');
    expect(markdown).toContain('## By gate mode');
    expect(markdown).toContain('## Cost by mode');
    expect(markdown).toContain('| jev | 2 | 15 | 5 | 2 |');
    expect(markdown).toContain('Gate share (gate / total tokens): 0.7500');
    expect(markdown).toContain('Input tokens: 12');
  });

  it('tolerates a write failure and still returns the Markdown', () => {
    const fs = new MemoryFs();
    fs.files.set(join('data', JEV_AUDIT_FILE_NAME), auditJsonl());
    fs.files.set(join('data', OUTCOMES_FILE_NAME), outcomesJsonl());
    fs.failWrite = true;
    const logs: string[] = [];

    const result = runCalibrationReport({ dataDir: 'data', fs, now: () => NOW, log: (m) => logs.push(m) });

    expect(result.noData).toBe(false);
    expect(result.jsonPath).toBeUndefined();
    expect(result.markdown).toContain('ECE');
    expect(logs.some((line) => line.includes('failed to write'))).toBe(true);
  });
});
