import type { JevAnswer, JevProvider, JudgmentRequest, JudgmentResult, JudgmentUsage } from './types.js';

/** Default Jev endpoint (commandcode.ai). */
export const DEFAULT_JEV_BASE_URL = 'https://api.commandcode.ai/provider/v1/systemone';

/** Default Jev model id. */
export const DEFAULT_JEV_MODEL = 'typesafe/jev';

/** Default per-request timeout in milliseconds (measured Jev latency ~1.7–3.2s). */
export const DEFAULT_JEV_REQUEST_TIMEOUT_MS = 5_000;

/** Options for {@link CommandcodeJevProvider}. */
export interface CommandcodeJevOptions {
  /** Endpoint URL. Trailing slashes are tolerated. */
  baseURL?: string;
  /** Bearer API key. */
  apiKey: string;
  /** Model id. Defaults to {@link DEFAULT_JEV_MODEL}. */
  model?: string;
  /** Per-request timeout in milliseconds. Defaults to {@link DEFAULT_JEV_REQUEST_TIMEOUT_MS}. */
  requestTimeoutMs?: number;
  /** Injectable fetch implementation (defaults to the global `fetch`). */
  fetchImpl?: typeof fetch;
}

interface JevRawResponse {
  model?: unknown;
  answers?: unknown;
  usage?: unknown;
}

/**
 * Jev provider for the commandcode.ai `systemone` endpoint.
 *
 * Mirrors `OpenAICompatibleProvider`: global `fetch`, `AbortSignal.timeout`,
 * non-OK responses surfaced as errors that include the status and a trimmed
 * body (the 422 validation error names the offending field), and no retries.
 */
export class CommandcodeJevProvider implements JevProvider {
  readonly #baseURL: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #requestTimeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: CommandcodeJevOptions) {
    this.#baseURL = (options.baseURL ?? DEFAULT_JEV_BASE_URL).replace(/\/+$/, '');
    this.#apiKey = options.apiKey;
    this.#model = options.model ?? DEFAULT_JEV_MODEL;
    const timeout = options.requestTimeoutMs ?? DEFAULT_JEV_REQUEST_TIMEOUT_MS;
    this.#requestTimeoutMs =
      Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_JEV_REQUEST_TIMEOUT_MS;
    const impl = options.fetchImpl ?? globalThis.fetch;
    if (typeof impl !== 'function') {
      throw new Error(
        'CommandcodeJevProvider: global fetch is unavailable; pass fetchImpl or run Node >= 18',
      );
    }
    this.#fetch = impl;
  }

  /** POST one batched judgment and parse the typed answers. */
  async judge(req: JudgmentRequest): Promise<JudgmentResult> {
    const body = {
      model: this.#model,
      state: req.state,
      questions: req.questions,
    };

    const response = await this.#fetch(this.#baseURL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.#apiKey === '' ? {} : { authorization: `Bearer ${this.#apiKey}` }),
      },
      body: JSON.stringify(body),
      // The timer only starts when `fetch` is called, so an injected fetch impl
      // (tests) never opens a real network connection.
      signal: AbortSignal.timeout(this.#requestTimeoutMs),
    });

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim();
      throw new Error(
        `CommandcodeJevProvider: HTTP ${response.status} ${response.statusText}${
          detail === '' ? '' : ` — ${detail}`
        }`,
      );
    }

    const data = (await response.json()) as JevRawResponse;
    return parseJudgmentResponse(data);
  }
}

function parseJudgmentResponse(data: unknown): JudgmentResult {
  if (typeof data !== 'object' || data === null) {
    throw new Error('CommandcodeJevProvider: response was not a JSON object');
  }
  const record = data as Record<string, unknown>;
  const rawAnswers = record['answers'];
  if (typeof rawAnswers !== 'object' || rawAnswers === null || Array.isArray(rawAnswers)) {
    throw new Error('CommandcodeJevProvider: response is missing an "answers" object');
  }

  const answers: Record<string, JevAnswer> = {};
  for (const [id, raw] of Object.entries(rawAnswers as Record<string, unknown>)) {
    answers[id] = parseAnswer(raw, id);
  }

  const usage = parseUsage(record['usage']);
  return usage === undefined ? { answers } : { answers, usage };
}

function parseAnswer(raw: unknown, id: string): JevAnswer {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`CommandcodeJevProvider: answer "${id}" was not an object`);
  }
  const record = raw as Record<string, unknown>;
  const type = record['type'];

  if (type === 'noul') {
    const noul = record['noul'];
    if (typeof noul !== 'number' || !Number.isFinite(noul)) {
      throw new Error(`CommandcodeJevProvider: answer "${id}" has an invalid "noul"`);
    }
    return { type: 'noul', noul };
  }

  if (type === 'choice') {
    const choice = record['choice'];
    if (typeof choice !== 'string') {
      throw new Error(`CommandcodeJevProvider: answer "${id}" has an invalid "choice"`);
    }
    const probabilities = record['probabilities'];
    if (typeof probabilities !== 'object' || probabilities === null || Array.isArray(probabilities)) {
      throw new Error(`CommandcodeJevProvider: answer "${id}" is missing a "probabilities" object`);
    }
    const confidence = record['confidence'];
    if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
      throw new Error(`CommandcodeJevProvider: answer "${id}" has an invalid "confidence"`);
    }
    return {
      type: 'choice',
      choice,
      probabilities: numberMap(probabilities),
      confidence,
    };
  }

  if (type === 'score') {
    const score = record['score'];
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new Error(`CommandcodeJevProvider: answer "${id}" has an invalid "score"`);
    }
    return {
      type: 'score',
      score,
      legend: stringMap(record['legend']),
      probabilities: numberMap(record['probabilities']),
      confidence: numberOrZero(record['confidence']),
    };
  }

  throw new Error(
    `CommandcodeJevProvider: answer "${id}" has an unknown type ${JSON.stringify(type)}`,
  );
}

function parseUsage(raw: unknown): JudgmentUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const usage: JudgmentUsage = {};
  const inputTokens = record['input_tokens'];
  const outputTokens = record['output_tokens'];
  if (typeof inputTokens === 'number' && Number.isFinite(inputTokens)) {
    usage.inputTokens = inputTokens;
  }
  if (typeof outputTokens === 'number' && Number.isFinite(outputTokens)) {
    usage.outputTokens = outputTokens;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** Coerce a raw map into a `Record<string, number>`, dropping non-finite entries. */
function numberMap(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
  }
  return result;
}

/** Coerce a raw map into a `Record<string, string>`, dropping non-string entries. */
function stringMap(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

function numberOrZero(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}
