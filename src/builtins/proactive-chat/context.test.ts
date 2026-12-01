/**
 * Tests for the context-bundle builder.
 *
 * The load-bearing property is which messages reach `recentProactive`: it feeds a
 * "do not repeat your last outreach" instruction, so a host reply must never
 * appear there — contract v3 made the bridge append every finished turn as an
 * `agent` message, which broke the old "only we produce agent messages" premise.
 */

import { describe, expect, it } from 'vitest';
import { SessionManager } from '../../core/session-manager.js';
import type { MessageMetadata, MessageRole } from '../../core/types.js';
import { buildContextBundle, timeOfDayLabel } from './context.js';
import { DEFAULT_EMOTION_STATE } from './emotion.js';

function manager(): SessionManager {
  return new SessionManager({ now: () => 1_000 });
}

describe('buildContextBundle: recentProactive', () => {
  it('excludes host replies (origin: reply)', () => {
    const sessions = manager();
    const session = sessions.create();
    sessions.appendMessage(session.id, 'user', 'help me');
    sessions.appendMessage(session.id, 'agent', 'Sure, here is the help you asked for.', {
      origin: 'reply',
    });

    const bundle = buildContextBundle(sessions, session.id, DEFAULT_EMOTION_STATE, 1_000);
    expect(bundle?.recentProactive).toEqual([]);
  });

  it('includes our own sends whether tagged outreach or untagged', () => {
    const sessions = manager();
    const session = sessions.create();
    sessions.appendMessage(session.id, 'user', 'hi');
    // `self` mode: no metadata at all.
    sessions.appendMessage(session.id, 'agent', 'untagged send');
    // What the plugin now tags explicitly from `#deliver`.
    sessions.appendMessage(session.id, 'agent', 'tagged send', { origin: 'outreach' });

    const bundle = buildContextBundle(sessions, session.id, DEFAULT_EMOTION_STATE, 1_000);
    expect(bundle?.recentProactive.map((message) => message.content)).toEqual([
      'untagged send',
      'tagged send',
    ]);
  });

  it('includes unknown-origin agent messages, which carry no host reply text', () => {
    // The bridge appends a blank `origin: unknown` message for a host without
    // `post_llm_call`; blank text is harmless in a de-duplication list.
    const sessions = manager();
    const session = sessions.create();
    sessions.appendMessage(session.id, 'user', 'hi');
    sessions.appendMessage(session.id, 'agent', '', { origin: 'unknown' });

    const bundle = buildContextBundle(sessions, session.id, DEFAULT_EMOTION_STATE, 1_000);
    expect(bundle?.recentProactive).toHaveLength(1);
  });

  it('keeps the whole transcript in the tail, replies included', () => {
    // Only the de-duplication list is filtered: the model still needs to see the
    // host's replies as conversation.
    const sessions = manager();
    const session = sessions.create();
    sessions.appendMessage(session.id, 'user', 'help me');
    sessions.appendMessage(session.id, 'agent', 'Sure, here is the help you asked for.', {
      origin: 'reply',
    });

    const bundle = buildContextBundle(sessions, session.id, DEFAULT_EMOTION_STATE, 1_000);
    expect(bundle?.tailMessages.map((message) => message.content)).toEqual([
      'help me',
      'Sure, here is the help you asked for.',
    ]);
  });

  it('bounds recentProactive by the configured limit and keeps the newest', () => {
    const sessions = manager();
    const session = sessions.create();
    sessions.appendMessage(session.id, 'user', 'hi');
    for (let index = 0; index < 5; index += 1) {
      sessions.appendMessage(session.id, 'agent', `send ${index}`, { origin: 'outreach' });
    }

    const bundle = buildContextBundle(sessions, session.id, DEFAULT_EMOTION_STATE, 1_000, {
      recentProactiveLimit: 2,
    });
    expect(bundle?.recentProactive.map((message) => message.content)).toEqual(['send 3', 'send 4']);
  });

  it('returns undefined for an unknown session', () => {
    expect(
      buildContextBundle(manager(), 'nope', DEFAULT_EMOTION_STATE, 1_000),
    ).toBeUndefined();
  });
});

describe('timeOfDayLabel', () => {
  it('labels the local day parts', () => {
    const at = (hour: number): number => new Date(2026, 0, 15, hour, 0, 0).getTime();
    expect(timeOfDayLabel(at(2))).toBe('late night');
    expect(timeOfDayLabel(at(7))).toBe('early morning');
    expect(timeOfDayLabel(at(10))).toBe('morning');
    expect(timeOfDayLabel(at(14))).toBe('afternoon');
    expect(timeOfDayLabel(at(19))).toBe('evening');
    expect(timeOfDayLabel(at(23))).toBe('night');
  });

  it('reads the label in the given zone', () => {
    // 10:00 UTC is 18:00 in Shanghai.
    const instant = Date.UTC(2026, 0, 15, 10, 0, 0);
    expect(timeOfDayLabel(instant, 'UTC')).toBe('morning');
    expect(timeOfDayLabel(instant, 'Asia/Shanghai')).toBe('evening');
  });
});

/** Keep the unused-import checker honest about the shapes used above. */
export type _Shapes = { role: MessageRole; metadata: MessageMetadata };
