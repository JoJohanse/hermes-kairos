/**
 * Types for the Jev judgment provider (KairosGate).
 *
 * Jev is an LLM-backed "second opinion" service: unlike a text completion, it
 * answers a fixed set of typed questions over a supplied state object. The
 * module is intentionally dependency-free — pure shapes only — mirroring
 * `src/llm/types.ts` so providers and consumers share one vocabulary.
 */

/** A yes/no-ish probability question (`noul`). */
export interface JevNoulQuestion {
  type: 'noul';
  instructions: string;
  /** Optional human labels for the true/false poles. */
  criteria?: { true?: string; false?: string };
}

/** A single-choice question over a fixed option set. */
export interface JevChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** Option value → description (a `null` description is allowed). */
  criteria: Record<string, string | null>;
}

/** An ordered-level scoring question (`criteria` is 2–10 ordered levels). */
export interface JevScoreQuestion {
  type: 'score';
  instructions: string;
  /** Ordered levels, calmest/lowest first. */
  criteria: string[];
}

/** Every question shape Jev understands; discriminate on `type`. */
export type JevQuestion = JevNoulQuestion | JevChoiceQuestion | JevScoreQuestion;

/** Answer to a {@link JevNoulQuestion} (a single probability; no confidence). */
export interface JevNoulAnswer {
  type: 'noul';
  noul: number;
}

/** Answer to a {@link JevChoiceQuestion}. */
export interface JevChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

/** Answer to a {@link JevScoreQuestion} (probability-weighted score). */
export interface JevScoreAnswer {
  type: 'score';
  /** Probability-weighted level, may fall between two levels. */
  score: number;
  /** Level index (as a string) → level label. */
  legend: Record<string, string>;
  /** Level index (as a string) → probability. */
  probabilities: Record<string, number>;
  confidence: number;
}

/** Every answer shape Jev returns; discriminate on `type`. */
export type JevAnswer = JevNoulAnswer | JevChoiceAnswer | JevScoreAnswer;

/** Token accounting returned alongside answers. */
export interface JudgmentUsage {
  inputTokens?: number;
  outputTokens?: number;
}

/** A single batched judgment request. */
export interface JudgmentRequest {
  /** Plain facts the questions are judged against; a string or an object. */
  state: string | Record<string, unknown>;
  /** Questions keyed by id. */
  questions: Record<string, JevQuestion>;
}

/** Result of {@link JevProvider.judge}. */
export interface JudgmentResult {
  answers: Record<string, JevAnswer>;
  usage?: JudgmentUsage;
}

/** Pluggable Jev backend. Implementations must not require runtime deps. */
export interface JevProvider {
  /** Judge the given questions against the supplied state. */
  judge(req: JudgmentRequest): Promise<JudgmentResult>;
}
