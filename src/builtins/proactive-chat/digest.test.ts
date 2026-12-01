/**
 * Tests for the conversation digest (design doc §6.2.3).
 *
 * The load-bearing property is the evidence gate: a digest may only propose
 * things the transcript actually supports. A model that invents a follow-up must
 * lose that item without losing the grounded ones next to it, and a response
 * that is not JSON at all must produce nothing — the `resume` fallback then runs
 * as if the digest had never been asked.
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../core/types.js';
import {
  buildDigestContent,
  buildDigestRequest,
  DigestScheduler,
  parseDigest,
  type DigestInput,
} from './digest.js';
import { DEFAULT_INTENTS } from './intent.js';
import type { ProactiveDigestConfig } from './types.js';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

const CONFIG: ProactiveDigestConfig = {
  enabled: true,
  debounceMinutes: 4,
  historyMessages: 12,
  maxSummaryChars: 200,
};

function message(id: string, role: 'user' | 'agent', content: string, at = NOW): Message {
  return { id, sessionId: 's1', role, content, timestamp: at };
}

function input(overrides: Partial<DigestInput> = {}): DigestInput {
  return {
    sessionId: 's1',
    history: [
      message('m1', 'user', 'I will send you the draft tomorrow'),
      message('m2', 'agent', 'Looking forward to it.'),
      message('m3', 'user', 'also my interview is on friday'),
    ],
    emotion: { valence: 0.6, arousal: 0.4, socialNeed: 0.3 },
    repliesSinceOutreach: [],
    canLabelReaction: false,
    ...overrides,
  };
}

function parse(json: unknown, digestInput = input()): ReturnType<typeof parseDigest> {
  return parseDigest(JSON.stringify(json), digestInput, {
    now: NOW,
    config: CONFIG,
    intents: DEFAULT_INTENTS,
  });
}

const GROUNDED_CANDIDATE = {
  intent: 'followup',
  reason: 'The user promised to send a draft tomorrow.',
  evidence: ['m1'],
  notBeforeMinutes: 120,
  expireMinutes: 2880,
  priority: 0.8,
};

describe('parseDigest: the evidence gate', () => {
  it('keeps a grounded candidate and builds its window from the offsets', () => {
    const parsed = parse({ candidates: [GROUNDED_CANDIDATE] });
    expect(parsed?.candidates).toHaveLength(1);
    const candidate = parsed?.candidates[0];
    expect(candidate?.intent).toBe('followup');
    expect(candidate?.state).toBe('proposed');
    expect(candidate?.notBefore).toBe(NOW + 120 * MINUTE);
    expect(candidate?.expireAt).toBe(NOW + 2880 * MINUTE);
    expect(candidate?.evidence).toEqual(['m1']);
  });

  it('drops a candidate whose evidence cites a message that was not in the input', () => {
    const parsed = parse({
      candidates: [{ ...GROUNDED_CANDIDATE, evidence: ['m1', 'invented'] }],
    });
    expect(parsed?.candidates).toEqual([]);
  });

  it('drops a candidate with no evidence at all', () => {
    const parsed = parse({ candidates: [{ ...GROUNDED_CANDIDATE, evidence: [] }] });
    expect(parsed?.candidates).toEqual([]);
  });

  it('drops one bad candidate without discarding the grounded one beside it', () => {
    const parsed = parse({
      candidates: [
        { ...GROUNDED_CANDIDATE, evidence: ['nope'] },
        { ...GROUNDED_CANDIDATE, intent: 'care', reason: 'Interview nerves', priority: 0.6 },
      ],
    });
    expect(parsed?.candidates).toHaveLength(1);
    expect(parsed?.candidates[0]?.intent).toBe('care');
  });

  it('rejects `resume` as a candidate intent (it is the fallback, not a proposal)', () => {
    const parsed = parse({ candidates: [{ ...GROUNDED_CANDIDATE, intent: 'resume' }] });
    expect(parsed?.candidates).toEqual([]);
  });

  it('rejects an unknown intent and an out-of-range priority', () => {
    expect(parse({ candidates: [{ ...GROUNDED_CANDIDATE, intent: 'gossip' }] })?.candidates).toEqual(
      [],
    );
    expect(parse({ candidates: [{ ...GROUNDED_CANDIDATE, priority: 1.5 }] })?.candidates).toEqual(
      [],
    );
  });

  it('caps a reason at maxSummaryChars instead of rejecting it', () => {
    const long = 'x'.repeat(500);
    const parsed = parse({ candidates: [{ ...GROUNDED_CANDIDATE, reason: long }] });
    expect(parsed?.candidates[0]?.reason).toHaveLength(CONFIG.maxSummaryChars);
  });

  it('drops open loops with ungrounded evidence and keeps the grounded ones', () => {
    const parsed = parse({
      openLoops: [
        { kind: 'promise', summary: 'send the draft', evidence: ['m1'] },
        { kind: 'question', summary: 'invented', evidence: ['zz'] },
      ],
    });
    expect(parsed?.openLoops).toHaveLength(1);
    expect(parsed?.openLoops[0]?.summary).toBe('send the draft');
  });

  it('turns deadlineMinutes into an absolute deadline', () => {
    const parsed = parse({
      openLoops: [
        { kind: 'plan', summary: 'friday interview', evidence: ['m3'], deadlineMinutes: 2880 },
      ],
    });
    expect(parsed?.openLoops[0]?.deadlineAt).toBe(NOW + 2880 * MINUTE);
  });

  it('yields nothing at all for a non-JSON reply', () => {
    expect(parseDigest('sorry, I cannot help with that', input(), {
      now: NOW,
      config: CONFIG,
      intents: DEFAULT_INTENTS,
    })).toBeUndefined();
  });

  it('accepts a fenced JSON object', () => {
    const text = '```json\n{"candidates":[]}\n```';
    const parsed = parseDigest(text, input(), {
      now: NOW,
      config: CONFIG,
      intents: DEFAULT_INTENTS,
    });
    expect(parsed).toBeDefined();
    expect(parsed?.candidates).toEqual([]);
  });
});

describe('parseDigest: the reaction label', () => {
  it('accepts a label only when there is an unlabelled resolved outreach', () => {
    const withTarget = input({ canLabelReaction: true });
    const parsed = parse({ reactionToLastOutreach: { label: 'positive' } }, withTarget);
    expect(parsed?.reaction).toBe('positive');
  });

  it('ignores the label when nothing could be labelled', () => {
    const parsed = parse({ reactionToLastOutreach: { label: 'negative' } }, input());
    expect(parsed?.reaction).toBeUndefined();
  });

  it('ignores an unknown label', () => {
    const parsed = parse(
      { reactionToLastOutreach: { label: 'furious' } },
      input({ canLabelReaction: true }),
    );
    expect(parsed?.reaction).toBeUndefined();
  });
});

describe('parseDigest: the tone read', () => {
  it('accepts an in-range emotion and rejects a partial one', () => {
    expect(parse({ emotion: { valence: 0.3, arousal: 0.4, socialNeed: 0.5 } })?.emotion).toEqual({
      valence: 0.3,
      arousal: 0.4,
      socialNeed: 0.5,
    });
    expect(parse({ emotion: { valence: 0.3 } })?.emotion).toBeUndefined();
    expect(parse({ emotion: { valence: 2, arousal: 0.4, socialNeed: 0.5 } })?.emotion).toBeUndefined();
  });
});

describe('buildDigestRequest', () => {
  it('lists message ids so the model can cite them, and states the cap', () => {
    const request = buildDigestRequest(input(), CONFIG);
    const content = request.messages[0]?.content ?? '';
    expect(content).toContain('[m1] user: I will send you the draft tomorrow');
    expect(content).toContain('Character cap for summaries, reasons and conditions: 200');
    expect(request.temperature).toBe(0);
  });

  it('shows the previous outreach and the replies to it when labelling', () => {
    const content = buildDigestContent(
      input({
        lastOutreachText: 'hope the draft is coming along',
        repliesSinceOutreach: [message('m9', 'user', 'yes, tomorrow')],
        canLabelReaction: true,
      }),
      CONFIG,
    );
    expect(content).toContain('Your previous outreach');
    expect(content).toContain('hope the draft is coming along');
    expect(content).toContain('[m9] yes, tomorrow');
  });
});

describe('DigestScheduler', () => {
  it('is due only after the debounce window', () => {
    const scheduler = new DigestScheduler({ debounceMinutes: 4 });
    scheduler.noteTurnEnd('s1', NOW);
    expect(scheduler.isDue('s1', NOW + 3 * MINUTE)).toBe(false);
    expect(scheduler.isDue('s1', NOW + 4 * MINUTE)).toBe(true);
  });

  it('is pushed forward by a late user message or turn', () => {
    const scheduler = new DigestScheduler({ debounceMinutes: 4 });
    scheduler.noteTurnEnd('s1', NOW);
    scheduler.noteUserMessage('s1', NOW + 3 * MINUTE);
    expect(scheduler.isDue('s1', NOW + 5 * MINUTE)).toBe(false);
    expect(scheduler.isDue('s1', NOW + 7 * MINUTE)).toBe(true);
  });

  it('does not schedule for a session with nothing pending', () => {
    const scheduler = new DigestScheduler({ debounceMinutes: 4 });
    scheduler.noteUserMessage('s1', NOW);
    expect(scheduler.has('s1')).toBe(false);
    expect(scheduler.due(NOW + 60 * MINUTE)).toEqual([]);
  });

  it('reports every session that is due, and clears on demand', () => {
    const scheduler = new DigestScheduler({ debounceMinutes: 0 });
    scheduler.noteTurnEnd('s1', NOW);
    scheduler.noteTurnEnd('s2', NOW);
    expect(scheduler.due(NOW).sort()).toEqual(['s1', 's2']);
    scheduler.clear('s1');
    expect(scheduler.due(NOW)).toEqual(['s2']);
    scheduler.clearAll();
    expect(scheduler.due(NOW)).toEqual([]);
  });
});
