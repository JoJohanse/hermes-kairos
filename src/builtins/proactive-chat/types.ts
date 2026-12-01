/**
 * Shared types for the proactive-chat plugin.
 *
 * This module is intentionally dependency-free: every other module in the
 * plugin imports its shapes from here so that the pure decision/emotion/queue
 * modules never pull in runtime singletons. The kernel does not import these
 * shapes: the plugin owns its config slice end-to-end (see `config.ts`).
 */

import type { ReciprocityState } from './reciprocity.js';

/** Per-session emotional state driving the deterministic interest score. */
export interface EmotionState {
  /** Pleasantness in `[0, 1]`; regresses toward `0.5` over time. */
  valence: number;
  /** Activation in `[0, 1]`; decays exponentially over time. */
  arousal: number;
  /** Unmet social desire in `[0, 1]`; grows with elapsed time. */
  socialNeed: number;
}

/** Outcome of the deterministic two-stage gate. */
export type DecisionOutcome = 'generate' | 'hold' | 'skip';

/** Hard guardrail that vetoed a proactive send. */
export type GuardrailVeto =
  | 'quiet_hours'
  | 'recent_activity'
  | 'cooldown'
  | 'hourly_cap'
  | 'daily_cap';

/** Every factor that contributed to (or vetoed) a decision, for observability. */
export interface DecisionBreakdown {
  valence: number;
  arousal: number;
  socialNeed: number;
  /** `(valence + arousal + 3 * socialNeed) / 5`. */
  intensity: number;
  /** Fitness of the current local time-of-day window. */
  timeFitness: number;
  /** `0.3` / `0.5` / `0.9` for short / medium / long silence. */
  silenceFactor: number;
  /** `max(0.1, 1 - sentThisHour / maxPerHour)`. */
  frequencyLimit: number;
  /** Minutes since the session's last message of any role. */
  silenceMinutes: number;
  sentThisHour: number;
  sentToday: number;
  /** Product of the four factors above. */
  score: number;
}

/**
 * A lightweight HOLD-band placeholder held in the delayed queue.
 *
 * Stubs deliberately carry no content: the HOLD band never spends an LLM call.
 * Content is generated only after a later tick promotes the stub to the send
 * threshold (see {@link ThoughtCandidate}).
 */
export interface HeldStub {
  sessionId: string;
  /** Time the stub was first enqueued (ms since epoch). */
  enqueuedAt: number;
  /** Most recently observed score (initialized at enqueue, refreshed on re-score). */
  scoreAtEnqueue: number;
  breakdown: DecisionBreakdown;
}

/** A generated, not-yet-sent (or just-sent) proactive thought. */
export interface ThoughtCandidate {
  sessionId: string;
  content: string;
  score: number;
  breakdown: DecisionBreakdown;
  /** Ids of the transcript messages fed to the LLM (provenance). */
  stimuli: string[];
  createdAt: number;
}

/** A local time-of-day window and its fitness weight. */
export interface ProactiveTimeWindow {
  /** Window start, minutes since local midnight (`0`-`1440`). */
  startMinute: number;
  /** Window end, minutes since local midnight (`0`-`1440`). */
  endMinute: number;
  /** Multiplier applied to the score inside this window. */
  fitness: number;
}

/** Quiet-hours window as `HH:MM` local clock strings. */
export interface ProactiveQuietHours {
  start: string;
  end: string;
}

/** Deterministic gate configuration. */
export interface ProactiveDecisionConfig {
  sendThreshold: number;
  holdThreshold: number;
  maxPerHour: number;
  maxPerDay: number;
  cooldownMinutes: number;
  noSendAfterActivityMinutes: number;
  quietHours: ProactiveQuietHours;
  /** Ordered time-of-day windows; unmatched times score `0`. */
  timeWindows: ProactiveTimeWindow[];
  /** Second-stage gate policy (deterministic score band vs. Jev judgment). */
  gate: ProactiveGateConfig;
  /** Which engine owns the send decision; see {@link ProactivePolicy}. */
  policy: ProactivePolicy;
  /** Adaptive silence threshold (the `utility` policy's `resume` timing). */
  reciprocity: ProactiveReciprocityConfig;
  /** The `utility` policy's lookahead and jitter. */
  utility: ProactiveUtilityConfig;
  /** Per-intent thresholds, quotas and timing. */
  intents: ProactiveIntentConfig;
}

/**
 * Which sending policy runs.
 *
 * - `score` (default): the original arithmetic score and its HOLD band.
 * - `utility-shadow`: run the utility policy beside `score` and record what it
 *   *would* have sent, without ever sending. The comparison basis for a switch.
 * - `utility`: the utility policy decides; `score`'s HOLD band is not used.
 */
export type ProactivePolicy = 'score' | 'utility-shadow' | 'utility';

/** Adaptive silence threshold configuration (design doc §6.4.2). */
export interface ProactiveReciprocityConfig {
  /** Threshold at the neutral prior; adaptive between a quarter and twice it. */
  baseSilenceHours: number;
  /** Lower clamp. */
  minSilenceHours: number;
  /** Upper clamp. */
  maxSilenceHours: number;
  /** Consecutive unanswered deliveries at which `resume` greetings stop. */
  maxUnanswered: number;
  /** EWMA step for the response rate. */
  ewmaAlpha: number;
  /** Silence after a `negative` label, in days. `0` disables. */
  negativeCooldownDays: number;
}

/**
 * What a proactive outreach is trying to accomplish (design doc §6.3.1).
 *
 * Phase 1 only produced `resume`. Phase 2 adds the five intents a digest can
 * propose; each one carries its own utility threshold, expiry and quota.
 */
export type OutreachIntent =
  | 'followup'
  | 'fulfillment'
  | 'event'
  | 'care'
  | 'share'
  | 'resume';

/** Per-intent timing, threshold and quota rules (design doc §6.3.1). */
export interface ProactiveIntentRuleConfig {
  /** Utility a send of this intent must reach. */
  threshold: number;
  /** Hard ceiling of sends of this intent per trailing day; `0` means "none". */
  dailyCap: number;
  /** Hard ceiling per trailing week; `0` means "none". */
  weeklyCap: number;
  /** Default candidate lifetime for this intent, in hours. */
  expireHours: number;
  /** Earliest offset from the digest that a candidate of this intent may send. */
  notBeforeMinutes: number;
  /** Whether a consecutive-unanswered mute silences this intent. */
  muteable: boolean;
  /** Cold-start prior for this intent's response rate. */
  prior: number;
}

/** Every intent's rules, keyed by intent. */
export type ProactiveIntentConfig = Record<OutreachIntent, ProactiveIntentRuleConfig>;

/**
 * Rhythm and cross-session heat (design doc §6.2.4, §6.4.4).
 *
 * `enabled` governs the learned histogram only; the busy guard and boundary
 * bonus are part of the same phase but live under `enabled` too, because a
 * deployment that wants phase-1 behaviour back must be able to turn the whole
 * moment-quality extension off with one switch.
 */
export interface ProactiveRhythmConfig {
  /** When false, `rhythm` and `heat` are both 1 and nothing is learned. */
  enabled: boolean;
  /** Half-life of the 168-cell histogram, in days. */
  halfLifeDays: number;
}

/**
 * Conversation-digest configuration (design doc §6.2.3).
 *
 * The digest is the phase-2 content signal: one LLM call per finished
 * conversation segment, replacing the per-tick emotion assessment.
 */
export interface ProactiveDigestConfig {
  /** When false, no digest is ever requested and `resume` stays the only intent. */
  enabled: boolean;
  /** Wait this long after a host turn before summarising, so a burst is one call. */
  debounceMinutes: number;
  /** Transcript messages fed to the digest model. */
  historyMessages: number;
  /** Maximum characters of a summary, reason or condition. */
  maxSummaryChars: number;
}

/**
 * An unfinished matter the digest found in the conversation (design doc §6.2.3).
 *
 * Kept for the follow-up path: an open loop is *why* a `followup` candidate
 * exists, and its trigger tells a later phase when the loop becomes actionable.
 */
export interface OpenLoop {
  kind: 'promise' | 'question' | 'plan' | 'pending_user';
  summary: string;
  /** Transcript message ids that support it; every id must be in the input. */
  evidence: string[];
  trigger?: {
    type: 'time' | 'event' | 'none';
    /** Offset from the digest, in minutes (time triggers only). */
    atMinutes?: number;
    /** ≤ `digest.maxSummaryChars` characters, for event triggers. */
    condition?: string;
  };
  /** Absolute time this loop stops being worth raising (ms since epoch). */
  deadlineAt?: number;
}

/** Lifecycle of an {@link OutreachCandidate} (design doc §6.3.2). */
export type CandidateState =
  | 'proposed'
  | 'eligible'
  | 'deferred'
  | 'sent'
  | 'resolved'
  | 'dropped';

/** One outreach proposal the digest produced, and its journey to a send. */
export interface OutreachCandidate {
  id: string;
  sessionId: string;
  /** Never `resume`: a silence greeting is fallback, not a candidate. */
  intent: Exclude<OutreachIntent, 'resume'>;
  /** Why reaching out now makes sense; ≤ `digest.maxSummaryChars`. */
  reason: string;
  /**
   * Transcript message ids (never text) that ground the reason.
   *
   * Empty is legal for exactly one kind of candidate — an `event` raised by an
   * external event (contract v4), whose grounding is the event itself rather than
   * a transcript line. `source: 'event'` marks it; a digest candidate with no
   * evidence is still dropped by `parseDigest`, so the evidence gate is intact.
   */
  evidence: string[];
  /** Where the proposal came from. Absent means the digest. */
  source?: 'digest' | 'event';
  createdAt: number;
  notBefore: number;
  expireAt: number;
  /** Ranking weight in `[0, 1]` from the digest. */
  priority: number;
  state: CandidateState;
  /** When a `deferred` candidate becomes eligible again (gate `defer`). */
  deferUntil?: number;
  /** How often the gate has answered `silent` for it. */
  silentCount?: number;
}

/** The `utility` policy's configuration (design doc §6.4.1). */
export interface ProactiveUtilityConfig {
  /** How far ahead to compare moment quality, in minutes. */
  lookaheadMinutes: number;
  /** How much better a future moment must be to justify waiting. */
  margin: number;
  /** Upper bound of the deterministic per-day send delay, in minutes. */
  jitterMinutes: number;
}

/**
 * Which engine owns the "should we speak?" decision.
 *
 * - `score` (default): the deterministic score band decides, exactly as before.
 * - `jev`: when the score would not already skip, a single batched Jev
 *   judgment re-vets the decision (fail-open to the score banding).
 * - `llm`: the same insertion point, but the decision is asked of the plugin's
 *   ordinary LLM provider with a strict JSON contract (fail-open likewise).
 */
export type ProactiveGateMode = 'score' | 'jev' | 'llm';

/** Gate configuration (see {@link ProactiveGateMode}). */
export interface ProactiveGateConfig {
  mode: ProactiveGateMode;
  /** Minimum `initiate` probability for a Jev `initiate` answer to send. */
  jevThreshold: number;
  /**
   * Minimum gap between two gate judgments of one session. A verdict is reused
   * while the state the gate saw is unchanged; it is asked again sooner only
   * after a user message or a delivery. `0` asks on every eligible tick.
   */
  minIntervalMinutes: number;
}

/**
 * Time-zone configuration.
 *
 * Empty fields mean "the server's own clock", which is what every time-of-day
 * rule used before this section existed.
 */
export interface ProactiveTimezoneConfig {
  /**
   * IANA zone the user lives in (`Asia/Shanghai`), driving quiet hours, time
   * windows and the time-of-day label. Empty means server-local time.
   */
  user: string;
}

/** Emotion dynamics configuration. */
export interface ProactiveEmotionConfig {
  decayRatePerHour: number;
  socialNeedGrowthPerHour: number;
  /**
   * Floor below which `arousal` never decays, keeping long idle sessions
   * reachable instead of fading to zero.
   */
  arousalFloor: number;
  /** When true, a single LLM assessment call is merged into the evolved state. */
  useLlmAssessment: boolean;
  /** `arousal` boost applied when the user messages the agent. */
  userMessageArousalBump: number;
  /** `socialNeed` is capped to this value when the user messages the agent. */
  interactionSocialNeedReset: number;
}

/** Plugin-state persistence configuration. */
export interface ProactivePersistenceConfig {
  /** When false, plugin state is neither loaded nor saved. */
  enabled: boolean;
  /** Heartbeats between periodic saves (in addition to teardown/deliver saves). */
  saveIntervalTicks: number;
}

/** Context-bundle configuration. */
export interface ProactiveContextConfig {
  historyTailMessages: number;
}

/**
 * Who owns content generation for a proactive outreach.
 *
 * - `self`: this plugin asks the thought-engine LLM for content and delivers it
 *   via `ctx.send` (the original, and default, behavior).
 * - `delegate`: the plugin decides *whether* to reach out and emits a directive
 *   for an external agent (e.g. the hermes-agent bridge) to compose and speak
 *   the message itself. No thought-engine LLM call and no `ctx.send`.
 */
export type ProactiveDeliveryMode = 'self' | 'delegate';

/** Delivery-mode configuration. */
export interface ProactiveDeliveryConfig {
  mode: ProactiveDeliveryMode;
}

/** Delayed (held) candidate queue configuration. */
export interface ProactiveDelayedQueueConfig {
  maxSize: number;
  maxAgeHours: number;
}

/** Persona configuration for the thought-generation prompt. */
export interface ProactivePersonaConfig {
  systemPrompt: string;
}

/**
 * Outcome feedback configuration.
 *
 * The append-only `jev-outcomes.jsonl` stream is always on (like the audit
 * stream it is never snapshotted); this slice only tunes how long an outreach
 * stays open before a sweep resolves it as `ignored`.
 */
export interface ProactiveOutcomesConfig {
  /** Hours a delivery stays pending before being resolved as `ignored`. */
  engagementWindowHours: number;
}

/** Heartbeat scheduling configuration. */
export interface ProactiveHeartbeatConfig {
  intervalMs: number;
}

/** Fully resolved proactive-chat configuration. */
export interface ProactiveChatResolvedConfig {
  enabled: boolean;
  heartbeat: ProactiveHeartbeatConfig;
  decision: ProactiveDecisionConfig;
  emotion: ProactiveEmotionConfig;
  context: ProactiveContextConfig;
  delayedQueue: ProactiveDelayedQueueConfig;
  persona: ProactivePersonaConfig;
  persistence: ProactivePersistenceConfig;
  delivery: ProactiveDeliveryConfig;
  outcomes: ProactiveOutcomesConfig;
  timezone: ProactiveTimezoneConfig;
  digest: ProactiveDigestConfig;
  rhythm: ProactiveRhythmConfig;
}

/** Payload for the `proactive:thought` event (emitted when a thought is sent). */
export interface ProactiveThoughtEvent {
  sessionId: string;
  content: string;
  score: number;
  breakdown: DecisionBreakdown;
  stimuli: string[];
  timestamp: number;
  /** What the outreach was for; absent means the `resume` fallback. */
  intent?: OutreachIntent;
  /** The digest candidate behind it, when there was one. */
  candidateId?: string;
}

/**
 * Payload for the `proactive:delegate` event (delivery mode `delegate`).
 *
 * Emitted instead of `proactive:thought` when the plugin has decided to reach
 * out but delegates composition/delivery to an external agent: `directive` is a
 * plain-template instruction (no LLM) the delegate uses to author the message.
 */
export interface ProactiveDelegateEvent {
  sessionId: string;
  directive: string;
  score: number;
  breakdown: DecisionBreakdown;
  /** What the outreach was for; absent means the `resume` fallback. */
  intent?: OutreachIntent;
  /** The digest candidate behind it, when there was one. */
  candidateId?: string;
}

/**
 * Payload for the `proactive:held` event.
 *
 * No `content` is included: HOLD-band stubs are queued without an LLM call, so
 * there is nothing generated yet.
 */
export interface ProactiveHeldEvent {
  sessionId: string;
  score: number;
  breakdown: DecisionBreakdown;
  queueSize: number;
  /** Whether the stub was accepted into the queue. */
  accepted: boolean;
}

/** Payload for the `proactive:skipped` event. */
export interface ProactiveSkippedEvent {
  sessionId: string;
  reason: string;
}

/** Payload for the `proactive:delegate-failed` event (delegate delivery rejected). */
export interface ProactiveDelegateFailedEvent {
  sessionId: string;
  reason: string;
}

/** Payload for the `proactive:delivery-failed` event (`self` delivery rejected). */
export interface ProactiveDeliveryFailedEvent {
  sessionId: string;
  reason: string;
}

/**
 * Payload for the `jev:error` event.
 *
 * Emitted when the configured gate fails (transport error, malformed answer,
 * unparseable LLM JSON, ...). The tick falls back to the legacy score banding
 * (fail-open) and survives. The event name is retained for back-compat; `source`
 * distinguishes the Jev backend from the `llm` gate.
 */
export interface ProactiveJevErrorEvent {
  sessionId: string;
  reason: string;
  source: 'jev' | 'llm';
}

/**
 * Payload for the `outcome:resolved` event.
 *
 * Emitted once per `delivered` line when it is resolved `engaged` or `ignored`.
 * Contains no message text.
 */
export interface ProactiveOutcomeResolvedEvent {
  sessionId: string;
  outcome: 'engaged' | 'ignored' | 'negative';
  latencyMs: number;
}

/**
 * Delivery payload handed to a {@link ProactiveDeliveryHandler}.
 *
 * `inject` carries the delegate directive (external agent composes the message);
 * `send` carries plugin-generated content (`self`/verbatim mode). `breakdown` is
 * intentionally `unknown` so the plugin stays decoupled from transport shapes;
 * bridge consumers can re-narrow it.
 */
export interface ProactiveDeliveryPayload {
  kind: 'inject' | 'send';
  sessionId: string;
  directive?: string;
  content?: string;
  score: number;
  breakdown: unknown;
}

/**
 * Awaited delivery transport. The bridge injects one that POSTs to its callback
 * URL. When it rejects, the plugin surfaces `*-failed` and does **not** record a
 * send slot, so the next tick can retry.
 */
export type ProactiveDeliveryHandler = (payload: ProactiveDeliveryPayload) => Promise<void>;

/** Current schema version for {@link ProactiveChatSnapshot}. */
export const PROACTIVE_CHAT_SNAPSHOT_VERSION = 2;

/**
 * Cap on the persisted text of the last outreach.
 *
 * The brief hands the delegate "do not repeat your last outreach", and the
 * reaction labeller needs to know what was said. Only this one string is kept,
 * and only this long (design doc §6.5.2).
 */
export const LAST_OUTREACH_TEXT_MAX_CHARS = 200;

/** The version-1 shape, still read (migrated in place on restore). */
export const PROACTIVE_CHAT_SNAPSHOT_VERSION_V1 = 1;

/** Persisted per-session plugin state. */
export interface ProactivePersistedSession {
  /** Emotion state as stored (not yet evolved to reload time). */
  emotion: EmotionState;
  /** Proactive send timestamps (ms since epoch). */
  sends: number[];
  /** Held HOLD-band stubs (only the `score` policy fills this). */
  queue: HeldStub[];
  /**
   * Reciprocity state (v2). Absent in a v1 entry and on a session that has never
   * seen an outcome or a delivery; absence means "cold start".
   */
  reciprocity?: ReciprocityState;
  /**
   * Last wall-clock time this session was observed at, so a dormant entry knows
   * how long it has been asleep and when to expire. Absent in v1.
   */
  lastSeenAt?: number;
  /**
   * Phase 2 (additive to schema version 2 — every field is optional, so a v2
   * file written by phase 1 still loads): the open loops and candidates the last
   * digest produced, and the text of the last outreach (for the "do not repeat"
   * constraint and reaction labelling). Text is capped by
   * `digest.maxSummaryChars` / {@link LAST_OUTREACH_TEXT_MAX_CHARS}.
   */
  openLoops?: OpenLoop[];
  candidates?: OutreachCandidate[];
  lastOutreachText?: string;
  /** When the last deliverable outreach went out, for reaction labelling. */
  lastOutreachAt?: number;
  /** Learned per-intent response priors (design doc §6.3.5). */
  intentPriors?: Record<string, number>;
  /**
   * The 168-cell rhythm histogram (design doc §6.2.4). PRIVACY: counts only —
   * never the messages they were counted from.
   */
  rhythm?: { counts: number[]; samples: number; updatedAt: number };
  /**
   * Intent-tagged send timestamps inside the trailing week, backing the hard
   * per-intent quotas. Without them a restart would silently reset every quota.
   */
  intentSends?: Array<{ at: number; intent: string }>;
}

/**
 * On-disk snapshot of all proactive-chat per-session state.
 *
 * Written by `JsonStore` under `<dataDir>/proactive-chat.json`. On restore the
 * plugin prunes time-sensitive entries and evolves emotions forward by the
 * wall-clock gap since `savedAt`.
 *
 * Version 2 adds `reciprocity` and `lastSeenAt`; a version-1 file is read as v2
 * with the new fields defaulted (`emotion`, `sends` and `queue` carry over
 * untouched). A version above the current one, or a broken envelope, warns and
 * starts fresh.
 */
export interface ProactiveChatSnapshot {
  version: typeof PROACTIVE_CHAT_SNAPSHOT_VERSION;
  /** Wall-clock time the snapshot was taken (ms since epoch). */
  savedAt: number;
  sessions: Record<string, ProactivePersistedSession>;
}

/** The version-1 envelope, as an older build wrote it. */
export interface ProactiveChatSnapshotV1 {
  version: typeof PROACTIVE_CHAT_SNAPSHOT_VERSION_V1;
  savedAt: number;
  sessions: Record<
    string,
    Omit<
      ProactivePersistedSession,
      'reciprocity' | 'lastSeenAt' | 'openLoops' | 'candidates' | 'lastOutreachText' | 'lastOutreachAt'
    >
  >;
}

/** Either version, as read off disk before migration. */
export type ProactiveChatSnapshotAny = ProactiveChatSnapshot | ProactiveChatSnapshotV1;

/** Whether a raw entry is a well-formed v2 session record. */
export function isProactivePersistedSession(value: unknown): value is ProactivePersistedSession {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['emotion'] === 'object' &&
    record['emotion'] !== null &&
    Array.isArray(record['sends'])
  );
}
