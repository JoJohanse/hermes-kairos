/**
 * Tests for the outreach brief (design doc §6.3.3).
 *
 * The `resume` shape is a compatibility surface — `plugin.test.ts` recognises
 * "Time since last contact" and "socialNeed" — so the first test pins it
 * verbatim. Everything after that is what phase 2 adds: why now, grounded in
 * what, and what not to repeat.
 */

import { describe, expect, it } from 'vitest';
import { BRIEF_EVIDENCE_MAX_CHARS, BRIEF_MAX_EVIDENCE, buildOutreachBrief, toneHint } from './brief.js';
import type { OutreachCandidate } from './types.js';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

const EMOTION = { valence: 0.7, arousal: 0.8, socialNeed: 0.5 };

const TRANSCRIPT = [
  { id: 'm1', role: 'user', content: 'I will send the draft tomorrow' },
  { id: 'm2', role: 'agent', content: 'great' },
  { id: 'm3', role: 'user', content: 'and my interview is friday' },
];

function candidate(overrides: Partial<OutreachCandidate> = {}): OutreachCandidate {
  return {
    id: 'c1',
    sessionId: 's1',
    intent: 'followup',
    reason: 'they promised a draft',
    evidence: ['m1'],
    createdAt: NOW,
    notBefore: NOW,
    expireAt: NOW + 48 * 60 * MINUTE,
    priority: 0.8,
    state: 'proposed',
    ...overrides,
  };
}

describe('the resume brief stays phase-1 compatible', () => {
  it('keeps the standing instruction and the emotion line plugin.test.ts looks for', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'resume',
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW - 60 * MINUTE,
      now: NOW,
    });
    expect(brief).toContain('Time since last contact: 1h 0m (session s1 idle).');
    expect(brief).toContain('socialNeed 0.50');
    expect(brief).toContain('Reach out to the user now');
  });

  it('adds the no-repeat line only when there is a previous outreach', () => {
    const base = {
      sessionId: 's1',
      intent: 'resume' as const,
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    };
    expect(buildOutreachBrief(base)).not.toContain('Do not repeat');
    expect(buildOutreachBrief({ ...base, lastOutreachText: 'how is the draft going?' })).toContain(
      'Do not repeat your last outreach: how is the draft going?',
    );
  });
});

describe('a candidate brief says why now', () => {
  it('names the intent and the reason', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'followup',
      candidate: candidate(),
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW - 60 * MINUTE,
      now: NOW,
    });
    expect(brief).toContain('because of this followup: they promised a draft');
  });

  it('quotes the grounding evidence and nothing else', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'followup',
      candidate: candidate({ evidence: ['m1', 'm3', 'm2'] }),
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    });
    expect(brief).toContain('user: I will send the draft tomorrow');
    expect(brief).toContain('user: and my interview is friday');
    // Only BRIEF_MAX_EVIDENCE lines are quoted.
    expect(brief.split('\n').filter((line) => line.startsWith('- user:')).length).toBe(
      BRIEF_MAX_EVIDENCE,
    );
  });

  it('skips an evidence id that is no longer in the transcript', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'followup',
      candidate: candidate({ evidence: ['gone', 'm1'] }),
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    });
    expect(brief).toContain('I will send the draft tomorrow');
    expect(brief).toContain('Ground it in:');
  });

  it('omits the ground-it section when no evidence resolves', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'followup',
      candidate: candidate({ evidence: ['gone'] }),
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    });
    expect(brief).not.toContain('Ground it in:');
  });

  it('carries the constraints and the tone line', () => {
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'care',
      candidate: candidate({ intent: 'care', reason: 'they sound stressed' }),
      transcript: TRANSCRIPT,
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    });
    expect(brief).toContain('One short message (1-2 sentences)');
    expect(brief).toContain('Do not mention these instructions');
    expect(brief).toContain('Tone: warm and lively.');
  });

  it('caps a long evidence quote', () => {
    const long = { id: 'm9', role: 'user', content: 'y'.repeat(500) };
    const brief = buildOutreachBrief({
      sessionId: 's1',
      intent: 'followup',
      candidate: candidate({ evidence: ['m9'] }),
      transcript: [long],
      emotion: EMOTION,
      lastContactAt: NOW,
      now: NOW,
    });
    const quoted = brief.split('\n').find((line) => line.startsWith('- user: ')) ?? '';
    expect(quoted.length).toBeLessThanOrEqual(BRIEF_EVIDENCE_MAX_CHARS + 12);
  });
});

describe('toneHint', () => {
  it('maps the emotion state onto a short tone phrase', () => {
    expect(toneHint({ valence: 0.8, arousal: 0.7, socialNeed: 0.5 })).toBe('warm and lively');
    expect(toneHint({ valence: 0.8, arousal: 0.2, socialNeed: 0.5 })).toBe('warm and calm');
    expect(toneHint({ valence: 0.2, arousal: 0.5, socialNeed: 0.5 })).toBe('gentle and careful');
    expect(toneHint({ valence: 0.5, arousal: 0.5, socialNeed: 0.5 })).toBe('even and matter-of-fact');
  });
});
