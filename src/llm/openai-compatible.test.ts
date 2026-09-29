import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from './openai-compatible.js';

/** Build a JSON `Response` for an injectable fetch stub. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Provider wired to a canned response body. */
function providerReturning(body: unknown): OpenAICompatibleProvider {
  const fetchImpl = (async () => jsonResponse(body)) as unknown as typeof fetch;
  return new OpenAICompatibleProvider({
    baseURL: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'test-model',
    fetchImpl,
  });
}

describe('OpenAICompatibleProvider usage parsing', () => {
  it('maps prompt_tokens/completion_tokens onto CompletionUsage when present', async () => {
    const provider = providerReturning({
      choices: [{ message: { content: 'hello' } }],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    });

    const result = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });

    expect(result).toEqual({ content: 'hello', usage: { inputTokens: 12, outputTokens: 3 } });
  });

  it('omits usage when the response body carries none', async () => {
    const provider = providerReturning({ choices: [{ message: { content: 'hello' } }] });

    const result = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });

    expect(result).toEqual({ content: 'hello' });
  });

  it('omits usage when the usage object is incomplete', async () => {
    const provider = providerReturning({
      choices: [{ message: { content: 'hello' } }],
      usage: { prompt_tokens: 12 },
    });

    const result = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });

    expect(result).toEqual({ content: 'hello' });
  });
});
