/**
 * Conversation digest (design doc §6.2.3): one LLM call per finished
 * conversation segment, producing open loops, outreach candidates, a reaction
 * label for the last outreach, and a tone read.
 *
 * It replaces the per-tick emotion assessment as the content signal. Three
 * properties make it safe to run outside the heartbeat:
 *
 * - It is **debounced**: a burst of turns produces one call, not one per turn.
 * - It is **validated**: every piece is dropped unless its evidence was in the
 *   input, so the model cannot invent a follow-up about something never said.
 * - It is **not a sending decision**. A digest only *proposes*; timing stays with
 *   the deterministic policy, so the "veto ⇒ zero LLM" tick invariant is intact.
 *
 * Pure: the scheduler takes `now` as a parameter and the parser never touches a
 * clock. The model call lives in `heartbeat.ts`/`index.ts` at the edge.
 */

import type { CompletionRequest } from '../../llm/types.js';
import type { Message } from '../../core/types.js';
import type {
  OpenLoop,
  OutreachCandidate,
  ProactiveDigestConfig,
  ProactiveIntentConfig,
  ProactiveIntentRuleConfig,
  OutreachIntent,
} from './types.js';
import { candidateWindow, defaultExpireMinutes, isOutreachIntent } from './intent.js';
import type { EmotionState } from './types.js';

const MINUTE_MS = 60_000;

/** System prompt for the digest call: strictly JSON, no prose. */
export const DIGEST_SYSTEM_PROMPT = [
  'You summarise a conversation between a user and an assistant so the assistant can later',
  'decide whether (and why) to reach out first. You do not write the outreach.',
  '',
  'Rules:',
  '- Only report what the transcript actually shows. Never invent a plan, a promise or a question.',
  '- Every item must cite the message ids that support it, chosen from the ids given to you.',
  '- Prefer few, well-grounded items over many speculative ones.',
  '- Reply with JSON only: no prose, no code fence.',
].join('\n');

/** Strict output contract appended after the serialised transcript. */
export const DIGEST_INSTRUCTION = [
  'Reply with ONLY this JSON shape (extra keys are ignored):',
  '{',
  '  "openLoops": [{"kind":"promise|question|plan|pending_user","summary":"<=MAX","evidence":["<messageId>"],',
  '              "trigger":{"type":"time|event|none","atMinutes":480,"condition":"<=MAX"},"deadlineMinutes":2880}],',
  '  "userState": {"sentiment": -1..1, "topics":[{"topic":"<=40","interest":0..1}]},',
  '  "candidates": [{"intent":"followup|fulfillment|event|care|share","reason":"<=MAX",',
  '                 "evidence":["<messageId>"],"notBeforeMinutes":120,"expireMinutes":2880,"priority":0..1}],',
  '  "reactionToLastOutreach": {"label":"positive|neutral|dismissive|negative"},',
  '  "emotion": {"valence":0..1,"arousal":0..1,"socialNeed":0..1}',
  '}',
  'Where MAX is the character cap stated with the transcript. Cite only listed message ids.',
].join('\n');

/** Reaction labels the digest may attach to the previous outreach (§6.3.4). */
export type ReactionLabel = 'positive' | 'neutral' | 'dismissive' | 'negative';

const REACTION_LABELS: readonly ReactionLabel[] = ['positive', 'neutral', 'dismissive', 'negative'];

/** Whether a value is one of the reaction labels. */
export function isReactionLabel(value: unknown): value is ReactionLabel {
  return typeof value === 'string' && (REACTION_LABELS as readonly string[]).includes(value);
}

/** Everything the digest model is shown. */
export interface DigestInput {
  sessionId: string;
  /** The last `digest.historyMessages` messages, oldest first, ids included. */
  history: readonly Message[];
  /** Our previous outreach text, when one has gone out. */
  lastOutreachText?: string;
  /** The user's messages since that outreach (for reaction labelling). */
  repliesSinceOutreach: readonly Message[];
  emotion: EmotionState;
  /**
   * Whether there is an unannotated resolved outreach to label. When false the
   * reaction field of the model's output is ignored (design doc §6.2.3).
   */
  canLabelReaction: boolean;
}

/** A digest the validator accepted. */
export interface ParsedDigest {
  openLoops: OpenLoop[];
  candidates: OutreachCandidate[];
  reaction?: ReactionLabel;
  emotion?: EmotionState;
  userState?: { sentiment: number; topics: Array<{ topic: string; interest: number }> };
}

/** Serialise the digest input into the user-role content. */
export function buildDigestContent(input: DigestInput, config: ProactiveDigestConfig): string {
  const max = config.maxSummaryChars;
  const lines: string[] = [];
  lines.push(`Character cap for summaries, reasons and conditions: ${max}.`);
  lines.push(
    `Current emotion — valence ${input.emotion.valence.toFixed(2)}, ` +
      `arousal ${input.emotion.arousal.toFixed(2)}, social need ${input.emotion.socialNeed.toFixed(2)}.`,
  );

  if (input.lastOutreachText !== undefined && input.lastOutreachText !== '') {
    lines.push('', 'Your previous outreach (the one whose reception is being judged):');
    lines.push(`- ${input.lastOutreachText}`);
    if (input.repliesSinceOutreach.length > 0) {
      lines.push('The user wrote afterwards:');
      for (const message of input.repliesSinceOutreach) {
        lines.push(`- [${message.id}] ${message.content}`);
      }
    } else {
      lines.push('The user has not written since.');
    }
  }

  lines.push('', 'Transcript (oldest first, with message ids):');
  if (input.history.length === 0) {
    lines.push('(no prior messages)');
  } else {
    for (const message of input.history) {
      lines.push(`[${message.id}] ${message.role}: ${message.content}`);
    }
  }
  lines.push('', DIGEST_INSTRUCTION.replaceAll('MAX', String(max)));
  return lines.join('\n');
}

/** Build the completion request for one digest. */
export function buildDigestRequest(
  input: DigestInput,
  config: ProactiveDigestConfig,
): CompletionRequest {
  return {
    system: DIGEST_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildDigestContent(input, config) }],
    temperature: 0,
  };
}

/** A finite number inside `[min, max]`, or `undefined`. */
function numberInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

/** A trimmed, length-capped string, or `undefined` when empty. */
function cappedString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

/**
 * Evidence must be non-empty and cite only ids from this call's input. A single
 * foreign or invented id invalidates the whole item — that is the evidence gate
 * the design doc relies on to keep the model from promoting its own fiction.
 */
function validEvidence(value: unknown, allowed: ReadonlySet<string>): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !allowed.has(entry)) return undefined;
    if (!ids.includes(entry)) ids.push(entry);
  }
  return ids;
}

const OPEN_LOOP_KINDS = ['promise', 'question', 'plan', 'pending_user'] as const;
const TRIGGER_TYPES = ['time', 'event', 'none'] as const;

/** Parse one `openLoops` entry, or `undefined` when it fails validation. */
function parseOpenLoop(
  raw: unknown,
  allowed: ReadonlySet<string>,
  now: number,
  config: ProactiveDigestConfig,
): OpenLoop | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const kind = record['kind'];
  if (typeof kind !== 'string' || !(OPEN_LOOP_KINDS as readonly string[]).includes(kind)) {
    return undefined;
  }
  const summary = cappedString(record['summary'], config.maxSummaryChars);
  if (summary === undefined) return undefined;
  const evidence = validEvidence(record['evidence'], allowed);
  if (evidence === undefined) return undefined;

  const loop: OpenLoop = {
    kind: kind as OpenLoop['kind'],
    summary,
    evidence,
  };

  const triggerRaw = record['trigger'];
  if (typeof triggerRaw === 'object' && triggerRaw !== null) {
    const trigger = triggerRaw as Record<string, unknown>;
    const type = trigger['type'];
    if (typeof type === 'string' && (TRIGGER_TYPES as readonly string[]).includes(type)) {
      const atMinutes = numberInRange(trigger['atMinutes'], 0, 60 * 24 * 365);
      const condition = cappedString(trigger['condition'], config.maxSummaryChars);
      loop.trigger = {
        type: type as 'time' | 'event' | 'none',
        ...(atMinutes === undefined ? {} : { atMinutes }),
        ...(condition === undefined ? {} : { condition }),
      };
    }
  }

  const deadlineMinutes = numberInRange(record['deadlineMinutes'], 1, 60 * 24 * 365);
  if (deadlineMinutes !== undefined) loop.deadlineAt = now + deadlineMinutes * MINUTE_MS;
  return loop;
}

/** Parse one `candidates` entry, or `undefined` when it fails validation. */
function parseCandidate(
  raw: unknown,
  index: number,
  sessionId: string,
  allowed: ReadonlySet<string>,
  now: number,
  config: ProactiveDigestConfig,
  intents: ProactiveIntentConfig,
): OutreachCandidate | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const intent = record['intent'];
  // `resume` is never a candidate: it is the fallback when nothing else applies.
  if (!isOutreachIntent(intent) || intent === 'resume') return undefined;
  const reason = cappedString(record['reason'], config.maxSummaryChars);
  if (reason === undefined) return undefined;
  const evidence = validEvidence(record['evidence'], allowed);
  if (evidence === undefined) return undefined;
  const priority = numberInRange(record['priority'], 0, 1);
  if (priority === undefined) return undefined;

  const rule: ProactiveIntentRuleConfig = intents[intent as OutreachIntent];
  // The digest may *delay* a candidate beyond its intent's floor but never pull
  // it forward: `followup` is defined as "not before 2h after the turn", and a
  // model that returns `notBeforeMinutes: 0` must not turn that into five
  // minutes after the user spoke (`noSendAfterActivityMinutes`). The same
  // asymmetry applies to expiry — a model may shorten a lifetime, not extend it
  // past the intent's default.
  const requestedNotBefore =
    numberInRange(record['notBeforeMinutes'], 0, 60 * 24 * 30) ?? rule.notBeforeMinutes;
  const notBeforeMinutes = Math.max(rule.notBeforeMinutes, requestedNotBefore);
  const expireMinutes = Math.min(
    defaultExpireMinutes(rule),
    numberInRange(record['expireMinutes'], 1, 60 * 24 * 30) ?? defaultExpireMinutes(rule),
  );
  const window = candidateWindow(now, rule, notBeforeMinutes, expireMinutes);

  return {
    id: `c${now.toString(36)}-${index}`,
    sessionId,
    intent: intent as OutreachCandidate['intent'],
    reason,
    evidence,
    createdAt: now,
    notBefore: window.notBefore,
    expireAt: window.expireAt,
    priority,
    state: 'proposed',
  };
}

/** Parse the emotion read, ignoring unusable values. */
function parseEmotion(raw: unknown): EmotionState | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const valence = numberInRange(record['valence'], 0, 1);
  const arousal = numberInRange(record['arousal'], 0, 1);
  const socialNeed = numberInRange(record['socialNeed'], 0, 1);
  if (valence === undefined || arousal === undefined || socialNeed === undefined) return undefined;
  return { valence, arousal, socialNeed };
}

/**
 * Validate the model's JSON.
 *
 * @returns the accepted parts, or `undefined` when the response is not JSON at
 * all (the caller then records "no digest" and moves on; it never retries).
 *
 * Every rejected *item* is dropped individually: a hallucinated follow-up must
 * not discard a legitimately grounded care candidate in the same response.
 */
export function parseDigest(
  content: string,
  input: DigestInput,
  options: { now: number; config: ProactiveDigestConfig; intents: ProactiveIntentConfig },
): ParsedDigest | undefined {
  let text = content.trim();
  if (text.startsWith('```')) {
    text = text
      .replace(/^```[a-zA-Z0-9_-]*\s*/, '')
      .replace(/\s*```$/, '')
      .trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const allowed = new Set(input.history.map((message) => message.id));

  const openLoops: OpenLoop[] = [];
  if (Array.isArray(record['openLoops'])) {
    for (const raw of record['openLoops']) {
      const loop = parseOpenLoop(raw, allowed, options.now, options.config);
      if (loop !== undefined) openLoops.push(loop);
    }
  }

  const candidates: OutreachCandidate[] = [];
  if (Array.isArray(record['candidates'])) {
    for (const [index, raw] of record['candidates'].entries()) {
      const candidate = parseCandidate(
        raw,
        index,
        input.sessionId,
        allowed,
        options.now,
        options.config,
        options.intents,
      );
      if (candidate !== undefined) candidates.push(candidate);
    }
  }

  const result: ParsedDigest = { openLoops, candidates };

  // Only an unresolved-in-the-other-sense outreach can be labelled: without one
  // there is nothing the label would refer to, so the field is ignored entirely.
  if (input.canLabelReaction) {
    const reactionRaw = record['reactionToLastOutreach'];
    if (typeof reactionRaw === 'object' && reactionRaw !== null) {
      const label = (reactionRaw as Record<string, unknown>)['label'];
      if (isReactionLabel(label)) result.reaction = label;
    }
  }

  const emotion = parseEmotion(record['emotion']);
  if (emotion !== undefined) result.emotion = emotion;

  const userStateRaw = record['userState'];
  if (typeof userStateRaw === 'object' && userStateRaw !== null) {
    const state = userStateRaw as Record<string, unknown>;
    const sentiment = numberInRange(state['sentiment'], -1, 1);
    const topics: Array<{ topic: string; interest: number }> = [];
    if (Array.isArray(state['topics'])) {
      for (const raw of state['topics']) {
        if (typeof raw !== 'object' || raw === null) continue;
        const topic = cappedString((raw as Record<string, unknown>)['topic'], 40);
        const interest = numberInRange((raw as Record<string, unknown>)['interest'], 0, 1);
        if (topic !== undefined && interest !== undefined) topics.push({ topic, interest });
      }
    }
    if (sentiment !== undefined || topics.length > 0) {
      result.userState = { sentiment: sentiment ?? 0, topics };
    }
  }

  return result;
}

/**
 * Per-session digest scheduler: one pending digest at a time, debounced.
 *
 * A `turn-end` with a paired user message schedules one; any further user
 * message or turn-end inside the debounce window pushes it forward, so a
 * back-and-forth produces a single summary of the whole exchange.
 */
export class DigestScheduler {
  readonly #pending = new Map<string, number>();
  readonly #debounceMs: number;

  constructor(options: { debounceMinutes: number }) {
    this.#debounceMs = Math.max(0, options.debounceMinutes) * MINUTE_MS;
  }

  /** A finished host turn schedules (or postpones) the session's digest. */
  noteTurnEnd(sessionId: string, now: number): void {
    this.#pending.set(sessionId, now + this.#debounceMs);
  }

  /** A new user message postpones a digest that has not run yet. */
  noteUserMessage(sessionId: string, now: number): void {
    if (this.#pending.has(sessionId)) this.#pending.set(sessionId, now + this.#debounceMs);
  }

  /** Whether the session's digest is due at `now` (does not clear it). */
  isDue(sessionId: string, now: number): boolean {
    const at = this.#pending.get(sessionId);
    return at !== undefined && now >= at;
  }

  /** Sessions whose digest is due at `now`. */
  due(now: number): string[] {
    const ids: string[] = [];
    for (const [sessionId, at] of this.#pending) if (now >= at) ids.push(sessionId);
    return ids;
  }

  /** Drop the session's pending digest (after running it, or on teardown). */
  clear(sessionId: string): void {
    this.#pending.delete(sessionId);
  }

  /** Drop every pending digest. */
  clearAll(): void {
    this.#pending.clear();
  }

  /** Whether a digest is queued for the session. */
  has(sessionId: string): boolean {
    return this.#pending.has(sessionId);
  }
}
