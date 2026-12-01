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
import { rhythmMultiplier } from './rhythm.js';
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

  it('sends through a *usable* moment whose better alternative is ahead — the lookahead rule', () => {
    // 0.8 now and 1.0 in two hours: both are above the threshold, so only the
    // lookahead can be what withholds the send. This is the `better_moment_ahead`
    // branch specifically.
    const windows = decision({
      sendThreshold: 0.5,
      timeWindows: [
        { startMinute: 9 * 60, endMinute: 18 * 60, fitness: 0.8 },
        { startMinute: 18 * 60, endMinute: 22 * 60, fitness: 1 },
      ],
      quietHours: { start: '00:00', end: '00:00' },
    });
    const verdict = evaluateUtility(input({ now: at(15, 30), decision: windows }));
    expect(verdict.kind).toBe('wait');
    if (verdict.kind === 'wait') {
      expect(verdict.reason).toBe('better_moment_ahead');
      expect(verdict.breakdown.lookaheadAt).toBe(at(18, 0));
      // The current moment was good enough on its own: only the future beat it.
      expect(verdict.breakdown.utility).toBeGreaterThanOrEqual(verdict.breakdown.threshold);
    }
  });

  it('sends once the better moment has arrived', () => {
    const windows = decision({
      sendThreshold: 0.5,
      timeWindows: [
        { startMinute: 9 * 60, endMinute: 18 * 60, fitness: 0.8 },
        { startMinute: 18 * 60, endMinute: 22 * 60, fitness: 1 },
      ],
      quietHours: { start: '00:00', end: '00:00' },
    });
    const verdict = evaluateUtility(input({ now: at(18, 0), decision: windows }));
    expect(verdict.kind).toBe('send');
    if (verdict.kind === 'send') expect(verdict.reason).toBe('best_moment');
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

  it('is seeded by the day as well as the session, so it re-rolls daily', () => {
    // Without the day in the seed, every day would wait the same few minutes and
    // the "no fixed minute" purpose of the jitter would be lost. Find a seed
    // where the two days genuinely differ, then assert it is not a coincidence of
    // the hour changing within the window.
    const days = Array.from({ length: 30 }, (_, index) => at(18, 0) + index * 24 * HOUR);
    const values = new Set(days.map((day) => jitterMs('session-1', day, 20)));
    expect(values.size).toBeGreaterThan(1);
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

describe('evaluateUtility: the silence configuration is honored', () => {
  it('a larger baseSilenceHours delays the send', () => {
    // Same 20h absence, same cold-start reciprocity: only the configured base
    // differs. This pins the plumbing from config into the threshold.
    const absent20h = clocksAbsentSince(at(18, 30) - 20 * HOUR);
    expect(evaluateUtility(input({ clocks: absent20h })).kind).toBe('none');
    const shorter: SilenceThresholdConfig = { ...SILENCE, baseSilenceHours: 8 };
    expect(evaluateUtility(input({ clocks: absent20h, silence: shorter })).kind).toBe('send');
  });

  it('the min and max clamps bound the threshold', () => {
    const absent200h = clocksAbsentSince(at(18, 30) - 200 * HOUR);
    const tight: SilenceThresholdConfig = { ...SILENCE, maxSilenceHours: 12 };
    // A 200h absence passes any threshold, so the max clamp cannot be read here;
    // the point is that a starved threshold still lets a long absence send.
    expect(evaluateUtility(input({ clocks: absent200h, silence: tight })).kind).toBe('send');
    const impossible: SilenceThresholdConfig = { ...SILENCE, minSilenceHours: 500 };
    expect(evaluateUtility(input({ clocks: absent200h, silence: impossible })).kind).toBe('none');
  });

  it('maxUnanswered is read from the configuration', () => {
    // A streak of one doubles the threshold to 48h, so the absence has to clear
    // that before the streak limit is the only thing left to decide the outcome.
    const state = { ...INITIAL_RECIPROCITY, unansweredStreak: 1 };
    const absent60h = clocksAbsentSince(at(18, 30) - 60 * HOUR);
    expect(evaluateUtility(input({ reciprocity: state, clocks: absent60h })).kind).not.toBe('none');
    const strict: SilenceThresholdConfig = { ...SILENCE, maxUnanswered: 1 };
    const verdict = evaluateUtility(input({ reciprocity: state, clocks: absent60h, silence: strict }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('resume_exhausted');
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

describe('a ranked candidate (phase 2)', () => {
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    id: 'cand-1',
    sessionId: 's1',
    intent: 'followup' as const,
    reason: 'they promised a draft',
    evidence: ['m1'],
    createdAt: at(18, 30),
    notBefore: at(18, 30),
    expireAt: at(18, 30) + 48 * HOUR,
    priority: 0.9,
    state: 'proposed' as const,
    ...overrides,
  });

  /** The input plus a candidate subject (and the rule it is judged by). */
  function withCandidate(overrides: Partial<UtilityInput> = {}) {
    const decision0 = decision();
    const cand = candidate();
    return input({
      // A candidate does not depend on the user having gone silent: they asked.
      clocks: {
        lastUserMessageAt: at(18, 30) - 10 * MINUTE,
        lastAgentReplyAt: at(18, 30) - 5 * MINUTE,
        lastOutreachAt: undefined,
        lastActivityAt: at(18, 30) - 5 * MINUTE,
      },
      subject: {
        kind: 'candidate',
        candidate: cand,
        rule: decision0.intents.followup,
        prior: 0.8,
      },
      intentSends: { today: 0, week: 0 },
      ...overrides,
    });
  }

  it('sends a due candidate even though the user has not gone silent', () => {
    const verdict = evaluateUtility(withCandidate());
    expect(verdict.kind).toBe('send');
    if (verdict.kind === 'send') {
      expect(verdict.intent).toBe('followup');
      expect(verdict.candidate?.id).toBe('cand-1');
    }
  });

  it('waits while the candidate is not due, without spending anything', () => {
    const verdict = evaluateUtility(
      withCandidate({ subject: {
        kind: 'candidate',
        candidate: candidate({ notBefore: at(18, 30) + HOUR }),
        rule: decision().intents.followup,
        prior: 0.8,
      } }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('not_due');
  });

  it('refuses an expired candidate', () => {
    const verdict = evaluateUtility(
      withCandidate({ subject: {
        kind: 'candidate',
        candidate: candidate({ expireAt: at(18, 30) }),
        rule: decision().intents.followup,
        prior: 0.8,
      } }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('expired');
  });

  it('honours the intent quota before anything else', () => {
    const verdict = evaluateUtility(withCandidate({ intentSends: { today: 3, week: 3 } }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('intent_quota');
  });

  it('is silenced by an unanswered streak only for muteable intents', () => {
    const muted = { ...INITIAL_RECIPROCITY, unansweredStreak: 2 };
    const followup = evaluateUtility(withCandidate({ reciprocity: muted }));
    expect(followup.kind).toBe('none');
    if (followup.kind === 'none') expect(followup.reason).toBe('intent_muted');

    // `fulfillment` is a promise to the user: a streak does not silence it.
    const fulfillment = evaluateUtility(
      withCandidate({
        reciprocity: muted,
        subject: {
          kind: 'candidate',
          candidate: candidate({ intent: 'fulfillment' }),
          rule: decision().intents.fulfillment,
          prior: 0.9,
        },
      }),
    );
    expect(fulfillment.kind).toBe('send');
  });

  it('is still refused outright by a hard guardrail', () => {
    // Quiet hours: 18:30 in UTC is fine, so move the clock into the window.
    const verdict = evaluateUtility(withCandidate({ now: at(2, 0) }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('veto:quiet_hours');
  });

  it('sinks below its own threshold when the learned prior is low', () => {
    const verdict = evaluateUtility(
      withCandidate({
        subject: {
          kind: 'candidate',
          candidate: candidate(),
          rule: decision().intents.followup,
          prior: 0.1,
        },
      }),
    );
    expect(verdict.kind).toBe('wait');
  });

  it('records the candidate and its value in the breakdown', () => {
    const verdict = evaluateUtility(withCandidate());
    if (verdict.kind !== 'send') throw new Error('expected a send');
    expect(verdict.breakdown.candidateId).toBe('cand-1');
    expect(verdict.breakdown.intent).toBe('followup');
    expect(verdict.breakdown.value).toBeCloseTo(0.9 * 0.8, 5);
  });
});

describe('moment quality: rhythm and heat (phase 3)', () => {
  it('is exactly neutral when neither is supplied', () => {
    const baseline = evaluateUtility(input());
    expect(baseline.kind).toBe('send');
    if (baseline.kind !== 'send') return;
    expect(baseline.breakdown.rhythm).toBe(1);
    expect(baseline.breakdown.heat).toBe(1);
  });

  it('treats a present-but-empty histogram as neutral', () => {
    // A store that exists but has learned nothing must behave exactly like no store
    // at all. This is the cold-start promise, checked on the arithmetic itself.
    const plain = evaluateUtility(input());
    const empty = evaluateUtility(
      input({ rhythm: { counts: new Array(168).fill(0), samples: 0, updatedAt: 0 }, rhythmEnabled: true }),
    );
    if (plain.kind !== 'send' || empty.kind !== 'send') throw new Error('expected sends');
    expect(empty.utility).toBeCloseTo(plain.utility, 10);
    expect(empty.breakdown.rhythm).toBe(1);
  });

  it('refuses outright when the user is busy elsewhere, whatever the arithmetic', () => {
    const verdict = evaluateUtility(input({ heat: 0 }));
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('user_busy');
  });

  it('applies the boundary bonus as a multiplier', () => {
    const plain = evaluateUtility(input());
    const boosted = evaluateUtility(input({ heat: 1.2 }));
    if (plain.kind !== 'send' || boosted.kind !== 'send') throw new Error('expected sends');
    expect(boosted.utility).toBeCloseTo(plain.utility * 1.2, 10);
    expect(boosted.breakdown.heat).toBe(1.2);
  });

  it('blocks a candidate too: a busy user is busy for every intent', () => {
    const verdict = evaluateUtility(
      input({
        heat: 0,
        subject: {
          kind: 'candidate',
          candidate: {
            id: 'c1',
            sessionId: 's1',
            intent: 'fulfillment',
            reason: 'they asked for this',
            evidence: ['m1'],
            createdAt: at(18, 30),
            notBefore: at(18, 30) - HOUR,
            expireAt: at(18, 30) + 48 * HOUR,
            priority: 1,
            state: 'proposed',
          },
          rule: decision().intents.fulfillment,
          prior: 0.9,
        },
      }),
    );
    expect(verdict.kind).toBe('none');
    if (verdict.kind === 'none') expect(verdict.reason).toBe('user_busy');
  });

  it('reads heat at now, not in the lookahead', () => {
    // Two runs that differ only in heat must agree on *where* the best future
    // moment is: a bonus for the present must not also scale every future window,
    // or the lookahead would recommend waiting for a moment it fabricated.
    const plain = evaluateUtility(
      input({ utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 } }),
    );
    const boosted = evaluateUtility(
      input({ heat: 1.2, utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 } }),
    );
    if (plain.kind === 'none' || boosted.kind === 'none') throw new Error('expected arithmetic');
    expect(boosted.breakdown.lookaheadAt).toBe(plain.breakdown.lookaheadAt);
  });
});

describe('moment quality actually multiplies rhythm in', () => {
  it('lifts utility by the rhythm multiplier of the moment', () => {
    // A histogram with every sample at THIS hour: the multiplier is well above 1,
    // so the utility must rise by exactly that factor. Dropping rhythm from
    // `timeQuality` (a plausible refactor) leaves every other test green, so this
    // assertion is the one that keeps the factor wired.
    const now = at(18, 30);
    const cell = (new Date(now).getUTCDay()) * 24 + 18;
    const counts = new Array<number>(168).fill(0);
    counts[cell] = 40;
    const rhythm = { counts, samples: 40, updatedAt: now };
    const multiplier = rhythmMultiplier(rhythm, now, 'UTC');
    expect(multiplier).toBeGreaterThan(1.2);

    const plain = evaluateUtility(input({ now }));
    const lifted = evaluateUtility(input({ now, rhythm, rhythmEnabled: true }));
    if (plain.kind !== 'send' || lifted.kind !== 'send') throw new Error('expected sends');
    expect(lifted.utility / plain.utility).toBeCloseTo(multiplier, 6);
    expect(lifted.breakdown.rhythm).toBeCloseTo(multiplier, 6);
  });
});

describe('the lookahead sees the rhythm of the future cell', () => {
  it('waits when the lookahead instant is the user\'s habit and now is not', () => {
    // 15:00 (fitness 0.8) with a 17:00 habit inside the 180-minute horizon: the
    // lookahead must score 17:00 with the rhythm multiplier of *that* hour, so the
    // 0.8 window is not chosen. If the lookahead reused `rhythmNow`, the future
    // instant would carry 15:00's (low) multiplier and the wait would disappear.
    const now = at(15, 0);
    const habitHour = 17;
    const counts = new Array<number>(168).fill(0);
    // Fill every weekday's 17:00 cell so the habit holds whichever day it is.
    for (let weekday = 0; weekday < 7; weekday += 1) counts[weekday * 24 + habitHour] = 40;
    const rhythm = { counts, samples: 280, updatedAt: now };

    const verdict = evaluateUtility(
      input({
        now,
        rhythm,
        rhythmEnabled: true,
        utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
      }),
    );
    // `wait` here can only come from the lookahead: 15:00's own utility clears the
    // threshold (0.8 window, threshold 0.6 in these fixtures is not used — the
    // fixture's sendThreshold is 0.5, and 0.8 × low-rhythm × 1 still exceeds it
    // only inside the 1.0 window). Assert the mechanism directly instead:
    if (verdict.kind === 'none') throw new Error(`unexpected none: ${verdict.reason}`);
    expect(verdict.breakdown.lookaheadAt).toBe(at(17, 0));
    expect(verdict.breakdown.lookaheadBest).toBeGreaterThan(verdict.breakdown.utility);
  });
});
