/**
 * Core domain types for the KAIROS kernel.
 */

/** Conversation role. `agent` denotes outbound messages produced by the runtime. */
export type MessageRole = 'user' | 'agent' | 'system';

/**
 * Where an `agent` message came from.
 *
 * - `reply`: the host's assistant answered a user turn.
 * - `outreach`: the message *is* a proactive outreach (the plugin's own send, or
 *   the text the host composed for an injected directive).
 * - `unknown`: no attribution (old hosts, blank activity markers).
 */
export type MessageOrigin = 'reply' | 'outreach' | 'unknown';

/** Provenance attached to a message by whoever appended it. */
export interface MessageMetadata {
  origin?: MessageOrigin;
  /** Host turn identity, when the host reports one (`turn-end`). */
  turnId?: string;
}

/** A single message within a session. */
export interface Message {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  timestamp: number;
  /**
   * Optional provenance. Absent on messages appended without attribution, which
   * is what every pre-existing caller does.
   */
  metadata?: MessageMetadata;
}

/** A conversation session with its ordered message history. */
export interface Session {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  messages: Message[];
  metadata: Record<string, unknown>;
}
