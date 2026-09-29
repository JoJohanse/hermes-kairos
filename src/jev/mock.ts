import type { JevProvider, JudgmentRequest, JudgmentResult } from './types.js';

/** Options for {@link MockJevProvider}. */
export interface MockJevOptions {
  /**
   * Scripted results, consumed one per `judge()` call in order; the last one
   * repeats once the script is exhausted. A bare result acts as a single-entry
   * script; omitting it yields empty answers.
   */
  results?: JudgmentResult | JudgmentResult[];
}

/**
 * Deterministic, network-free Jev provider for tests and local development.
 * Records every request so tests can assert the exact batched payload.
 */
export class MockJevProvider implements JevProvider {
  /** Every request received, in order. */
  readonly requests: JudgmentRequest[] = [];
  readonly #results: JudgmentResult[];
  #calls = 0;

  constructor(options: MockJevOptions = {}) {
    const { results } = options;
    this.#results = results === undefined ? [] : Array.isArray(results) ? [...results] : [results];
  }

  async judge(req: JudgmentRequest): Promise<JudgmentResult> {
    this.requests.push(req);
    const index = Math.min(this.#calls, this.#results.length - 1);
    this.#calls += 1;
    const scripted = index >= 0 ? this.#results[index] : undefined;
    return scripted ?? { answers: {} };
  }
}
