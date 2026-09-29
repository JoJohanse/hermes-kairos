import type { CompletionRequest, CompletionResult, CompletionUsage } from './types.js';

/** Usage reported by {@link MockProvider} when not overridden. */
export const DEFAULT_MOCK_USAGE: CompletionUsage = { inputTokens: 10, outputTokens: 5 };

/** Options for {@link MockProvider}. */
export interface MockProviderOptions {
  /** Canned response text. */
  response?: string;
  /** Optional hook to observe requests in tests. */
  onComplete?: (req: CompletionRequest) => void;
  /** Fixed token usage to report. Defaults to {@link DEFAULT_MOCK_USAGE}. */
  usage?: CompletionUsage;
}

/**
 * Deterministic provider returning a fixed response. Used by tests and local
 * development without network access.
 */
export class MockProvider {
  readonly #response: string;
  readonly #onComplete: ((req: CompletionRequest) => void) | undefined;
  readonly #usage: CompletionUsage;
  /** Every request received, in order. */
  readonly requests: CompletionRequest[] = [];

  constructor(options: MockProviderOptions = {}) {
    this.#response = options.response ?? 'mock response';
    this.#onComplete = options.onComplete;
    this.#usage = options.usage ?? DEFAULT_MOCK_USAGE;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(req);
    this.#onComplete?.(req);
    return { content: this.#response, usage: this.#usage };
  }
}
