import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUTCOMES_KEEP_LINES,
  OUTCOMES_FILE_NAME,
  OutcomeTracker,
  OutcomesLog,
  pendingDeliveries,
  type DeliveredOutcomeEvent,
  type OutcomeEvent,
  type OutcomesSink,
  type ResolvedOutcomeEvent,
} from './outcomes.js';

/** In-memory filesystem implementing the injectable outcome surface. */
class MemoryFs {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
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
    this.files.set(path, `${this.files.get(path) ?? ''}${data}`);
  }
}

function delivered(
  sessionId: string,
  deliveredAt: number,
  overrides: Partial<DeliveredOutcomeEvent> = {},
): DeliveredOutcomeEvent {
  return {
    type: 'delivered',
    deliveredAt,
    sessionId,
    gateMode: 'jev',
    legacyOutcome: 'hold',
    ...overrides,
  };
}

function resolved(
  sessionId: string,
  refDeliveredAt: number,
  outcome: ResolvedOutcomeEvent['outcome'],
  resolvedAt: number,
): ResolvedOutcomeEvent {
  return {
    type: 'resolved',
    refDeliveredAt,
    sessionId,
    outcome,
    resolvedAt,
    latencyMs: resolvedAt - refDeliveredAt,
  };
}

/** Recording sink for tracker tests. */
class RecordingSink implements OutcomesSink {
  readonly events: OutcomeEvent[] = [];
  append(event: OutcomeEvent): void {
    this.events.push(event);
  }
}

const FILE = join('data', OUTCOMES_FILE_NAME);

describe('OutcomesLog', () => {
  it('appends one JSON line per event and reads them back', () => {
    const fs = new MemoryFs();
    const log = new OutcomesLog({ dataDir: 'data', fs });

    log.append(delivered('s1', 1_000));
    log.append(resolved('s1', 1_000, 'engaged', 2_000));

    expect(fs.dirs.has('data')).toBe(true);
    const lines = (fs.files.get(FILE) ?? '').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(log.read()).toEqual([
      delivered('s1', 1_000),
      resolved('s1', 1_000, 'engaged', 2_000),
    ]);
  });

  it('rotates an oversized file down to its newest lines', () => {
    const fs = new MemoryFs();
    const lineBytes = Buffer.byteLength(`${JSON.stringify(delivered('s1', 0))}\n`, 'utf8');
    const many = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify(delivered('s1', i)),
    ).join('\n') + '\n';
    fs.files.set(FILE, many);

    const log = new OutcomesLog({
      dataDir: 'data',
      fs,
      maxBytes: lineBytes * 4 + 10,
      keepLines: 3,
    });

    const kept = (fs.files.get(FILE) ?? '').trim().split('\n');
    expect(kept).toHaveLength(3);
    expect(JSON.parse(kept[0] as string)).toEqual(delivered('s1', 7));
    log.append(delivered('s1', 99));
    expect((fs.files.get(FILE) ?? '').trim().split('\n')).toHaveLength(4);
  });

  it('tolerates an append failure with one warning', () => {
    const fs = new MemoryFs();
    fs.failAppend = true;
    const warnings: string[] = [];
    const log = new OutcomesLog({
      dataDir: 'data',
      fs,
      onWarn: (message) => warnings.push(message),
    });

    expect(() => log.append(delivered('s1', 1))).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('failed to append');
  });

  it('retains 2000 lines by default, so a rotation keeps every unresolved delivery', () => {
    const fs = new MemoryFs();
    const many = Array.from({ length: 250 }, (_, i) => JSON.stringify(delivered('s1', i))).join('\n') + '\n';
    fs.files.set(FILE, many);
    const lineBytes = Buffer.byteLength(`${JSON.stringify(delivered('s1', 0))}\n`, 'utf8');

    // A threshold that forces rotation; the default (2000) retains all 250 lines.
    new OutcomesLog({ dataDir: 'data', fs, maxBytes: lineBytes });

    expect((fs.files.get(FILE) ?? '').trim().split('\n')).toHaveLength(250);
    expect(DEFAULT_OUTCOMES_KEEP_LINES).toBe(2000);
  });
});

describe('pendingDeliveries', () => {
  it('keeps deliveries without a matching resolution', () => {
    const events: OutcomeEvent[] = [
      delivered('s1', 100),
      delivered('s2', 200),
      resolved('s1', 100, 'engaged', 300),
    ];
    expect(pendingDeliveries(events)).toEqual([delivered('s2', 200)]);
  });

  it('does not let a stale resolution close a later delivery at the same ms', () => {
    const events: OutcomeEvent[] = [
      resolved('s1', 100, 'engaged', 150),
      delivered('s1', 100),
      delivered('s1', 500),
    ];
    // The `delivered 100` line is closed by the resolution; `500` stays pending.
    expect(pendingDeliveries(events)).toEqual([delivered('s1', 500)]);
  });
});

describe('OutcomeTracker', () => {
  it('records a delivery and reports it pending', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 0,
      emit: () => {},
    });

    tracker.recordDelivered(delivered('s1', 0));

    expect(tracker.pendingCount).toBe(1);
    expect(sink.events).toEqual([delivered('s1', 0)]);
  });

  it('resolves the earliest unresolved delivery for a session on a user message (FIFO)', () => {
    const sink = new RecordingSink();
    const emitted: unknown[] = [];
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 10_000,
      now: () => 5_000,
      emit: (payload) => emitted.push(payload),
    });
    tracker.recordDelivered(delivered('s1', 1_000));
    tracker.recordDelivered(delivered('s1', 3_000));
    tracker.recordDelivered(delivered('s2', 2_000));

    tracker.resolveOnUserMessage('s1');

    expect(sink.events[3]).toEqual(resolved('s1', 1_000, 'engaged', 5_000));
    expect(tracker.pendingCount).toBe(2);
    expect(emitted).toEqual([{ sessionId: 's1', outcome: 'engaged', latencyMs: 4_000 }]);
  });

  it('ignores a user message when the session has nothing pending', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 0,
      emit: () => {},
    });
    tracker.resolveOnUserMessage('ghost');
    expect(sink.events).toHaveLength(0);
    expect(tracker.pendingCount).toBe(0);
  });

  it('sweeps deliveries older than the window as ignored', () => {
    const sink = new RecordingSink();
    const emitted: unknown[] = [];
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 0,
      emit: (payload) => emitted.push(payload),
    });
    tracker.recordDelivered(delivered('s1', 0));
    tracker.recordDelivered(delivered('s1', 900));
    tracker.recordDelivered(delivered('s1', 1_100));

    const count = tracker.sweep(2_000);

    expect(count).toBe(2);
    // Exactly at the window edge (2_000 - 1_000 === window) is NOT resolved.
    expect(tracker.pendingCount).toBe(1);
    expect(sink.events.filter((event) => event.type === 'resolved')).toEqual([
      resolved('s1', 0, 'ignored', 2_000),
      resolved('s1', 900, 'ignored', 2_000),
    ]);
    expect(emitted).toHaveLength(2);
  });

  it('bounds the number of resolutions per sweep', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 0,
      emit: () => {},
      maxResolutionsPerSweep: 3,
    });
    for (let i = 0; i < 5; i += 1) tracker.recordDelivered(delivered('s1', i));

    expect(tracker.sweep(10_000)).toBe(3);
    expect(tracker.pendingCount).toBe(2);
    expect(tracker.sweep(10_000)).toBe(2);
    expect(tracker.pendingCount).toBe(0);
  });

  it('seeds pending deliveries from a replayed stream', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 0,
      emit: () => {},
      initialDelivered: [delivered('s1', 10)],
    });
    expect(tracker.pendingCount).toBe(1);
    tracker.sweep(10_000);
    expect(sink.events).toEqual([resolved('s1', 10, 'ignored', 10_000)]);
  });

  it('never auto-detects the reserved negative class', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 5_000,
      emit: () => {},
    });
    tracker.recordDelivered(delivered('s1', 0));
    tracker.resolveOnUserMessage('s1');
    tracker.sweep(10_000);
    expect(sink.events.some((event) => event.type === 'resolved' && event.outcome === 'negative')).toBe(
      false,
    );
  });
});

describe('OutcomeTracker: reaction annotation (phase 2)', () => {
  it('queues a resolved delivery for labelling and reports its intent back', () => {
    const sink = new RecordingSink();
    const seen: Array<{ reaction: string; intent: string; latencyMs: number }> = [];
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 2_000,
      emit: () => {},
      emitAnnotated: (payload) => seen.push(payload),
    });
    tracker.recordDelivered({ ...delivered('s1', 0), intent: 'followup' });
    tracker.resolveOnUserMessage('s1');

    expect(tracker.annotationTarget('s1')).toMatchObject({ intent: 'followup' });

    tracker.annotate('s1', 0, 'positive');
    expect(seen).toMatchObject([{ reaction: 'positive', intent: 'followup' }]);
    expect(sink.events.at(-1)).toMatchObject({
      type: 'annotated',
      sessionId: 's1',
      refDeliveredAt: 0,
      reaction: 'positive',
      at: 2_000,
    });
    // Closed: nothing is left waiting, and a retried digest cannot re-label it.
    expect(tracker.annotationTarget('s1')).toBeUndefined();
    tracker.annotate('s1', 0, 'negative');
    expect(seen).toHaveLength(1);
  });

  it('defaults the intent to resume for a phase-1 delivery with no intent', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 12_000,
      emit: () => {},
      emitAnnotated: () => {},
    });
    tracker.recordDelivered(delivered('s1', 0));
    tracker.sweep(12_000);
    expect(tracker.annotationTarget('s1')?.intent).toBe('resume');
  });

  it('does not queue a delivery it already saw annotated on disk', () => {
    const sink = new RecordingSink();
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: 1_000,
      now: () => 2_000,
      emit: () => {},
      initialAnnotated: [{ type: 'annotated', sessionId: 's1', refDeliveredAt: 0, reaction: 'neutral', at: 1 }],
    });
    tracker.recordDelivered(delivered('s1', 0));
    tracker.resolveOnUserMessage('s1');
    expect(tracker.annotationTarget('s1')).toBeUndefined();
  });
});
