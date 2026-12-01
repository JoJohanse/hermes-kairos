/**
 * Tests for the `utility` sending policy (design doc §6.4.1, phase 1).
 *
 * Phase 1 has one intent (`resume`) and no rhythm/heat, so the properties that
 * matter are the ones the design doc names: zero spend when there is nothing to
 * send, "wait" when a better window is near, "send" when it is the best moment
 * available, a deterministic in-range jitter, and hard constraints that only
 * ever tighten.
 */

import { describe, expect, it } from 'vitest';
import type { ConversationClocks } from './clocks.js';
import { DEFAULT_PROACTIVE_CHAT, resolveProactiveChatConfig } from './config.js';
import { DEFAULT_TIME_WINDOWS } from './decision.js';
import {
  countSends,
  evaluateUtility,
  jitterMs,
  type UtilityInput,
  type UtilityPolicyConfig,
} from './policy-utility.js';
import { INITIAL_RECIPROCITY, type ReciprocityState, type SilenceThresholdConfig } from './reciprocity.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A UTC instant helper: 2026-11-02 (a Monday) at `hour:minute`, pinned for tests. */
function at(hour: number, minute = 0): number {
  return Date.UTC(2026, 10, 2, hour, minute, 0);
}

/** Silence config with the jitter switched off, so the arithmetic is exact. */
const NO_JITTER: UtilityPolicyConfig = { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 };

const SILENCE: SilenceThresholdConfig = {
  baseSilenceHours: 24,
  minSilenceHours: 4,
  maxSilenceHours: 168,
  maxUnanswered: 2,
};

/** A decision slice with a low threshold so the time window is what decides. */
function decision(overrides: Record<string, unknown> = {}) {
  return resolveProactiveChatConfig({
    timezone: { user: 'UTC' },
    decision: { sendThreshold: 0.6, timeWindows: [...DEFAULT_TIME_WINDOWS], ...overrides },
  }).decision;
}

function input(overrides: Partial<UtilityInput> = {}): UtilityInput {
  return {
    now: at(18, 30),
    clocks: {
      lastUserMessageAt: at(18, 30) - 30 * HOUR,
      lastAgentReplyAt: undefined,
      lastOutreachAt: undefined,
      lastActivityAt: at(18, 30) - 30 * HOUR,
    },
    reciprocity: INITIAL_RECIPROCITY,
    silence: SILENCE,
    utility: NO_JITTER,
    decision: decision(),
    timeZone: 'UTC',
    jitterSeed: 'session-1',
    sentThisHour: 0,
    sentToday: 0,
    ...overrides,
  };
}

/** A clocks object 24h+ absent, with the reply/outreach clocks cleared. */
function clocksAbsentSince(ts: number): ConversationClocks {
  return {
    lastUserMessageAt: ts,
    lastAgentReplyAt: undefined,
    lastOutreachAt: undefined,
    lastActivityAt: ts,
  };
}

describe('evaluateUtility: silence', () => {
  it('does nothing before the adaptive threshold is reached', () => {
    const verdict = evaluateUtility(
      input({ clocks: clocksAbsentSince(at(18, 30) - 6 * HOUR) }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('silence_below_threshold');
  });

  it('sends once the absence reaches the threshold, in a good window', () => {
    // 18:30 is inside the 18:00-22:00 window with fitness 1.
    const verdict = evaluateUtility(input());
    expect(verdict.kind).toBe('send');
    if (verdict.kind === 'send') {
      expect(verdict.intent).toBe('resume');
      expect(verdict.utility).toBeCloseTo(1, 5);
    }
  });

  it('waits when the current window is unusable but a better one is near', () => {
    // Two windows with a dead gap between them, and quiet hours pushed out of
    // the way so the gap (not a veto) is what the policy sees.
    const gaps = decision({
      timeWindows: [
        { startMinute: 12 * 60, endMinute: 13 * 60, fitness: 1 },
        { startMinute: 15 * 60, endMinute: 18 * 60, fitness: 1 },
      ],
      quietHours: { start: '00:00', end: '00:00' },
    });
    const verdict = evaluateUtility(input({ now: at(13, 30), decision: gaps }));
    expect(verdict.kind).toBe('wait');
    if (verdict.kind === 'wait') {
      expect(verdict.breakdown.lookaheadAt).toBe(at(15, 0));
    }
  });

  it('sends even at a weak moment when nothing better is within reach', () => {
    // 22:45 has fitness 0.5; with a 0.4 threshold that is enough, and the next
    // window (07:00) is far outside the 3h horizon.
    const verdict = evaluateUtility(input({ now: at(22, 45), decision: decision({ sendThreshold: 0.4 }) }));
    expect(verdict.kind).toBe('send');
    if (verdict.kind === 'send') expect(verdict.utility).toBeCloseTo(0.5, 5);
  });

  it('never sends above the threshold it cannot reach', () => {
    // No window's fitness reaches 1.5, so nothing can satisfy this threshold.
    const verdict = evaluateUtility(
      input({ decision: decision({ sendThreshold: 1.5 }), now: at(18, 30) }),
    );
    expect(verdict.kind).toBe('wait');
  });
});

describe('evaluateUtility: hard constraints only ever tighten', () => {
  it('returns none on a guardrail veto', () => {
    const verdict = evaluateUtility(
      input({ clocks: { ...clocksAbsentSince(at(18, 30) - 30 * HOUR), lastUserMessageAt: at(18, 29) } }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:recent_activity');
  });

  it('counts the reply as recent activity, so a just-finished turn blocks a greeting', () => {
    // The user spoke long ago, but the host answered them a minute ago.
    const verdict = evaluateUtility(
      input({
        clocks: {
          lastUserMessageAt: at(18, 30) - 30 * HOUR,
          lastAgentReplyAt: at(18, 29),
          lastOutreachAt: undefined,
          lastActivityAt: at(18, 29),
        },
      }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:recent_activity');
  });

  it('does NOT count our own outreach as recent activity', () => {
    // Only the outreach clock moved; that is cooldown's business, not activity's.
    const verdict = evaluateUtility(
      input({
        clocks: {
          lastUserMessageAt: at(18, 30) - 30 * HOUR,
          lastAgentReplyAt: undefined,
          lastOutreachAt: at(18, 29),
          lastActivityAt: at(18, 29),
        },
        decision: decision({ cooldownMinutes: 0 }),
      }),
    );
    expect(verdict.kind).toBe('send');
  });

  it('honours quiet hours in the user\'s zone', () => {
    // 23:45 UTC is inside the default 23:30-07:00 quiet window.
    const verdict = evaluateUtility(input({ now: at(23, 45) }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:quiet_hours');
  });

  it('stops for the hourly cap', () => {
    const verdict = evaluateUtility(input({ sentThisHour: 2 }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:hourly_cap');
  });

  it('stops for the daily cap', () => {
    const verdict = evaluateUtility(input({ sentToday: 8 }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:daily_cap');
  });
});

describe('evaluateUtility: reciprocity gates speech', () => {
  it('stops resume greetings once the streak reaches the limit', () => {
    const verdict = evaluateUtility(
      input({ reciprocity: { ...INITIAL_RECIPROCITY, unansweredStreak: 2 } }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('resume_exhausted');
  });

  it('stops while a negative label is still silencing the session', () => {
    const verdict = evaluateUtility(
      input({ reciprocity: { ...INITIAL_RECIPROCITY, mutedUntil: at(18, 30) + HOUR } }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('muted');
  });

  it('holds back while an earlier outreach is still unanswered', () => {
    // One greeting per silence episode until the previous one is resolved:
    // asking again before we know how the first landed is the behaviour D1
    // exists to prevent.
    const verdict = evaluateUtility(input({ openOutreach: true }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('outreach_pending');
  });

  it('an engaged user gets a shorter wait: the same absence sends earlier', () => {
    const engaged: ReciprocityState = {
      engageEwma: 0.95,
      unansweredStreak: 0,
      resolvedCount: 20,
      mutedUntil: null,
    };
    const absent8h = clocksAbsentSince(at(18, 30) - 8 * HOUR);
    // 8h is short of the cold-start 24h but well past the ~6h engaged threshold.
    expect(evaluateUtility(input({ clocks: absent8h })).kind).toBe('none');
    expect(evaluateUtility(input({ clocks: absent8h, reciprocity: engaged })).kind).toBe('send');
  });
});

describe('jitterMs', () => {
  it('is deterministic for the same seed and day', () => {
    expect(jitterMs('s1', at(18, 0), 20)).toBe(jitterMs('s1', at(18, 30), 20));
  });

  it('differs across seeds and across days', () => {
    const first = jitterMs('s1', at(18, 0), 20);
    const otherSeed = jitterMs('s2', at(18, 0), 20);
    const otherDay = jitterMs('s1', at(18, 0) + 24 * HOUR, 20);
    expect(new Set([first, otherSeed, otherDay]).size).toBeGreaterThan(1);
  });

  it('stays inside [0, jitterMinutes]', () => {
    for (let index = 0; index < 200; index += 1) {
      const delay = jitterMs(`s${index}`, at(18, 0), 20);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(20 * MINUTE);
    }
  });

  it('is zero when jitter is disabled', () => {
    expect(jitterMs('s1', at(18, 0), 0)).toBe(0);
  });

  it('delays an otherwise-eligible send, then lets it through', () => {
    // The delay is measured from the moment the threshold is crossed.
    const lastUser = at(18, 0) - 30 * HOUR;
    const crossedAt = lastUser + 24 * HOUR; // the 24h cold-start threshold
    const base = {
      clocks: clocksAbsentSince(lastUser),
      utility: { ...NO_JITTER, jitterMinutes: 20 },
    };
    const delay = jitterMs('session-1', crossedAt, 20);
    const beforeDelay = evaluateUtility(input({ ...base, now: crossedAt + delay - MINUTE }));
    expect(beforeDelay.kind).toBe('none');
    if (beforeDelay.kind === 'none') expect(beforeDelay.reason).toBe('jitter');
    const afterDelay = evaluateUtility(input({ ...base, now: crossedAt + delay }));
    expect(afterDelay.kind).not.toBe('none');
  });
});

describe('countSends', () => {
  it('counts the trailing hour and day', () => {
    const now = at(18, 0);
    expect(countSends([now - 30 * MINUTE, now - 2 * HOUR, now - 25 * HOUR], now)).toEqual({
      sentThisHour: 1,
      sentToday: 2,
    });
  });

  it('is empty for no sends', () => {
    expect(countSends([], at(18, 0))).toEqual({ sentThisHour: 0, sentToday: 0 });
  });
});

describe('the shipped defaults', () => {
  it('are the ones the design doc names', () => {
    expect(DEFAULT_PROACTIVE_CHAT.decision.policy).toBe('score');
    expect(DEFAULT_PROACTIVE_CHAT.decision.utility).toEqual({
      lookaheadMinutes: 180,
      margin: 0.05,
      jitterMinutes: 20,
    });
  });
});
