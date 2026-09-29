/**
 * Per-session heartbeat pipeline.
 *
 * A single `tick(session, now)` runs the full evaluation chain for one session:
 * hard guardrail vetoes → optional LLM emotion assessment → deterministic
 * decision → HOLD enqueue / stub promotion / delivery. Everything the pipeline
 * touches (clock, emotion state, queue, send history, LLM, context bundle,
 * outbound send, event emission, persistence, stop flag) arrives through
 * {@link HeartbeatDeps}, so the ordering invariants are testable at this seam
 * without booting the runtime.
 *
 * The caller owns the plugin-level concerns: the `enabled` gate, one shared
 * clock read per tick, session iteration (including the stopped check between
 * sessions) and the reentrancy guard. `tick` deliberately does not guard itself.
 */

import type { Message, Session } from '../../core/types.js';
import type { JevAnswer, JevProvider, JevQuestion, JudgmentResult } from '../../jev/types.js';
import type { LLMProvider } from '../../llm/types.js';
import type { ContextBundle } from './context.js';
import {
  decide,
  evaluateGuardrails,
  ONE_DAY_MS,
  ONE_HOUR_MS,
  type DecisionResult,
  type GuardrailInput,
} from './decision.js';
import { buildDelegateDirective } from './delegate.js';
import type { RescoreResult } from './delayed-queue.js';
import { mergeEmotionAssessment, parseEmotionAssessment } from './emotion.js';
import type { JevAuditEntry, JevAuditSink } from './jev-audit.js';
import { EMOTION_ASSESSMENT_INSTRUCTION } from './prompts.js';
import { generateThought, serializeContext, type ThoughtEngineResult } from './thought-engine.js';
import type {
  DecisionOutcome,
  EmotionState,
  HeldStub,
  ProactiveChatResolvedConfig,
  ProactiveDelegateEvent,
  ProactiveDelegateFailedEvent,
  ProactiveDeliveryFailedEvent,
  ProactiveDeliveryHandler,
  ProactiveDeliveryPayload,
  ProactiveHeldEvent,
  ProactiveJevErrorEvent,
  ProactiveSkippedEvent,
  ProactiveThoughtEvent,
  ThoughtCandidate,
} from './types.js';

/** Payload types for every event the pipeline can emit. */
export interface HeartbeatEvents {
  'proactive:skipped': ProactiveSkippedEvent;
  'proactive:held': ProactiveHeldEvent;
  'proactive:delegate': ProactiveDelegateEvent;
  'proactive:delegate-failed': ProactiveDelegateFailedEvent;
  'proactive:thought': ProactiveThoughtEvent;
  'proactive:delivery-failed': ProactiveDeliveryFailedEvent;
  'jev:error': ProactiveJevErrorEvent;
}

/** Everything one heartbeat pipeline needs; all I/O is injected. */
export interface HeartbeatDeps {
  /** Resolved pipeline configuration. */
  config: ProactiveChatResolvedConfig;
  /** Injectable clock — used for the post-send slot timestamp in self delivery. */
  now: () => number;
  /** Per-session emotion state. Real `EmotionStore` satisfies this structurally. */
  emotion: {
    get(sessionId: string, atMs?: number): EmotionState;
    set(sessionId: string, state: EmotionState): void;
  };
  /** HOLD-band queue. Real `DelayedQueue` satisfies this structurally. */
  queue: {
    rescore(sessionId: string, score: number, sendThreshold: number): RescoreResult;
    enqueue(stub: HeldStub): boolean;
    size(sessionId: string): number;
  };
  /**
   * Proactive send timestamps. `recent` is a MUTATING query: it prunes the
   * stored window in place (mirrors the plugin's `#recentSends` contract).
   */
  sends: {
    recent(sessionId: string, now: number): number[];
    record(sessionId: string, at: number): void;
  };
  /** LLM used for the optional emotion assessment and thought generation. */
  llm: LLMProvider;
  /** Optional Jev judgment provider (KairosGate); absence disables the Jev gate. */
  jev?: JevProvider;
  /** Optional append-only audit sink; present only when the gate mode is `jev`. */
  audit?: JevAuditSink;
  /** Context bundle builder (history tail bound by the plugin). */
  bundle: (sessionId: string, emotion: EmotionState, now: number) => ContextBundle | undefined;
  /** Sanctioned outbound path (`ctx.send`). */
  send: (sessionId: string, content: string) => Promise<Message>;
  /** Emit one of the pipeline's events. */
  emit: <K extends keyof HeartbeatEvents & string>(topic: K, payload: HeartbeatEvents[K]) => void;
  /** Awaited delivery transport; absent means the event-bus fallback. */
  deliveryHandler?: ProactiveDeliveryHandler;
  /** Post-send persistence hook (the plugin no-ops it when persistence is off). */
  persist?: () => void;
  /** Whether the owning plugin has been torn down. */
  isStopped: () => boolean;
}

/**
 * The per-session heartbeat pipeline.
 *
 * Constructed once per plugin init (after the emotion store and queue exist) and
 * discarded on teardown.
 */
export class Heartbeat {
  readonly #deps: HeartbeatDeps;

  constructor(deps: HeartbeatDeps) {
    this.#deps = deps;
  }

  /**
   * Evaluate one session tick: guardrail vetoes → optional LLM emotion
   * assessment → deterministic decision → HOLD/promotion/delivery.
   *
   * The CALLER guarantees no overlapping tick for the same plugin (the plugin's
   * reentrancy guard); `tick` does not guard itself.
   */
  async tick(session: Session, now: number): Promise<void> {
    const { config, queue } = this.#deps;

    // Sessions with no user message are not candidates. This fires before any
    // `emotion.get` so user-less sessions never create an emotion-store entry
    // (the plugin's snapshot prune relies on pristine-default states).
    if (!session.messages.some((message) => message.role === 'user')) return;

    // Evolve the in-memory emotion state on every tick — even vetoed ones — so
    // long-run dynamics (growing socialNeed, decaying arousal) accumulate.
    let emotion: EmotionState = this.#deps.emotion.get(session.id, now);

    const sends = this.#deps.sends.recent(session.id, now);
    const lastSendAt = sends.length > 0 ? sends[sends.length - 1] : undefined;
    const guardrails: GuardrailInput = {
      now,
      lastMessageAt: session.lastActivityAt,
      lastProactiveSendAt: lastSendAt,
      sentThisHour: sends.filter((at) => now - at < ONE_HOUR_MS).length,
      sentToday: sends.filter((at) => now - at < ONE_DAY_MS).length,
      config: config.decision,
    };

    // 1. Hard guardrails first: a vetoed tick never spends an LLM call.
    const veto = evaluateGuardrails(guardrails);
    if (veto !== null) {
      this.#emitSkipped(session.id, veto);
      return;
    }

    // 2. Optional LLM emotion assessment, only once guardrails have passed.
    if (config.emotion.useLlmAssessment) {
      const assessed = await this.#assessEmotion(session, emotion, now);
      if (this.#deps.isStopped()) return;
      if (assessed) {
        // The user may have messaged while the assessment was in flight, and
        // the message handler couples the *current* stored state. Re-read it so
        // the merge builds on that fresh state instead of the stale pre-await
        // snapshot, which would otherwise clobber the coupling.
        const current = this.#deps.emotion.get(session.id, now);
        emotion = mergeEmotionAssessment(current, assessed);
        this.#deps.emotion.set(session.id, emotion);
      }
    }

    const decision = decide({ emotion, ...guardrails });

    // 2b. Optional Jev gate (KairosGate): one batched judgment that can override
    //     a non-skip banded outcome. Fail-open: any failure leaves `decision`
    //     untouched. A legacy skip (< holdThreshold) never spends a Jev call.
    //     The mode/provider check stays synchronous so the default `score` mode
    //     adds no await to the pipeline.
    let gateOverride: DecisionOutcome | undefined;
    if (config.decision.gate.mode === 'jev' && this.#deps.jev !== undefined) {
      gateOverride = await this.#applyJevGate(session, emotion, decision, now, guardrails);
    }

    // 3. Promote held stubs whose fresh score reached the promotion threshold.
    //    This is the only place HOLD-band work spends an LLM call. When the gate
    //    weighed in, its verdict owns promotion regardless of the deterministic
    //    score: `generate` forces a held stub to promote even below the send
    //    threshold, while `hold`/`skip` keep a deterministically-promotable stub
    //    queued for a later tick instead of delivering it.
    const promotionThreshold =
      gateOverride === undefined
        ? config.decision.sendThreshold
        : gateOverride === 'generate'
          ? 0
          : Number.POSITIVE_INFINITY;
    const rescored = queue.rescore(session.id, decision.score, promotionThreshold);
    if (rescored.promoted.length > 0) {
      // Never deliver more than one proactive message per tick: extras go back.
      const reenqueueExtras = (): void => {
        for (let i = 1; i < rescored.promoted.length; i += 1) {
          const remaining = rescored.promoted[i];
          if (remaining) queue.enqueue(remaining);
        }
      };

      if (config.delivery.mode === 'delegate') {
        reenqueueExtras();
        await this.#delegate(session, emotion, decision, now);
        return;
      }
      const result = await this.#tryGenerate(session, emotion, decision, now);
      if (this.#deps.isStopped()) return;
      reenqueueExtras();
      if (result === undefined) return;
      if (result.kind === 'skipped') {
        // The stub is dropped (already removed by `rescore`).
        this.#emitSkipped(session.id, result.reason);
        return;
      }
      await this.#deliver(result.candidate);
      return;
    }
    if (queue.size(session.id) > 0) return;

    if (decision.outcome === 'skip') {
      this.#emitSkipped(session.id, 'below_threshold');
      return;
    }

    if (decision.outcome === 'hold') {
      // HOLD must stay LLM-free: queue a contentless stub for a later tick.
      const stub: HeldStub = {
        sessionId: session.id,
        enqueuedAt: now,
        scoreAtEnqueue: decision.score,
        breakdown: decision.breakdown,
      };
      const accepted = queue.enqueue(stub);
      this.#deps.emit('proactive:held', {
        sessionId: session.id,
        score: decision.score,
        breakdown: decision.breakdown,
        queueSize: queue.size(session.id),
        accepted,
      });
      return;
    }

    if (config.delivery.mode === 'delegate') {
      await this.#delegate(session, emotion, decision, now);
      return;
    }

    const result = await this.#tryGenerate(session, emotion, decision, now);
    if (this.#deps.isStopped()) return;
    if (result === undefined) return;
    if (result.kind === 'skipped') {
      this.#emitSkipped(session.id, result.reason);
      return;
    }
    await this.#deliver(result.candidate);
  }

  /**
   * Second-stage Jev judgment. Runs only when the gate mode is `jev`, a provider
   * is present, and the legacy score would not already skip. Exactly one
   * `judge()` call is made per tick; on any failure the legacy banded outcome is
   * kept (fail-open), `jev:error` is emitted, and `undefined` is returned so the
   * caller leaves promotion to the deterministic score. The decision object is
   * mutated in place so the existing generate/hold/skip branches are reused
   * unchanged, and the mapped outcome is returned so promotion can honor the
   * gate's verdict instead of the score.
   */
  async #applyJevGate(
    session: Session,
    emotion: EmotionState,
    decision: DecisionResult,
    now: number,
    guardrails: GuardrailInput,
  ): Promise<DecisionOutcome | undefined> {
    const { config, jev } = this.#deps;
    const gate = config.decision.gate;
    if (gate.mode !== 'jev' || jev === undefined) return undefined;
    // A legacy skip is decisive: never spend a Jev call on it.
    if (decision.score < config.decision.holdThreshold) return undefined;

    const legacyOutcome = decision.outcome;
    const state = this.#jevState(session, emotion, now, guardrails);
    const questions = buildGateQuestions();

    let result: JudgmentResult;
    let mapped: GateMapping;
    try {
      result = await jev.judge({ state, questions });
      mapped = mapGateAnswers(result.answers, gate.jevThreshold);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#deps.emit('jev:error', { sessionId: session.id, reason });
      return undefined;
    }

    decision.outcome = mapped.outcome;
    this.#deps.audit?.append(
      buildAuditEntry(session.id, now, state, questions, result, mapped, decision, legacyOutcome),
    );
    return mapped.outcome;
  }

  /** Plain facts sent to Jev; all arithmetic is resolved here, in code. */
  #jevState(
    session: Session,
    emotion: EmotionState,
    now: number,
    guardrails: GuardrailInput,
  ): Record<string, unknown> {
    let lastUserContent = '';
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const message = session.messages[i];
      if (message?.role === 'user') {
        lastUserContent = message.content;
        break;
      }
    }
    return {
      idleMinutes: Math.max(0, Math.round((now - session.lastActivityAt) / 60_000)),
      lastValence: emotion.valence,
      lastArousal: emotion.arousal,
      socialNeed: emotion.socialNeed,
      hourOfDay: new Date(now).getHours(),
      heldStubCount: this.#deps.queue.size(session.id),
      sendsLastHour: guardrails.sentThisHour,
      sendsToday: guardrails.sentToday,
      maxPerHour: this.#deps.config.decision.maxPerHour,
      maxPerDay: this.#deps.config.decision.maxPerDay,
      recentUserMessage: lastUserContent.trim().slice(0, 200),
    };
  }

  /**
   * Delegate delivery: emit a plain-template directive for an external agent
   * instead of calling the thought engine and `ctx.send`.
   *
   * The outreach still consumes a send slot (timestamp recorded, snapshot saved)
   * so cooldown and hourly/daily caps apply exactly as they do in `self` mode.
   */
  async #delegate(
    session: Session,
    emotion: EmotionState,
    decision: DecisionResult,
    now: number,
  ): Promise<void> {
    if (this.#deps.isStopped()) return;
    const directive = buildDelegateDirective({
      sessionId: session.id,
      emotion,
      score: decision.score,
      breakdown: decision.breakdown,
      lastContactAt: session.lastActivityAt,
      now,
    });

    if (this.#deps.deliveryHandler) {
      // Awaited transport: only record the send slot once delivery succeeded, so
      // a failed POST leaves cooldown/cap state untouched and the next tick
      // retries instead of silently dropping the outreach.
      const payload: ProactiveDeliveryPayload = {
        kind: 'inject',
        sessionId: session.id,
        directive,
        score: decision.score,
        breakdown: decision.breakdown,
      };
      try {
        await this.#deps.deliveryHandler(payload);
      } catch (error) {
        this.#deps.emit('proactive:delegate-failed', {
          sessionId: session.id,
          reason: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (this.#deps.isStopped()) return;
    } else {
      // Event-bus fallback for non-bridge deployments.
      this.#deps.emit('proactive:delegate', {
        sessionId: session.id,
        directive,
        score: decision.score,
        breakdown: decision.breakdown,
      });
    }

    this.#deps.sends.record(session.id, now);
    this.#deps.persist?.();
  }

  /** Build a bundle and ask the LLM for content; `undefined` if unbuildable. */
  async #tryGenerate(
    session: Session,
    emotion: EmotionState,
    decision: DecisionResult,
    now: number,
  ): Promise<ThoughtEngineResult | undefined> {
    const bundle = this.#deps.bundle(session.id, emotion, now);
    if (!bundle) return undefined;
    return generateThought(this.#deps.llm, {
      sessionId: session.id,
      bundle,
      score: decision.score,
      breakdown: decision.breakdown,
      persona: this.#deps.config.persona,
      now,
    });
  }

  async #deliver(candidate: ThoughtCandidate): Promise<void> {
    if (this.#deps.isStopped()) return;
    if (this.#deps.deliveryHandler) {
      // `self`/verbatim bridge delivery: await the outbound transport first so a
      // rejection skips the send slot (and the local `ctx.send`) entirely.
      const payload: ProactiveDeliveryPayload = {
        kind: 'send',
        sessionId: candidate.sessionId,
        content: candidate.content,
        score: candidate.score,
        breakdown: candidate.breakdown,
      };
      try {
        await this.#deps.deliveryHandler(payload);
      } catch (error) {
        this.#deps.emit('proactive:delivery-failed', {
          sessionId: candidate.sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (this.#deps.isStopped()) return;
    }
    await this.#deps.send(candidate.sessionId, candidate.content);
    const now = this.#deps.now();
    this.#deps.sends.record(candidate.sessionId, now);
    this.#deps.emit('proactive:thought', {
      sessionId: candidate.sessionId,
      content: candidate.content,
      score: candidate.score,
      breakdown: candidate.breakdown,
      stimuli: candidate.stimuli,
      timestamp: now,
    });
    // Keep cooldown/cap state crash-safe: persist immediately after a send.
    this.#deps.persist?.();
  }

  async #assessEmotion(
    session: Session,
    emotion: EmotionState,
    now: number,
  ): Promise<EmotionState | undefined> {
    const bundle = this.#deps.bundle(session.id, emotion, now);
    if (!bundle) return undefined;
    return this.#requestEmotionAssessment(bundle);
  }

  async #requestEmotionAssessment(bundle: ContextBundle): Promise<EmotionState | undefined> {
    try {
      const result = await this.#deps.llm.complete({
        system: EMOTION_ASSESSMENT_INSTRUCTION,
        messages: [{ role: 'user', content: serializeContext(bundle) }],
        temperature: 0,
      });
      return parseEmotionAssessment(result.content);
    } catch {
      return undefined;
    }
  }

  #emitSkipped(sessionId: string, reason: string): void {
    this.#deps.emit('proactive:skipped', { sessionId, reason });
  }
}

/** Outcome the Jev `gate` answer mapped to, plus the rule that fired. */
interface GateMapping {
  outcome: DecisionOutcome;
  rule: string;
}

const GATE_INITIATE_CRITERION =
  'Reaching out now would be welcome and well-timed: the user has been idle a while, the relationship need is unmet, and contact would not be intrusive.';
const GATE_SILENT_CRITERION =
  'Reaching out now would be intrusive or unwelcome: the user is likely present or busy, or was contacted too recently.';
const GATE_DEFER_CRITERION =
  'Reaching out could be welcome soon, but not right now; waiting for a better moment is preferable.';

/** The single batched question: the choice gate. */
function buildGateQuestions(): Record<string, JevQuestion> {
  return {
    gate: {
      type: 'choice',
      instructions:
        'Given the conversation state fields, decide whether the assistant should proactively initiate a message to the user right now. Choose exactly one option.',
      criteria: {
        initiate: GATE_INITIATE_CRITERION,
        silent: GATE_SILENT_CRITERION,
        defer: GATE_DEFER_CRITERION,
      },
    },
  };
}

/**
 * Map the Jev answers to a decision outcome.
 *
 * - `initiate` with `probabilities.initiate >= threshold` → `generate`
 * - `defer` → `hold` (contentless stub, no LLM call)
 * - `silent`, or `initiate` below the threshold → `skip`
 *
 * Throws when the `gate` answer is missing, the wrong discriminant, carries an
 * unknown `choice`, or an `initiate` choice lacks a finite
 * `probabilities.initiate` — so the caller's fail-open path applies and a
 * malformed-but-parseable answer can never silently masquerade as a skip.
 */
function mapGateAnswers(
  answers: Record<string, JevAnswer>,
  threshold: number,
): GateMapping {
  const gate = answers['gate'];
  if (gate === undefined) throw new Error('jev gate answer "gate" is missing');
  if (gate.type !== 'choice') {
    throw new Error(`jev gate answer "gate" has unexpected type "${gate.type}"`);
  }
  if (gate.choice === 'initiate') {
    const probability = gate.probabilities['initiate'];
    if (typeof probability !== 'number' || !Number.isFinite(probability)) {
      throw new Error('jev gate answer "gate" is missing a finite "probabilities.initiate"');
    }
    return probability >= threshold
      ? { outcome: 'generate', rule: 'initiate_above_threshold' }
      : { outcome: 'skip', rule: 'initiate_below_threshold' };
  }
  if (gate.choice === 'defer') return { outcome: 'hold', rule: 'defer' };
  if (gate.choice === 'silent') return { outcome: 'skip', rule: 'silent' };
  throw new Error(`jev gate answer "gate" has an unknown choice ${JSON.stringify(gate.choice)}`);
}

/** Assemble one audit record for a completed judgment. */
function buildAuditEntry(
  sessionId: string,
  ts: number,
  state: Record<string, unknown>,
  questions: Record<string, JevQuestion>,
  result: JudgmentResult,
  mapped: GateMapping,
  decision: DecisionResult,
  legacyOutcome: DecisionOutcome,
): JevAuditEntry {
  return {
    ts,
    sessionId,
    state,
    questions: Object.keys(questions),
    answers: result.answers,
    mappedOutcome: mapped.outcome,
    legacyOutcome,
    score: decision.score,
    breakdown: {
      intensity: decision.breakdown.intensity,
      timeFitness: decision.breakdown.timeFitness,
      silenceFactor: decision.breakdown.silenceFactor,
      frequencyLimit: decision.breakdown.frequencyLimit,
    },
  };
}
