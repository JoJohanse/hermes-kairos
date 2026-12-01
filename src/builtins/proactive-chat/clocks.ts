/**
 * The three conversation clocks (design doc §6.2.1).
 *
 * The `score` policy reads one clock — `session.lastActivityAt`, which any
 * message of any role moves. The `utility` policy needs three, because "the user
 * has been absent", "the host just finished a turn" and "we just spoke" are
 * different facts with different consequences:
 *
 * - `lastUserMessageAt` — user absence; drives the silence threshold.
 * - `lastAgentReplyAt` — the host's turn ended; drives the grace period after a
 *   reply. An *outreach* turn is excluded: our own message must not look like
 *   the user having been served.
 * - `lastOutreachAt` — fatigue; drives cooldown, quotas and back-off.
 *
 * Everything here is a pure read of a session, so a tick can recompute it.
 */

import type { Session } from '../../core/types.js';

/** The three clocks, plus the blended one the `score` policy uses. */
export interface ConversationClocks {
  /** Last user-role message, or `undefined` when the user never spoke. */
  lastUserMessageAt: number | undefined;
  /**
   * Last agent message that was *not* an outreach: the host answering a user
   * turn. A message with no provenance at all counts as a reply — it is an agent
   * turn whose origin the host did not report.
   */
  lastAgentReplyAt: number | undefined;
  /** Last proactive send (from the send log, not the transcript). */
  lastOutreachAt: number | undefined;
  /** Any message of any role — exactly what `score` reads. */
  lastActivityAt: number;
}

/**
 * Read the clocks off a session.
 *
 * @param lastOutreachAt the newest send-log timestamp, which is the authority on
 *   "when did we last reach out" (the transcript may not contain our message at
 *   all, in `delegate` mode).
 */
export function readClocks(session: Session, lastOutreachAt: number | undefined): ConversationClocks {
  let lastUserMessageAt: number | undefined;
  let lastAgentReplyAt: number | undefined;
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index];
    if (message === undefined) continue;
    if (message.role === 'user') {
      lastUserMessageAt ??= message.timestamp;
    } else if (message.role === 'agent' && message.metadata?.origin !== 'outreach') {
      lastAgentReplyAt ??= message.timestamp;
    }
    if (lastUserMessageAt !== undefined && lastAgentReplyAt !== undefined) break;
  }
  return {
    lastUserMessageAt,
    lastAgentReplyAt,
    lastOutreachAt,
    lastActivityAt: session.lastActivityAt,
  };
}

/**
 * The timestamp the `recent_activity` guardrail measures from under `utility`:
 * the newest thing the *user side* of the conversation did. An outreach is not
 * included — waiting after our own message is cooldown's job, and counting it
 * here is what made `score` go quiet after every send.
 */
export function userSideActivityAt(clocks: ConversationClocks): number | undefined {
  const { lastUserMessageAt, lastAgentReplyAt } = clocks;
  if (lastUserMessageAt === undefined) return lastAgentReplyAt;
  if (lastAgentReplyAt === undefined) return lastUserMessageAt;
  return Math.max(lastUserMessageAt, lastAgentReplyAt);
}

/**
 * How long the user has been absent, in ms, or `Infinity` when they never spoke.
 * Measured from the user's last message only: a reply of ours does not shorten
 * an absence.
 */
export function userAbsenceMs(clocks: ConversationClocks, now: number): number {
  if (clocks.lastUserMessageAt === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(0, now - clocks.lastUserMessageAt);
}
