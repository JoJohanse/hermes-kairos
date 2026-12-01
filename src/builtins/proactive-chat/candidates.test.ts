/**
 * Tests for the candidate and open-loop stores (design doc §6.3.2).
 *
 * These stores are the memory the digest writes into and the policy reads from.
 * The properties that matter: a re-digest of the same conversation must not
 * double the list, a sent candidate must never be sent again, and every store
 * must round-trip through the snapshot shape without keeping expired work alive.
 */

import { describe, expect, it } from 'vitest';
import {
  CandidateStore,
  IntentSendLog,
  MAX_CANDIDATES_PER_SESSION,
  MAX_OPEN_LOOPS_PER_SESSION,
  OpenLoopStore,
} from './candidates.js';
import type { OpenLoop, OutreachCandidate } from './types.js';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function candidate(overrides: Partial<OutreachCandidate> = {}): OutreachCandidate {
  return {
    id: 'c1',
    sessionId: 's1',
    intent: 'followup',
    reason: 'draft promised',
    evidence: ['m1'],
    createdAt: NOW,
    notBefore: NOW,
    expireAt: NOW + 48 * HOUR,
    priority: 0.8,
    state: 'proposed',
    ...overrides,
  };
}

describe('CandidateStore', () => {
  it('adds proposals and selects the best', () => {
    const store = new CandidateStore();
    store.add('s1', [
      candidate({ id: 'a', reason: 'a', priority: 0.3 }),
      candidate({ id: 'b', reason: 'b', priority: 0.9 }),
    ]);
    expect(store.list('s1')).toHaveLength(2);
    expect(store.select('s1', {}, NOW)?.id).toBe('b');
    expect(store.hasSelectable('s1', NOW)).toBe(true);
  });

  it('does not double a proposal the same conversation re-produced', () => {
    const store = new CandidateStore();
    store.add('s1', [candidate()]);
    const added = store.add('s1', [candidate({ id: 'c2' })]);
    expect(added).toEqual([]);
    expect(store.list('s1')).toHaveLength(1);
  });

  it('marks a sent candidate and never selects it again', () => {
    const store = new CandidateStore();
    store.add('s1', [candidate()]);
    store.markSent('s1', 'c1');
    expect(store.select('s1', {}, NOW)).toBeUndefined();
    expect(store.list('s1')[0]?.state).toBe('sent');
  });

  it('resolves every sent candidate when an outcome lands', () => {
    const store = new CandidateStore();
    store.add('s1', [candidate({ id: 'a' }), candidate({ id: 'b', reason: 'another' })]);
    store.markSent('s1', 'a');
    store.markResolved('s1');
    expect(store.list('s1').map((c) => c.state)).toEqual(['resolved', 'proposed']);
  });

  it('parks on defer and wears down on silent', () => {
    const store = new CandidateStore();
    store.add('s1', [candidate()]);
    store.applyGateAnswer('s1', 'c1', 'defer', NOW, 15 * MINUTE);
    expect(store.get('s1', 'c1')?.state).toBe('deferred');
    expect(store.select('s1', {}, NOW)).toBeUndefined();
    expect(store.select('s1', {}, NOW + 15 * MINUTE)?.id).toBe('c1');

    for (let i = 0; i < 3; i += 1) store.applyGateAnswer('s1', 'c1', 'silent', NOW, 15 * MINUTE);
    expect(store.get('s1', 'c1')?.state).toBe('dropped');
    expect(store.select('s1', {}, NOW + DAY)).toBeUndefined();
  });

  it('prunes expired candidates but keeps a sent one until its outcome lands', () => {
    const store = new CandidateStore();
    store.add('s1', [
      candidate({ id: 'live' }),
      candidate({ id: 'expired', expireAt: NOW - MINUTE }),
    ]);
    store.markSent('s1', 'live');
    store.prune(NOW);
    // The expired proposal is gone; the sent one stays, because its resolution
    // is what retires it (and the reaction label needs it to know the intent).
    expect(store.list('s1').map((c) => c.id)).toEqual(['live']);

    store.markResolved('s1');
    store.prune(NOW);
    expect(store.sessions()).toEqual([]);
  });

  it('caps the list, dropping the lowest priority first', () => {
    const store = new CandidateStore();
    const many: OutreachCandidate[] = [];
    for (let i = 0; i < MAX_CANDIDATES_PER_SESSION + 5; i += 1) {
      many.push(candidate({ id: `c${i}`, reason: `r${i}`, priority: i / 100 }));
    }
    store.add('s1', many);
    expect(store.list('s1')).toHaveLength(MAX_CANDIDATES_PER_SESSION);
    // The five weakest fell off.
    expect(store.get('s1', 'c0')).toBeUndefined();
    expect(store.get('s1', 'c4')).toBeUndefined();
    expect(store.get('s1', 'c5')).toBeDefined();
  });

  it('round-trips through serialize/restore', () => {
    const store = new CandidateStore();
    store.add('s1', [candidate()]);
    const serialized = store.serialize('s1');
    expect(serialized).toHaveLength(1);

    const restored = new CandidateStore();
    restored.restore('s1', serialized);
    expect(restored.select('s1', {}, NOW)?.id).toBe('c1');
  });

  it('ignores a malformed restore payload', () => {
    const store = new CandidateStore();
    store.restore('s1', [{ id: 5 }]);
    store.restore('s1', 'not an array');
    expect(store.list('s1')).toEqual([]);
  });
});

describe('OpenLoopStore', () => {
  it('replaces the session view rather than appending to it', () => {
    const store = new OpenLoopStore();
    const loop = (summary: string): OpenLoop => ({
      kind: 'promise',
      summary,
      evidence: ['m1'],
    });
    store.replace('s1', [loop('a'), loop('b')]);
    store.replace('s1', [loop('b')]);
    expect(store.list('s1').map((l) => l.summary)).toEqual(['b']);
  });

  it('dedupes identical loops and caps the list', () => {
    const store = new OpenLoopStore();
    const loops: OpenLoop[] = [];
    for (let i = 0; i < MAX_OPEN_LOOPS_PER_SESSION + 4; i += 1) {
      loops.push({ kind: 'plan', summary: `p${i}`, evidence: ['m1'] });
    }
    store.replace('s1', [...loops, ...loops]);
    expect(store.list('s1')).toHaveLength(MAX_OPEN_LOOPS_PER_SESSION);
  });

  it('prunes a loop past its deadline', () => {
    const store = new OpenLoopStore();
    store.replace('s1', [
      { kind: 'promise', summary: 'soon', evidence: ['m1'], deadlineAt: NOW + HOUR },
      { kind: 'plan', summary: 'never', evidence: ['m1'], deadlineAt: NOW - HOUR },
    ]);
    store.prune(NOW);
    expect(store.list('s1').map((l) => l.summary)).toEqual(['soon']);
  });

  it('round-trips through serialize/restore', () => {
    const store = new OpenLoopStore();
    store.replace('s1', [{ kind: 'question', summary: 'q', evidence: ['m2'] }]);
    const restored = new OpenLoopStore();
    restored.restore('s1', store.serialize('s1'));
    expect(restored.list('s1')).toEqual(store.list('s1'));
  });
});

describe('IntentSendLog', () => {
  it('counts per intent over a day and a week', () => {
    const log = new IntentSendLog();
    log.record('s1', 'followup', NOW - 2 * HOUR);
    log.record('s1', 'followup', NOW - 3 * DAY);
    log.record('s1', 'care', NOW - HOUR);
    expect(log.counts('s1', 'followup', NOW)).toEqual({ today: 1, week: 2 });
    expect(log.counts('s1', 'care', NOW)).toEqual({ today: 1, week: 1 });
    expect(log.counts('s1', 'share', NOW)).toEqual({ today: 0, week: 0 });
  });

  it('forgets a send once it leaves the week', () => {
    const log = new IntentSendLog();
    log.record('s1', 'followup', NOW - 8 * DAY);
    expect(log.counts('s1', 'followup', NOW)).toEqual({ today: 0, week: 0 });
  });

  it('round-trips through serialize/restore and drops stale and malformed rows', () => {
    const log = new IntentSendLog();
    log.record('s1', 'followup', NOW - HOUR);
    const serialized = log.serialize('s1', NOW);

    const restored = new IntentSendLog();
    restored.restore('s1', serialized, NOW);
    expect(restored.counts('s1', 'followup', NOW)).toEqual({ today: 1, week: 1 });

    restored.restore('s2', [{ at: NOW - 8 * DAY, intent: 'followup' }, { at: 'x' }], NOW);
    expect(restored.counts('s2', 'followup', NOW)).toEqual({ today: 0, week: 0 });
  });
});
