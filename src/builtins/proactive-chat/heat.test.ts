/**
 * Tests for cross-session heat (design doc §6.4.4).
 *
 * The busy guard is a *hard silence*, so the property that matters is that it
 * cannot be out-voted: `heat = 0` must come out as `user_busy`, never as a low
 * utility that some other factor could compensate. The boundary bonus is the
 * opposite: a soft multiplier that only fires when the user is not busy.
 */

import { describe, expect, it } from 'vitest';
import {
  ActivityWindow,
  BOUNDARY_BONUS,
  BOUNDARY_WINDOW_MS,
  BUSY_MESSAGE_THRESHOLD,
  BUSY_WINDOW_MS,
  readHeat,
  type OtherSessionActivity,
} from './heat.js';

const MINUTE = 60_000;
const NOW = 1_700_000_000_000;

function others(
  entries: Record<string, Partial<OtherSessionActivity>>,
): Map<string, OtherSessionActivity> {
  const map = new Map<string, OtherSessionActivity>();
  for (const [sessionId, value] of Object.entries(entries)) {
    map.set(sessionId, { userMessages: value.userMessages ?? [], turnEnds: value.turnEnds ?? [] });
  }
  return map;
}

describe('the busy guard', () => {
  it('is neutral with no other-session activity', () => {
    expect(readHeat('self', others({}), NOW)).toMatchObject({ heat: 1, reason: 'neutral' });
  });

  it('goes to zero once another session has enough recent messages', () => {
    const map = others({
      other: { userMessages: [NOW - 5 * MINUTE, NOW - 3 * MINUTE] },
    });
    expect(readHeat('self', map, NOW)).toMatchObject({
      heat: 0,
      reason: 'busy',
      busyMessages: BUSY_MESSAGE_THRESHOLD,
    });
  });

  it('ignores a single message', () => {
    const map = others({ other: { userMessages: [NOW - MINUTE] } });
    expect(readHeat('self', map, NOW).heat).toBe(1);
  });

  it('ignores messages older than the window', () => {
    const map = others({
      other: {
        userMessages: [NOW - BUSY_WINDOW_MS - MINUTE, NOW - BUSY_WINDOW_MS - 2 * MINUTE],
      },
    });
    expect(readHeat('self', map, NOW).heat).toBe(1);
  });

  it('counts messages across several other sessions', () => {
    const map = others({
      a: { userMessages: [NOW - MINUTE] },
      b: { userMessages: [NOW - 2 * MINUTE] },
    });
    expect(readHeat('self', map, NOW)).toMatchObject({ heat: 0, reason: 'busy' });
  });

  it('never counts the session being judged', () => {
    // Talking to us here is `recent_activity`'s job; counting it here would make
    // any follow-up to a live conversation impossible.
    const map = others({ self: { userMessages: [NOW - MINUTE, NOW - 2 * MINUTE] } });
    expect(readHeat('self', map, NOW).heat).toBe(1);
  });

  it('counts a stamp a few seconds ahead, but not one far in the future', () => {
    // The stamper and the tick read the clock separately, so a message can carry a
    // stamp milliseconds ahead of `now`. Dropping those silently lost the newest
    // messages — exactly what the busy guard is about — so small skew is clamped.
    const slight = others({ other: { userMessages: [NOW + 2_000, NOW + 1_000] } });
    expect(readHeat('self', slight, NOW)).toMatchObject({ heat: 0, reason: 'busy' });

    // Far ahead is not skew; it tells us nothing about right now.
    const far = others({ other: { userMessages: [NOW + 30 * MINUTE, NOW + 31 * MINUTE] } });
    expect(readHeat('self', far, NOW).heat).toBe(1);
  });
});

describe('the boundary bonus', () => {
  it('applies just after another session finishes a turn', () => {
    const map = others({ other: { turnEnds: [NOW - 5 * MINUTE] } });
    expect(readHeat('self', map, NOW)).toMatchObject({ heat: BOUNDARY_BONUS, reason: 'boundary' });
  });

  it('expires after its window', () => {
    const map = others({ other: { turnEnds: [NOW - BOUNDARY_WINDOW_MS - MINUTE] } });
    expect(readHeat('self', map, NOW).heat).toBe(1);
  });

  it('never applies to the session being judged', () => {
    const map = others({ self: { turnEnds: [NOW - MINUTE] } });
    expect(readHeat('self', map, NOW).heat).toBe(1);
  });

  it('loses to the busy guard: a busy user is busy', () => {
    const map = others({
      other: {
        userMessages: [NOW - MINUTE, NOW - 2 * MINUTE],
        turnEnds: [NOW - 3 * MINUTE],
      },
    });
    expect(readHeat('self', map, NOW)).toMatchObject({ heat: 0, reason: 'busy' });
  });
});

describe('configurable thresholds', () => {
  it('honours an overridden busy threshold', () => {
    const map = others({ other: { userMessages: [NOW - MINUTE] } });
    expect(readHeat('self', map, NOW, { busyMessageThreshold: 1 }).heat).toBe(0);
  });
});

describe('ActivityWindow', () => {
  it('records and reports other sessions', () => {
    const window = new ActivityWindow();
    window.noteUserMessage('a', NOW - MINUTE);
    window.noteTurnEnd('b', NOW - 2 * MINUTE);
    const snapshot = window.snapshot(NOW);
    expect(snapshot.get('a')?.userMessages).toEqual([NOW - MINUTE]);
    expect(snapshot.get('b')?.turnEnds).toEqual([NOW - 2 * MINUTE]);
  });

  it('prunes entries once they leave the retained window', () => {
    const window = new ActivityWindow();
    window.noteUserMessage('a', NOW - 60 * MINUTE);
    expect(window.snapshot(NOW).size).toBe(0);
    expect(window.sessions()).toEqual([]);
  });

  it('feeds readHeat end to end', () => {
    const window = new ActivityWindow();
    window.noteUserMessage('a', NOW - MINUTE);
    window.noteUserMessage('a', NOW - 2 * MINUTE);
    expect(readHeat('self', window.snapshot(NOW), NOW).heat).toBe(0);
  });

  it('clears everything on clear()', () => {
    const window = new ActivityWindow();
    window.noteUserMessage('a', NOW);
    window.clear();
    expect(window.snapshot(NOW).size).toBe(0);
  });
});
