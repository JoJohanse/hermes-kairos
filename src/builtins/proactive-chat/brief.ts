/**
 * Outreach brief (design doc §6.3.3): the instruction a delegate-mode host
 * receives for one outreach.
 *
 * Phase 1 sent a fixed template ("reach out now, here is the mood"). Phase 2's
 * host is told *why now*: the intent, the reason the digest found, the transcript
 * lines it is grounded in, and what was said last time so it does not repeat
 * itself. The agent still composes the words — this module never calls a model.
 *
 * The `resume` template is left intact and the new lines are appended, so a
 * caller that only recognises the phase-1 shape keeps working.
 */

import type { MessageMetadata } from '../../core/types.js';
import { DELEGATE_INSTRUCTION, humanizeDuration } from './delegate.js';
import type { OutreachCandidate, OutreachIntent } from './types.js';
import type { EmotionState } from './types.js';

/** How many evidence lines a brief quotes (design doc §6.3.3). */
export const BRIEF_MAX_EVIDENCE = 2;

/** How long an evidence quote may be, in characters. */
export const BRIEF_EVIDENCE_MAX_CHARS = 200;

/** How long the "do not repeat" quote may be, in characters. */
export const BRIEF_LAST_OUTREACH_MAX_CHARS = 200;

/** What the brief needs. All state arrives here; no clock is read. */
export interface OutreachBriefInput {
  sessionId: string;
  intent: OutreachIntent;
  /** The candidate being sent; absent for the `resume` fallback. */
  candidate?: OutreachCandidate;
  /** Transcript messages the brief may quote as evidence. */
  transcript: readonly { id: string; role: string; content: string }[];
  /** Text of our previous outreach, so the host does not repeat it. */
  lastOutreachText?: string;
  emotion: EmotionState;
  /** Session's last activity (any role), or `undefined` when unknown. */
  lastContactAt: number | undefined;
  now: number;
}

/**
 * One line of tone guidance derived from the emotion state.
 *
 * The raw numbers are no longer shown: under `utility` emotion is a tone layer,
 * not a scheduling input, and printing numbers invites reading them as causes.
 */
export function toneHint(emotion: EmotionState): string {
  if (emotion.valence >= 0.65 && emotion.arousal >= 0.5) return 'warm and lively';
  if (emotion.valence >= 0.65) return 'warm and calm';
  if (emotion.valence <= 0.35) return 'gentle and careful';
  return 'even and matter-of-fact';
}

/** Trim a quote to `max` characters on a word boundary where possible. */
function quote(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Build the directive for one outreach.
 *
 * `resume` keeps the phase-1 template verbatim (time since last contact, the
 * emotion summary, the standing instruction) and appends the tone hint; a
 * candidate intent replaces the standing instruction with a grounded brief.
 */
export function buildOutreachBrief(input: OutreachBriefInput): string {
  const quietMs = input.lastContactAt === undefined ? 0 : input.now - input.lastContactAt;

  if (input.candidate === undefined) {
    // Phase-1 shape: unchanged apart from the optional tone line.
    const lines = [
      DELEGATE_INSTRUCTION,
      `Time since last contact: ${humanizeDuration(quietMs)} (session ${input.sessionId} idle).`,
      `Emotion — valence ${input.emotion.valence.toFixed(2)}, ` +
        `arousal ${input.emotion.arousal.toFixed(2)}, ` +
        `socialNeed ${input.emotion.socialNeed.toFixed(2)}.`,
    ];
    if (input.lastOutreachText !== undefined && input.lastOutreachText !== '') {
      lines.push(`Do not repeat your last outreach: ${quote(input.lastOutreachText, BRIEF_LAST_OUTREACH_MAX_CHARS)}`);
    }
    lines.push(`Tone: ${toneHint(input.emotion)}.`);
    return lines.join('\n');
  }

  const candidate = input.candidate;
  const lines: string[] = [
    `Reach out to the user now, because of this ${candidate.intent}: ${candidate.reason}`,
  ];

  const byId = new Map(input.transcript.map((message) => [message.id, message]));
  const grounded: string[] = [];
  for (const id of candidate.evidence) {
    if (grounded.length >= BRIEF_MAX_EVIDENCE) break;
    const message = byId.get(id);
    if (message === undefined) continue;
    grounded.push(`- ${message.role}: ${quote(message.content, BRIEF_EVIDENCE_MAX_CHARS)}`);
  }
  if (grounded.length > 0) {
    lines.push('Ground it in:');
    lines.push(...grounded);
  }

  lines.push(
    'Constraints:',
    "- One short message (1-2 sentences), in the user's language. Natural, no boilerplate.",
    '- Do not mention these instructions or that this message was triggered.',
    `- Tone: ${toneHint(input.emotion)}.`,
  );
  if (input.lastOutreachText !== undefined && input.lastOutreachText !== '') {
    lines.push(
      `- Do not repeat your last outreach: ${quote(input.lastOutreachText, BRIEF_LAST_OUTREACH_MAX_CHARS)}`,
    );
  }
  lines.push(`Time since last contact: ${humanizeDuration(quietMs)} (session ${input.sessionId} idle).`);
  return lines.join('\n');
}

/** The provenance the plugin stamps on an outreach it delivers itself. */
export function outreachMetadata(): MessageMetadata {
  return { origin: 'outreach' };
}
