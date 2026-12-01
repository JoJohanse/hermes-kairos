/**
 * Tests for the intent layer (design doc §6.3.1, §6.3.2, §6.3.5).
 *
 * Two properties matter most: ranking must be deterministic (the same candidates
 * always produce the same choice, so a sim baseline means something), and the
 * gate's refusals must actually wear a candidate down instead of letting it take
 * the gate's attention on every tick.
 */

import { describe, expect, it } from 'vitest';
import {
  applyDefer,
  applySilent,
  candidateSkipReason,
  candidateValue,
  candidateWindow,
  freshness,
  IntentPriorStore,
  intentMuted,
  intentQuotaAllows,
  isCandidateSelectable,
  MIN_FRESHNESS,
  OUTREACH_INTENTS,
  selectCandidate,
  SILENT_DROP_AFTER,
} from './intent.js';
import { DEFAULT_INTENTS } from './intent.js';
import type { OutreachCandidate } from './types.js';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function candidate(overrides: Partial<OutreachCandidate> = {}): OutreachCandidate {
  return {
    id: 'c1',
    sessionId: 's1',
    intent: 'followup',
    reason: 'they promised a draft',
    evidence: ['m1'],
    createdAt: NOW,
    notBefore: NOW,
    expireAt: NOW + 48 * HOUR,
    priority: 0.8,
    state: 'proposed',
    ...overrides,
  };
}

describe('freshness and value', () => {
  it('starts at 1 and never falls below the floor', () => {
    expect(freshness(candidate(), NOW)).toBe(1);
    expect(freshness(candidate(), NOW + 48 * HOUR)).toBeCloseTo(MIN_FRESHNESS, 5);
  });

  it('multiplies priority, prior and freshness', () => {
    const value = candidateValue(candidate({ priority: 0.5 }), 0.8, NOW);
    expect(value).toBeCloseTo(0.4, 5);
  });

  it('clamps a corrupt priority or prior into [0, 1]', () => {
    expect(candidateValue(candidate({ priority: 5 }), 2, NOW)).toBeCloseTo(1, 5);
    expect(candidateValue(candidate({ priority: -1 }), 0.8, NOW)).toBe(0);
  });

  it('returns 1 freshness for a window that cannot be interpolated', () => {
    expect(freshness(candidate({ notBefore: NOW, expireAt: NOW }), NOW)).toBe(1);
  });
});

describe('selectability', () => {
  it('requires the candidate to be due and unexpired', () => {
    const due = candidate({ notBefore: NOW + HOUR });
    expect(isCandidateSelectable(due, NOW)).toBe(false);
    expect(candidateSkipReason(due, NOW)).toBe('not_due');
    expect(isCandidateSelectable(due, NOW + HOUR)).toBe(true);

    const expired = candidate({ expireAt: NOW });
    expect(candidateSkipReason(expired, NOW)).toBe('expired');
  });

  it('re-arms a deferred candidate once deferUntil passes', () => {
    const parked = candidate({ state: 'deferred', deferUntil: NOW + 15 * MINUTE });
    expect(candidateSkipReason(parked, NOW)).toBe('parked');
    expect(isCandidateSelectable(parked, NOW + 15 * MINUTE)).toBe(true);
  });

  it('never selects a finished candidate', () => {
    for (const state of ['sent', 'resolved', 'dropped'] as const) {
      expect(candidateSkipReason(candidate({ state }), NOW)).toBe('finished');
      expect(isCandidateSelectable(candidate({ state }), NOW)).toBe(false);
    }
  });
});

describe('selectCandidate', () => {
  it('picks the highest value', () => {
    const low = candidate({ id: 'low', priority: 0.3 });
    const high = candidate({ id: 'high', priority: 0.9 });
    expect(selectCandidate([low, high], {}, NOW)?.id).toBe('high');
  });

  it('breaks a tie by the earlier deadline, then by id', () => {
    const early = candidate({ id: 'b', expireAt: NOW + 10 * HOUR });
    const late = candidate({ id: 'a', expireAt: NOW + 20 * HOUR });
    expect(selectCandidate([late, early], {}, NOW)?.id).toBe('b');

    const sameDeadlineB = candidate({ id: 'sb', expireAt: NOW + 10 * HOUR });
    const sameDeadlineA = candidate({ id: 'sa', expireAt: NOW + 10 * HOUR });
    expect(selectCandidate([sameDeadlineB, sameDeadlineA], {}, NOW)?.id).toBe('sa');
  });

  it('is independent of insertion order', () => {
    const list = [
      candidate({ id: 'x', priority: 0.4 }),
      candidate({ id: 'y', priority: 0.7 }),
      candidate({ id: 'z', priority: 0.7, expireAt: NOW + 24 * HOUR }),
    ];
    const forward = selectCandidate(list, {}, NOW)?.id;
    const backward = selectCandidate([...list].reverse(), {}, NOW)?.id;
    expect(forward).toBe(backward);
  });

  it('uses the learned prior for an intent', () => {
    const followup = candidate({ id: 'f', intent: 'followup', priority: 0.8 });
    const care = candidate({ id: 'c', intent: 'care', priority: 0.8 });
    // A prior the user has taught us to distrust sinks the follow-up.
    expect(selectCandidate([followup, care], { followup: 0.1, care: 1 }, NOW)?.id).toBe('c');
  });

  it('returns undefined when nothing is selectable', () => {
    expect(selectCandidate([], {}, NOW)).toBeUndefined();
    expect(selectCandidate([candidate({ notBefore: NOW + HOUR })], {}, NOW)).toBeUndefined();
  });
});

describe('gate answers', () => {
  it('parks a candidate at the gate interval on defer', () => {
    const next = applyDefer(candidate(), NOW, 15 * MINUTE);
    expect(next.state).toBe('deferred');
    expect(next.deferUntil).toBe(NOW + 15 * MINUTE);
  });

  it('quadruples the re-ask interval per silent refusal', () => {
    const first = applySilent(candidate(), NOW, 15 * MINUTE);
    expect(first?.silentCount).toBe(1);
    expect(first?.deferUntil).toBe(NOW + 15 * MINUTE);

    const second = applySilent({ ...first! }, NOW + HOUR, 15 * MINUTE);
    expect(second?.silentCount).toBe(2);
    expect(second?.deferUntil).toBe(NOW + HOUR + 60 * MINUTE);
  });

  it('drops the candidate on the third silent refusal', () => {
    let current: OutreachCandidate | undefined = candidate();
    for (let i = 1; i < SILENT_DROP_AFTER; i += 1) {
      current = applySilent(current!, NOW, 15 * MINUTE);
      expect(current).toBeDefined();
    }
    expect(applySilent(current!, NOW, 15 * MINUTE)).toBeUndefined();
  });
});

describe('muteability and quotas', () => {
  it('mutes a muteable intent at the unanswered limit but never fulfillment', () => {
    expect(intentMuted('followup', DEFAULT_INTENTS, 2, 2)).toBe(true);
    expect(intentMuted('fulfillment', DEFAULT_INTENTS, 9, 2)).toBe(false);
    expect(intentMuted('resume', DEFAULT_INTENTS, 2, 2)).toBe(true);
    expect(intentMuted('followup', DEFAULT_INTENTS, 1, 2)).toBe(false);
  });

  it('enforces a daily cap and a weekly cap', () => {
    expect(intentQuotaAllows(DEFAULT_INTENTS.followup, 3, 3)).toBe(false);
    expect(intentQuotaAllows(DEFAULT_INTENTS.followup, 2, 2)).toBe(true);
    expect(intentQuotaAllows(DEFAULT_INTENTS.share, 0, 2)).toBe(false);
    expect(intentQuotaAllows(DEFAULT_INTENTS.share, 0, 1)).toBe(true);
  });

  it('treats a cap of 0 as "no cap of this kind"', () => {
    expect(intentQuotaAllows(DEFAULT_INTENTS.fulfillment, 99, 99)).toBe(true);
  });
});

describe('candidateWindow', () => {
  it('never produces an expiry before notBefore', () => {
    const window = candidateWindow(NOW, DEFAULT_INTENTS.followup, 120, 1);
    expect(window.notBefore).toBe(NOW + 120 * MINUTE);
    expect(window.expireAt).toBeGreaterThan(window.notBefore);
  });
});

describe('IntentPriorStore', () => {
  it('returns the fallback until an outcome teaches it something', () => {
    const store = new IntentPriorStore();
    expect(store.get('s1', 'followup', 0.8)).toBe(0.8);
    expect(store.has('s1')).toBe(false);
  });

  it('moves the prior toward the target and keeps intents apart', () => {
    const store = new IntentPriorStore();
    store.update('s1', 'followup', 0, 0.8, 0.5);
    expect(store.get('s1', 'followup', 0.8)).toBeCloseTo(0.4, 5);
    expect(store.get('s1', 'care', 0.5)).toBe(0.5);
  });

  it('round-trips through serialize/restore', () => {
    const store = new IntentPriorStore();
    store.update('s1', 'followup', 1, 0.8, 0.5);
    const serialized = store.serialize('s1');
    expect(serialized).toBeDefined();

    const restored = new IntentPriorStore();
    restored.restore('s1', serialized);
    expect(restored.get('s1', 'followup', 0.8)).toBeCloseTo(store.get('s1', 'followup', 0.8), 8);
  });

  it('drops unknown intents and out-of-range values on restore', () => {
    const store = new IntentPriorStore();
    store.restore('s1', { followup: 5, gossip: 0.5, care: 'x' });
    expect(store.get('s1', 'followup', 0.8)).toBe(1);
    expect(store.all('s1')).toEqual({ followup: 1 });
  });
});

describe('the intent list', () => {
  it('is the design doc order and ends with the fallback', () => {
    expect(OUTREACH_INTENTS).toEqual(['followup', 'fulfillment', 'event', 'care', 'share', 'resume']);
  });
});
