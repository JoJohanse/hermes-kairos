import { describe, expect, it } from 'vitest';
import { CommandcodeJevProvider } from './commandcode.js';
import type { JudgmentRequest } from './types.js';

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

/** Build a minimal `Response`-shaped stub (no real network). */
function jsonResponse(
  body: unknown,
  init: { status?: number; statusText?: string } = {},
): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText ?? 'OK',
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function recorder(response: Response | (() => Response)): {
  calls: RecordedCall[];
  fetchImpl: typeof fetch;
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return typeof response === 'function' ? response() : response;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const REQUEST: JudgmentRequest = {
  state: { idleMinutes: 42 },
  questions: {
    gate: { type: 'choice', instructions: 'pick', criteria: { initiate: 'yes', silent: 'no' } },
  },
};

describe('CommandcodeJevProvider', () => {
  it('POSTs the model/state/questions body verbatim with bearer auth', async () => {
    const { calls, fetchImpl } = recorder(
      jsonResponse({ model: 'typesafe/jev', answers: {} }),
    );
    const provider = new CommandcodeJevProvider({ apiKey: 'secret', fetchImpl });

    await provider.judge(REQUEST);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('https://api.commandcode.ai/provider/v1/systemone');
    expect(call?.init?.method).toBe('POST');
    const headers = call?.init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['authorization']).toBe('Bearer secret');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      model: 'typesafe/jev',
      state: { idleMinutes: 42 },
      questions: REQUEST.questions,
    });
    expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('honors a custom baseURL (trailing slash stripped) and model, and omits auth for an empty key', async () => {
    const { calls, fetchImpl } = recorder(jsonResponse({ answers: {} }));
    const provider = new CommandcodeJevProvider({
      baseURL: 'https://example.test/jev/',
      apiKey: '',
      model: 'custom/model',
      fetchImpl,
    });

    await provider.judge(REQUEST);

    expect(calls[0]?.url).toBe('https://example.test/jev');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['authorization']).toBeUndefined();
    expect(JSON.parse(String(calls[0]?.init?.body)).model).toBe('custom/model');
  });

  it('parses noul / choice / score answers and maps usage', async () => {
    const { fetchImpl } = recorder(
      jsonResponse({
        model: 'typesafe/jev',
        answers: {
          probe: { type: 'noul', noul: 0.95, extra: 'tolerated' },
          gate: { type: 'choice', choice: 'billing', probabilities: { billing: 0.81 }, confidence: 0.81 },
          mood: {
            type: 'score',
            score: 1.05,
            legend: { '0': 'Calm', '1': 'Normal' },
            probabilities: { '0': 0.3, '1': 0.7 },
            confidence: 0.92,
          },
        },
        usage: { input_tokens: 120, output_tokens: 8 },
      }),
    );
    const provider = new CommandcodeJevProvider({ apiKey: 'k', fetchImpl });

    const result = await provider.judge(REQUEST);

    expect(result.answers['probe']).toEqual({ type: 'noul', noul: 0.95 });
    expect(result.answers['gate']).toEqual({
      type: 'choice',
      choice: 'billing',
      probabilities: { billing: 0.81 },
      confidence: 0.81,
    });
    expect(result.answers['mood']).toEqual({
      type: 'score',
      score: 1.05,
      legend: { '0': 'Calm', '1': 'Normal' },
      probabilities: { '0': 0.3, '1': 0.7 },
      confidence: 0.92,
    });
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 8 });
  });

  it('rejects a choice answer missing its probabilities or confidence', async () => {
    const noProbabilities = recorder(
      jsonResponse({ answers: { gate: { type: 'choice', choice: 'initiate', confidence: 0.9 } } }),
    );
    await expect(
      new CommandcodeJevProvider({ apiKey: 'k', fetchImpl: noProbabilities.fetchImpl }).judge(REQUEST),
    ).rejects.toThrow(/"gate" is missing a "probabilities" object/);

    const noConfidence = recorder(
      jsonResponse({ answers: { gate: { type: 'choice', choice: 'initiate', probabilities: {} } } }),
    );
    await expect(
      new CommandcodeJevProvider({ apiKey: 'k', fetchImpl: noConfidence.fetchImpl }).judge(REQUEST),
    ).rejects.toThrow(/"gate" has an invalid "confidence"/);
  });

  it('throws on a non-OK response with the status and trimmed body', async () => {
    const { fetchImpl } = recorder(
      jsonResponse('{"error":"invalid api key"}', { status: 401, statusText: 'Unauthorized' }),
    );
    const provider = new CommandcodeJevProvider({ apiKey: 'bad', fetchImpl });

    await expect(provider.judge(REQUEST)).rejects.toThrow(
      /HTTP 401 Unauthorized — \{"error":"invalid api key"\}/,
    );
  });

  it('surfaces the 422 validation body detail', async () => {
    const { fetchImpl } = recorder(
      jsonResponse('  body.questions.gate.criteria: required  ', {
        status: 422,
        statusText: 'Unprocessable Entity',
      }),
    );
    const provider = new CommandcodeJevProvider({ apiKey: 'k', fetchImpl });

    await expect(provider.judge(REQUEST)).rejects.toThrow(
      /HTTP 422 Unprocessable Entity — body\.questions\.gate\.criteria: required/,
    );
  });

  it('propagates a timeout/abort rejection', async () => {
    const fetchImpl = (async () => {
      throw new Error('The operation was aborted due to timeout');
    }) as typeof fetch;
    const provider = new CommandcodeJevProvider({ apiKey: 'k', fetchImpl });

    await expect(provider.judge(REQUEST)).rejects.toThrow(/aborted due to timeout/);
  });

  it('throws on an unknown answer discriminant', async () => {
    const { fetchImpl } = recorder(
      jsonResponse({ answers: { mystery: { type: 'vibe', value: 1 } } }),
    );
    const provider = new CommandcodeJevProvider({ apiKey: 'k', fetchImpl });

    await expect(provider.judge(REQUEST)).rejects.toThrow(/unknown type "vibe"/);
  });

  it('throws when the response lacks an answers object', async () => {
    const { fetchImpl } = recorder(jsonResponse({ model: 'typesafe/jev' }));
    const provider = new CommandcodeJevProvider({ apiKey: 'k', fetchImpl });

    await expect(provider.judge(REQUEST)).rejects.toThrow(/missing an "answers" object/);
  });
});
