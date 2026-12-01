/**
 * Tests for the three clocks (design doc §6.2.1).
 *
 * The point of the module is the *distinction* between the clocks, so most cases
 * are "this message moved one clock and not the other".
 */

import { describe, expect, it } from 'vitest';
import type { Message, Session } from '../../core/types.js';
import { readClocks, userAbsenceMs, userSideActivityAt } from './clocks.js';

let sequence = 0;
function message(role: Message['role'], timestamp: number, origin?: Message['metadata']): Message {
  sequence += 1;
  return {
    id: `m${sequence}`,
    sessionId: 's1',
    role,
    content: 'x',
    timestamp,
    ...(origin === undefined ? {} : { metadata: origin }),
  };
}

function session(messages: Message[], lastActivityAt = 0): Session {
  return { id: 's1', createdAt: 0, lastActivityAt, messages, metadata: {} };
}

describe('readClocks', () => {
  it('reads the last user message and the last non-outreach agent message', () => {
    const clocks = readClocks(
      session([
        message('user', 100),
        message('agent', 200, { origin: 'reply' }),
        message('user', 300),
        message('agent', 400, { origin: 'outreach' }),
        message('agent', 500, { origin: 'outreach' }),
      ]),
      400,
    );
    expect(clocks.lastUserMessageAt).toBe(300);
    expect(clocks.lastAgentReplyAt).toBe(200);
    expect(clocks.lastOutreachAt).toBe(400);
  });

  it('treats an agent message with no provenance as a reply', () => {
    // A host that does not report origins still ends turns; those must count as
    // the user having been served, or the grace period would never apply.
    const clocks = readClocks(session([message('user', 100), message('agent', 200)]), undefined);
    expect(clocks.lastAgentReplyAt).toBe(200);
  });

  it('never counts an outreach turn as a reply', () => {
    const clocks = readClocks(
      session([message('user', 100), message('agent', 900, { origin: 'outreach' })]),
      900,
    );
    expect(clocks.lastAgentReplyAt).toBeUndefined();
    expect(clocks.lastOutreachAt).toBe(900);
  });

  it('is empty for a session with no messages, keeping lastActivityAt as the score policy sees it', () => {
    const clocks = readClocks(session([], 1234), undefined);
    expect(clocks).toEqual({
      lastUserMessageAt: undefined,
      lastAgentReplyAt: undefined,
      lastOutreachAt: undefined,
      lastActivityAt: 1234,
    });
  });

  it('reads the newest of each role, not the first', () => {
    const clocks = readClocks(
      session([
        message('user', 10),
        message('user', 20),
        message('agent', 30, { origin: 'reply' }),
        message('agent', 40, { origin: 'reply' }),
      ]),
      undefined,
    );
    expect(clocks.lastUserMessageAt).toBe(20);
    expect(clocks.lastAgentReplyAt).toBe(40);
  });
});

describe('userSideActivityAt', () => {
  it('is the newer of the user message and the reply', () => {
    expect(
      userSideActivityAt({
        lastUserMessageAt: 100,
        lastAgentReplyAt: 200,
        lastOutreachAt: 900,
        lastActivityAt: 900,
      }),
    ).toBe(200);
    expect(
      userSideActivityAt({
        lastUserMessageAt: 300,
        lastAgentReplyAt: 200,
        lastOutreachAt: 900,
        lastActivityAt: 900,
      }),
    ).toBe(300);
  });

  it('ignores the outreach clock entirely', () => {
    // This is the whole point: an outreach must not look like recent activity.
    expect(
      userSideActivityAt({
        lastUserMessageAt: 100,
        lastAgentReplyAt: undefined,
        lastOutreachAt: 99_999,
        lastActivityAt: 99_999,
      }),
    ).toBe(100);
  });

  it('is undefined when neither side has spoken', () => {
    expect(
      userSideActivityAt({
        lastUserMessageAt: undefined,
        lastAgentReplyAt: undefined,
        lastOutreachAt: 5,
        lastActivityAt: 5,
      }),
    ).toBeUndefined();
  });
});

describe('userAbsenceMs', () => {
  it('measures from the user message only', () => {
    const clocks = {
      lastUserMessageAt: 1_000,
      lastAgentReplyAt: 5_000,
      lastOutreachAt: 9_000,
      lastActivityAt: 9_000,
    };
    expect(userAbsenceMs(clocks, 11_000)).toBe(10_000);
  });

  it('is infinite when the user never spoke', () => {
    expect(
      userAbsenceMs(
        {
          lastUserMessageAt: undefined,
          lastAgentReplyAt: 5_000,
          lastOutreachAt: undefined,
          lastActivityAt: 5_000,
        },
        9_000,
      ),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it('never goes negative when the clock steps backwards', () => {
    expect(
      userAbsenceMs(
        {
          lastUserMessageAt: 5_000,
          lastAgentReplyAt: undefined,
          lastOutreachAt: undefined,
          lastActivityAt: 5_000,
        },
        4_000,
      ),
    ).toBe(0);
  });
});
