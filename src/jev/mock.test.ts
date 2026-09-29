import { describe, expect, it } from 'vitest';
import { MockJevProvider } from './mock.js';
import type { JudgmentRequest, JudgmentResult } from './types.js';

const REQUEST: JudgmentRequest = {
  state: { idleMinutes: 1 },
  questions: {},
};

function result(choice: string): JudgmentResult {
  return {
    answers: {
      gate: { type: 'choice', choice, probabilities: { [choice]: 1 }, confidence: 1 },
    },
  };
}

describe('MockJevProvider', () => {
  it('returns empty answers and records requests when unscripted', async () => {
    const provider = new MockJevProvider();

    const first = await provider.judge(REQUEST);
    const second = await provider.judge(REQUEST);

    expect(first).toEqual({ answers: {} });
    expect(second).toEqual({ answers: {} });
    expect(provider.requests).toEqual([REQUEST, REQUEST]);
  });

  it('consumes a scripted queue in order and repeats the last result', async () => {
    const provider = new MockJevProvider({ results: [result('initiate'), result('silent')] });

    expect(await provider.judge(REQUEST)).toEqual(result('initiate'));
    expect(await provider.judge(REQUEST)).toEqual(result('silent'));
    expect(await provider.judge(REQUEST)).toEqual(result('silent'));
    expect(provider.requests).toHaveLength(3);
  });

  it('accepts a single bare result as a one-entry script', async () => {
    const provider = new MockJevProvider({ results: result('defer') });

    expect(await provider.judge(REQUEST)).toEqual(result('defer'));
    expect(await provider.judge(REQUEST)).toEqual(result('defer'));
  });
});
