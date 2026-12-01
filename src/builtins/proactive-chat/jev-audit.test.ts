import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JEV_AUDIT_KEEP_LINES,
  DEFAULT_JEV_AUDIT_MAX_BYTES,
  JEV_AUDIT_FILE_NAME,
  JevAuditLog,
  type JevAuditEntry,
  type JevAuditFs,
} from './jev-audit.js';

/** In-memory filesystem implementing the injectable audit surface. */
class MemoryAuditFs implements JevAuditFs {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  appendCount = 0;
  failAppend = false;

  exists(path: string): boolean {
    return this.files.has(path);
  }

  readFile(path: string): string {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`ENOENT: ${path}`);
    return data;
  }

  writeFile(path: string, data: string): void {
    this.files.set(path, data);
  }

  rename(from: string, to: string): void {
    const data = this.files.get(from);
    if (data === undefined) throw new Error(`ENOENT: ${from}`);
    this.files.delete(from);
    this.files.set(to, data);
  }

  mkdir(path: string): void {
    this.dirs.add(path);
  }

  appendFile(path: string, data: string): void {
    if (this.failAppend) throw new Error('disk full');
    this.appendCount += 1;
    this.files.set(path, `${this.files.get(path) ?? ''}${data}`);
  }
}

function entry(n: number): JevAuditEntry {
  return {
    ts: n,
    sessionId: `s${n}`,
    state: { n },
    questions: ['gate'],
    answers: { gate: { type: 'choice', choice: 'silent', probabilities: {}, confidence: 1 } },
    mappedOutcome: 'skip',
    legacyOutcome: 'hold',
    score: 0.5,
    breakdown: { intensity: 0.5, timeFitness: 1, silenceFactor: 1, frequencyLimit: 1 },
  };
}

const FILE = join('data', JEV_AUDIT_FILE_NAME);

describe('JevAuditLog', () => {
  it('appends one JSON line per entry, creating the directory lazily', () => {
    const fs = new MemoryAuditFs();
    const log = new JevAuditLog({ dataDir: 'data', fs });

    log.append(entry(1));
    log.append(entry(2));

    expect(fs.dirs.has('data')).toBe(true);
    const lines = (fs.files.get(FILE) ?? '').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toEqual(entry(1));
    expect(JSON.parse(lines[1] as string)).toEqual(entry(2));
  });

  it('rotates an oversized file on startup, keeping only the last lines', () => {
    const fs = new MemoryAuditFs();
    const lineBytes = Buffer.byteLength(`${JSON.stringify(entry(0))}\n`, 'utf8');
    const many = Array.from({ length: 10 }, (_, i) => JSON.stringify(entry(i))).join('\n') + '\n';
    fs.files.set(FILE, many);

    // Threshold above four retained lines but below the ten original lines, so
    // startup rotates and a following append still fits.
    const log = new JevAuditLog({ dataDir: 'data', fs, maxBytes: lineBytes * 4 + 10, keepLines: 3 });

    const kept = (fs.files.get(FILE) ?? '').trim().split('\n');
    expect(kept).toHaveLength(3);
    expect(JSON.parse(kept[0] as string)).toEqual(entry(7));
    expect(JSON.parse(kept[2] as string)).toEqual(entry(9));
    expect(fs.files.has(`${FILE}.tmp`)).toBe(false);

    log.append(entry(99));
    expect((fs.files.get(FILE) ?? '').trim().split('\n')).toHaveLength(4);
  });

  it('rotates in place once an append crosses the threshold', () => {
    const fs = new MemoryAuditFs();
    const lineBytes = Buffer.byteLength(`${JSON.stringify(entry(0))}\n`, 'utf8');
    const log = new JevAuditLog({ dataDir: 'data', fs, maxBytes: lineBytes + 10, keepLines: 2 });

    log.append(entry(1));
    expect((fs.files.get(FILE) ?? '').trim().split('\n')).toHaveLength(1);

    // The second append crosses the threshold and rotates immediately,
    // retaining only the newest `keepLines` lines.
    log.append(entry(2));
    log.append(entry(3));
    const kept = (fs.files.get(FILE) ?? '').trim().split('\n');
    expect(kept).toHaveLength(2);
    expect(JSON.parse(kept[0] as string)).toEqual(entry(2));
    expect(JSON.parse(kept[1] as string)).toEqual(entry(3));
    expect(fs.files.has(`${FILE}.tmp`)).toBe(false);
  });

  it('leaves a small file untouched on startup', () => {
    const fs = new MemoryAuditFs();
    const original = JSON.stringify(entry(0)) + '\n';
    fs.files.set(FILE, original);

    new JevAuditLog({ dataDir: 'data', fs, maxBytes: 1024 });

    expect(fs.files.get(FILE)).toBe(original);
  });

  it('retains its default 2000 lines: the byte cap leaves room for them', () => {
    // Rotation keeps the last `keepLines` lines of a file that grew past
    // `maxBytes`. If a full set of retained lines were itself over the cap, every
    // later append would re-cross it and rewrite the whole file each time.
    expect(DEFAULT_JEV_AUDIT_KEEP_LINES).toBe(2000);
    expect(DEFAULT_JEV_AUDIT_MAX_BYTES / DEFAULT_JEV_AUDIT_KEEP_LINES).toBeGreaterThanOrEqual(2048);

    const fs = new MemoryAuditFs();
    let rewrites = 0;
    const rename = fs.rename.bind(fs);
    fs.rename = (from, to) => {
      rewrites += 1;
      rename(from, to);
    };
    const log = new JevAuditLog({ dataDir: 'data', fs }); // defaults only
    // About 1.2 KiB a line: bigger than a real one, so the run stays honest.
    const padded = (n: number): JevAuditEntry => ({ ...entry(n), state: { n, pad: 'x'.repeat(1000) } });
    const total = 3700;
    for (let n = 0; n < total; n += 1) log.append(padded(n));

    // One rotation, and the hundreds of appends after it stayed under the cap.
    expect(rewrites).toBe(1);
    const stamps = fs
      .readFile(FILE)
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as JevAuditEntry).ts);
    expect(stamps).toHaveLength(total - stamps[0]!); // a contiguous tail, oldest first
    expect(stamps[stamps.length - 1]).toBe(total - 1);
    expect(stamps.length).toBeGreaterThanOrEqual(DEFAULT_JEV_AUDIT_KEEP_LINES);
    expect(stamps.length).toBeLessThan(total);
  });

  it('tolerates an append failure and reports it once', () => {
    const fs = new MemoryAuditFs();
    fs.failAppend = true;
    const warnings: string[] = [];
    const log = new JevAuditLog({
      dataDir: 'data',
      fs,
      onWarn: (message) => warnings.push(message),
    });

    expect(() => log.append(entry(1))).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('failed to append');
  });

  it('tolerates a rotation failure and reports it once', () => {
    const fs = new MemoryAuditFs();
    fs.files.set(FILE, `{"a":1}\n{"a":2}\n`);
    const originalRead = fs.readFile.bind(fs);
    fs.readFile = () => {
      throw new Error('io error');
    };
    const warnings: string[] = [];

    expect(
      () => new JevAuditLog({ dataDir: 'data', fs, maxBytes: 1, onWarn: (m) => warnings.push(m) }),
    ).not.toThrow();
    expect(warnings[0]).toContain('failed to rotate');
    // Sanity: the original reader still works.
    fs.readFile = originalRead;
    expect(fs.readFile(FILE)).toContain('{"a":1}');
  });
});
