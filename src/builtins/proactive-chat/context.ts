/**
 * Context-bundle builder for the thought engine.
 *
 * Reads a session from the {@link SessionManager} and packages the transcript
 * tail, prior proactive messages, the emotion state and a time-of-day label.
 * No external memory service is used in v1.
 */

import type { SessionManager } from '../../core/session-manager.js';
import type { Message } from '../../core/types.js';
import { minutesOfDay } from './decision.js';
import type { EmotionState } from './types.js';

/** Everything the thought engine serializes into the LLM prompt. */
export interface ContextBundle {
  sessionId: string;
  /** Last `historyTailMessages` messages, oldest first. */
  tailMessages: Message[];
  /** Ids of {@link tailMessages}, used as provenance/stimuli. */
  stimuli: string[];
  /** Most recent agent (proactive) messages, for de-duplication. */
  recentProactive: Message[];
  emotion: EmotionState;
  /** Human-readable time-of-day label. */
  timeOfDay: string;
}

/** Options for {@link buildContextBundle}. */
export interface ContextBundleOptions {
  /** Number of transcript messages to include. Defaults to `20`. */
  historyTailMessages?: number;
  /** Number of recent proactive messages to include. Defaults to `3`. */
  recentProactiveLimit?: number;
  /** IANA zone the time-of-day label is read in. Omit for the server's own clock. */
  timeZone?: string;
}

/** Default number of transcript messages fed to the model. */
export const DEFAULT_HISTORY_TAIL_MESSAGES = 20;
/** Default number of prior proactive messages fed to the model. */
export const DEFAULT_RECENT_PROACTIVE_LIMIT = 3;

/** Coarse time-of-day label for `nowMs`, in `timeZone` when given (else local). */
export function timeOfDayLabel(nowMs: number, timeZone?: string): string {
  const hour = minutesOfDay(nowMs, timeZone) / 60;
  if (hour < 5) return 'late night';
  if (hour < 9) return 'early morning';
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  if (hour < 22) return 'evening';
  return 'night';
}

/**
 * Build a {@link ContextBundle} for a session.
 * @returns `undefined` when the session is unknown.
 */
export function buildContextBundle(
  sessions: SessionManager,
  sessionId: string,
  emotion: EmotionState,
  now: number,
  options: ContextBundleOptions = {},
): ContextBundle | undefined {
  const session = sessions.get(sessionId);
  if (!session) return undefined;

  const tailLimit = options.historyTailMessages ?? DEFAULT_HISTORY_TAIL_MESSAGES;
  const proactiveLimit = options.recentProactiveLimit ?? DEFAULT_RECENT_PROACTIVE_LIMIT;

  // `recentProactive` feeds a "do not repeat your last outreach" instruction, so
  // it must contain only messages *we* sent. Until contract v3 the only producer
  // of `agent` messages was this plugin's `ctx.send`; now the bridge appends every
  // finished host turn through the speak path, and those are replies, not outreach.
  // Exclude `origin: 'reply'` rather than include `origin: 'outreach'`: a `self`
  // delivery carries no metadata at all, and it is definitely ours.
  const recentProactive = session.messages.filter(
    (message) => message.role === 'agent' && message.metadata?.origin !== 'reply',
  );
  const tailMessages = session.messages.slice(-Math.max(0, tailLimit));

  return {
    sessionId,
    tailMessages,
    stimuli: tailMessages.map((message) => message.id),
    recentProactive: recentProactive.slice(-Math.max(0, proactiveLimit)),
    emotion,
    timeOfDay: timeOfDayLabel(now, options.timeZone),
  };
}
