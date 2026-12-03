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

import type { Message, MessageMetadata, Session } from '../../core/types.js';
import type {
  JevAnswer,
  JevProvider,
  JevQuestion,
  JudgmentResult,
  JudgmentUsage,
} from '../../jev/types.js';
import type { CompletionUsage, LLMProvider } from '../../llm/types.js';
import { readClocks, userAbsenceMs, userSideActivityAt, type ConversationClocks } from './clocks.js';
import type { ContextBundle } from './context.js';
import {
  decide,
  evaluateGuardrails,
  minutesOfDay,
  type DecisionResult,
  type GuardrailInput,
} from './decision.js';
import { buildDelegateDirective } from './delegate.js';
import type { RescoreResult } from './delayed-queue.js';
import { mergeEmotionAssessment, parseEmotionAssessment } from './emotion.js';
import { GateMemo, gateFingerprint, type GateVerdict } from './gate-memo.js';
import type { GateProvider, JevAuditEntry, JevAuditSink, JevAuditTickUsage } from './jev-audit.js';
import type { DeliveredOutcomeEvent, OutcomeGateMode, OutcomeResolution } from './outcomes.js';
import type { PolicyShadowSink } from './policy-shadow.js';
import { ShadowLedger } from './shadow-ledger.js';
import { readHeat, type OtherSessionActivity } from './heat.js';
import type { RhythmState } from './rhythm.js';
import {
  evaluateUtility,
  countSends,
  type UtilityBreakdown,
  type UtilityDecision,
  type UtilitySubject,
} from './policy-utility.js';
import { buildOutreachBrief } from './brief.js';
import { intentMuted, intentQuotaAllows } from './intent.js';
import {
  applyOutcome,
  applyReaction,
  applyUserPresence,
  INITIAL_RECIPROCITY,
  outcomeTarget,
  type ReciprocityState,
  type SilenceThresholdConfig,
} from './reciprocity.js';
import {
  EMOTION_ASSESSMENT_INSTRUCTION,
  GATE_RESPONSE_INSTRUCTION,
  GATE_SYSTEM_PROMPT,
} from './prompts.js';
import { generateThought, serializeContext, type ThoughtEngineResult } from './thought-engine.js';
import type {
  DecisionBreakdown,
  DecisionOutcome,
  EmotionState,
  HeldStub,
  OutreachCandidate,
  OutreachIntent,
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

/** The outcome-feedback hooks the heartbeat writes through. */
export interface DeliveryOutcomeHooks {
  /** Append a `delivered` line for a succeeded proactive delivery. */
  recordDelivered(event: DeliveredOutcomeEvent): void;
  /** Lazily resolve deliveries older than the engagement window as `ignored`. */
  sweep(atMs: number): void;
  /**
   * Fold one resolution into the session's reciprocity state. Called from the
   * same place the `resolved` line is written, so every threshold change has a
   * line in the stream behind it.
   */
  applyResolution?(sessionId: string, resolution: {
    outcome: OutcomeResolution;
    latencyMs: number;
    resolvedAt: number;
  }): void;
  /** A user message clears the consecutive-unanswered streak. */
  noteUserPresence?(sessionId: string): void;
  /**
   * Whether the session has a delivery still awaiting an answer. A `resume`
   * greeting is withheld while one is open: until the previous outreach is
   * resolved we have no evidence about whether this user wants to be written to.
   */
  hasPending?(sessionId: string): boolean;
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
  /** Optional append-only audit sink; present when a judgment gate is configured. */
  audit?: JevAuditSink;
  /** Optional outcome feedback stream: records deliveries and sweeps stale ones. */
  outcomes?: DeliveryOutcomeHooks;
  /**
   * Per-session reciprocity, read by the `utility` policy to derive the adaptive
   * silence threshold and written when an outcome resolves or the user speaks.
   * Absent means a fresh state every tick, which is what a bare `Heartbeat`
   * (tests, `sim`) wants.
   */
  reciprocity?: {
    get(sessionId: string): ReciprocityState;
    set(sessionId: string, state: ReciprocityState): void;
  };
  /** Optional `utility-shadow` sink: what the utility policy would have sent. */
  shadow?: PolicyShadowSink;
  /**
   * Phase 3: the user's learned rhythm and the cross-session activity the busy
   * guard reads. Both absent means the neutral multiplier 1, which keeps the
   * phase-1/2 behaviour byte-identical.
   */
  rhythm?: {
    get(sessionId: string, now: number, halfLifeDays: number): RhythmState;
    record(sessionId: string, at: number, halfLifeDays: number, timeZone?: string): void;
  };
  /** Other sessions' recent activity, for `readHeat` (design doc §6.4.4). */
  activity?: {
    snapshot(now: number): Map<string, OtherSessionActivity>;
  };
  /**
   * Phase-2 candidate layer: the digest's proposals and the per-intent send log.
   * Absent means the phase-1 behaviour — `resume` only, no candidate ranking, no
   * intent quotas — which is what a bare `Heartbeat` (tests, `sim`) gets unless
   * it opts in.
   */
  candidates?: {
    /** The best selectable candidate for the session at `now`. */
    select(
      sessionId: string,
      priors: Readonly<Record<string, number>>,
      now: number,
      thresholds?: Readonly<Record<string, number>>,
      blocked?: ReadonlySet<string>,
    ): OutreachCandidate | undefined;
    /** Fold the gate's answer back into the candidate. */
    applyGateAnswer(
      sessionId: string,
      id: string,
      answer: 'defer' | 'silent',
      now: number,
      baseIntervalMs: number,
    ): void;
    /** Mark the candidate sent (a delivery happened). */
    markSent(sessionId: string, id: string): void;
    /** Mark every sent candidate resolved (an outcome landed). */
    markResolved(sessionId: string): void;
    /** Drop expired and finished candidates. */
    prune(now: number): void;
  };
  /** Learned per-intent priors, so ranking is per session and per intent. */
  intentPriors?: {
    get(sessionId: string, intent: OutreachIntent, fallback: number): number;
    update(sessionId: string, intent: OutreachIntent, target: number, fallbackPrior: number, alpha: number): void;
    all(sessionId: string): Record<string, number>;
  };
  /** Per-intent send timestamps, backing the hard per-intent quotas. */
  intentSends?: {
    counts(sessionId: string, intent: OutreachIntent, now: number): { today: number; week: number };
    record(sessionId: string, intent: OutreachIntent, at: number): void;
  };
  /**
   * The text of our last outreach, so a brief can say "do not repeat this".
   * Absent means the brief omits that line.
   */
  lastOutreach?: {
    get(sessionId: string): { text: string; at: number } | undefined;
    set(sessionId: string, text: string, at: number): void;
  };
  /** Context bundle builder (history tail bound by the plugin). */
  bundle: (sessionId: string, emotion: EmotionState, now: number) => ContextBundle | undefined;
  /**
   * Sanctioned outbound path (`ctx.send`). The provenance is passed explicitly:
   * a plugin send IS an outreach, and without the tag `readClocks` would read it
   * back as the host having replied (wrong post-reply grace, wrong `idleMinutes`).
   */
  send: (sessionId: string, content: string, metadata?: MessageMetadata) => Promise<Message>;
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
  /** Per-session memory of the last gate judgment (see `gate-memo.ts`). */
  readonly #gateMemo: GateMemo;
  /**
   * Simulated post-send bookkeeping for `utility-shadow`, so the shadow stream
   * counts would-be sends rather than ticks above a threshold. `undefined` when
   * no shadow sink is configured (nothing would read it).
   */
  readonly #shadowLedger: ShadowLedger | undefined;

  constructor(deps: HeartbeatDeps) {
    this.#deps = deps;
    this.#shadowLedger = deps.shadow === undefined ? undefined : new ShadowLedger();
    this.#gateMemo = new GateMemo({
      minIntervalMs: deps.config.decision.gate.minIntervalMinutes * 60_000,
    });
  }

  /**
   * Drop the session's remembered gate verdict, so the next eligible tick asks
   * afresh. Called when a user message arrives: what the gate reads first — the
   * user's last words and presence — has just changed.
   */
  forgetGateVerdict(sessionId: string): void {
    this.#gateMemo.forget(sessionId);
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

    // Per-tick provider usage by purpose, reset here so a previous tick's tokens
    // can never leak into this judgment's audit line (F-COST).
    const tickUsage: JevAuditTickUsage = {};

    // Lazy outcome sweep: close deliveries that outlived the engagement window.
    // Runs before the user-message gate so it happens even on a user-less tick.
    this.#deps.outcomes?.sweep(now);

    // Sessions with no user message are not candidates. This fires before any
    // `emotion.get` so user-less sessions never create an emotion-store entry
    // (the plugin's snapshot prune relies on pristine-default states).
    if (!session.messages.some((message) => message.role === 'user')) return;

    // Evolve the in-memory emotion state on every tick — even vetoed ones — so
    // long-run dynamics (growing socialNeed, decaying arousal) accumulate.
    let emotion: EmotionState = this.#deps.emotion.get(session.id, now);

    const sends = this.#deps.sends.recent(session.id, now);
    const lastSendAt = sends.length > 0 ? sends[sends.length - 1] : undefined;
    const { sentThisHour, sentToday } = countSends(sends, now);
    const guardrails: GuardrailInput = {
      now,
      lastMessageAt: session.lastActivityAt,
      lastProactiveSendAt: lastSendAt,
      sentThisHour,
      sentToday,
      config: config.decision,
      // Quiet hours and time windows follow the user's clock when one is configured.
      timeZone: config.timezone.user,
    };

    // 1. Hard guardrails first: a vetoed tick never spends an LLM call. This must
    //    happen before the emotion assessment in both policies — otherwise a
    //    vetoed tick could still pay for an assessment.
    const utilityPolicy = config.decision.policy !== 'score';
    const vetoInput: GuardrailInput = utilityPolicy
      ? // `utility` measures `recent_activity` from the user-side clock: our own
        // outreach is cooldown's business, not activity's (design doc §6.2.1).
        { ...guardrails, lastMessageAt: userSideActivityAt(readClocks(session, lastSendAt)) }
      : guardrails;
    const veto = evaluateGuardrails(vetoInput);
    if (veto !== null) {
      this.#emitSkipped(session.id, utilityPolicy ? `veto:${veto}` : veto);
      return;
    }

    // 2. Optional LLM emotion assessment, only once guardrails have passed.
    if (config.emotion.useLlmAssessment) {
      const assessment = await this.#assessEmotion(session, emotion, now);
      if (this.#deps.isStopped()) return;
      if (assessment.usage !== undefined) tickUsage.assessment = toJudgmentUsage(assessment.usage);
      if (assessment.emotion !== undefined) {
        // The user may have messaged while the assessment was in flight, and
        // the message handler couples the *current* stored state. Re-read it so
        // the merge builds on that fresh state instead of the stale pre-await
        // snapshot, which would otherwise clobber the coupling.
        const current = this.#deps.emotion.get(session.id, now);
        emotion = mergeEmotionAssessment(current, assessment.emotion);
        this.#deps.emotion.set(session.id, emotion);
      }
    }

    if (utilityPolicy) {
      await this.#tickUtility(
        session,
        emotion,
        now,
        { lastSendAt, sentThisHour, sentToday, sends },
        tickUsage,
      );
      return;
    }

    const decision = decide({ emotion, ...guardrails });

    // 2b. Optional second-stage gate (KairosGate): one batched judgment (Jev) or
    //     one strict-JSON LLM completion that can override a non-skip banded
    //     outcome. Fail-open: any failure leaves `decision` untouched and emits
    //     `jev:error`. A legacy skip (< holdThreshold) never spends a gate call.
    //     The mode/provider check stays synchronous so the default `score` mode
    //     adds no await to the pipeline.
    let gateResult: GateResult | undefined;
    if (this.#shouldApplyGate()) {
      gateResult = await this.#applyGate(session, emotion, decision, now, guardrails, tickUsage, {
        policy: 'score',
      });
    }
    const gate = gateResult?.kind === 'applied' ? gateResult : undefined;

    // Fail-open attribution (F4): when the gate ran and threw, the legacy banding
    // still delivers — but the outcome line records the *configured* gate mode
    // plus a `gateFailed` marker, not a misleading `score`.
    let deliveryInfo: DeliveryOutcomeInfo;
    if (gate !== undefined) {
      deliveryInfo = {
        gateMode: gate.provider,
        legacyOutcome: gate.legacyOutcome,
        ...(gate.pInitiate === undefined ? {} : { pInitiate: gate.pInitiate }),
      };
    } else if (gateResult?.kind === 'failed') {
      deliveryInfo = {
        gateMode: gateResult.provider,
        legacyOutcome: gateResult.legacyOutcome,
        gateFailed: true,
      };
    } else {
      deliveryInfo = { gateMode: 'score', legacyOutcome: decision.outcome };
    }

    try {
      // 3. Promote held stubs whose fresh score reached the promotion threshold.
      //    This is the only place HOLD-band work spends an LLM call. When the gate
      //    weighed in, its verdict owns promotion regardless of the deterministic
      //    score: `generate` forces a held stub to promote even below the send
      //    threshold, while `hold`/`skip` keep a deterministically-promotable stub
      //    queued for a later tick instead of delivering it.
      const promotionThreshold =
        gate === undefined
          ? config.decision.sendThreshold
          : gate.outcome === 'generate'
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
          await this.#delegate(session, emotion, decision, now, deliveryInfo);
          return;
        }
        const result = await this.#tryGenerate(session, emotion, decision, now, tickUsage);
        if (this.#deps.isStopped()) return;
        reenqueueExtras();
        if (result === undefined) return;
        if (result.kind === 'skipped') {
          // The stub is dropped (already removed by `rescore`).
          this.#emitSkipped(session.id, result.reason);
          return;
        }
        await this.#deliver(result.candidate, deliveryInfo);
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
        await this.#delegate(session, emotion, decision, now, deliveryInfo);
        return;
      }

      const result = await this.#tryGenerate(session, emotion, decision, now, tickUsage);
      if (this.#deps.isStopped()) return;
      if (result === undefined) return;
      if (result.kind === 'skipped') {
        this.#emitSkipped(session.id, result.reason);
        return;
      }
      await this.#deliver(result.candidate, deliveryInfo);
    } finally {
      // Append the audit line last so it can carry the generation usage produced
      // by the delivery branch above (F-COST). Only a completed judgment audits;
      // a failed/absent gate leaves `auditEntry` undefined — except a *reused*
      // failure, which carries a memo line so its tokens reach the cost table.
      // A reused verdict is not a judgment either: it is audited only when the
      // tick went on to spend tokens under it.
      this.#appendGateAudit(gateResult, tickUsage);
    }
  }

  /**
   * The `utility` (and `utility-shadow`) branch of one tick.
   *
   * Ordering invariants, pinned in `heartbeat.test.ts`:
   *
   * - A hard veto ⇒ zero LLM calls (the veto is checked inside
   *   `evaluateUtility`, before anything else can spend).
   * - `none` / `wait` ⇒ zero LLM calls. Waiting is the common answer.
   * - At most one gate call per tick, and the gate can only *refuse* a send the
   *   deterministic policy already chose (`initiate` is what it needs to agree).
   * - `utility-shadow` never delivers and never records a send slot: it only
   *   writes what it would have done to the shadow stream.
   *
   * There is no HOLD band here: a `wait` is a decision, not a queued stub, and
   * the next tick simply re-evaluates.
   */
  async #tickUtility(
    session: Session,
    emotion: EmotionState,
    now: number,
    counters: {
      lastSendAt: number | undefined;
      sentThisHour: number;
      sentToday: number;
      sends: readonly number[];
    },
    tickUsage: JevAuditTickUsage,
  ): Promise<void> {
    const { config } = this.#deps;
    const clocks = readClocks(session, counters.lastSendAt);
    const reciprocity = this.#deps.reciprocity?.get(session.id) ?? INITIAL_RECIPROCITY_STATE;
    const silence: SilenceThresholdConfig = {
      baseSilenceHours: config.decision.reciprocity.baseSilenceHours,
      minSilenceHours: config.decision.reciprocity.minSilenceHours,
      maxSilenceHours: config.decision.reciprocity.maxSilenceHours,
      maxUnanswered: config.decision.reciprocity.maxUnanswered,
    };

    // Phase 2: a digest candidate outranks the fallback greeting. It is chosen
    // here, deterministically and without an LLM, so the same ranking runs under
    // `utility-shadow` and needs no extra call.
    const candidate = this.#selectCandidate(session.id, now);
    const subject: UtilitySubject | undefined =
      candidate === undefined
        ? undefined
        : {
            kind: 'candidate',
            candidate,
            rule: config.decision.intents[candidate.intent],
            prior: this.#priorFor(session.id, candidate.intent),
          };
    const intentSends =
      candidate === undefined
        ? undefined
        : this.#deps.intentSends?.counts(session.id, candidate.intent, now);

    const verdict: UtilityDecision = evaluateUtility({
      now,
      clocks,
      reciprocity,
      silence,
      utility: config.decision.utility,
      decision: config.decision,
      timeZone: config.timezone.user,
      jitterSeed: session.id,
      sentThisHour: counters.sentThisHour,
      sentToday: counters.sentToday,
      openOutreach: this.#deps.outcomes?.hasPending?.(session.id) === true,
      // Phase 3 moment quality. Both default to neutral when their stores are
      // absent, so a bare `Heartbeat` (unit tests, phase-1/2 sims) is unchanged.
      ...this.#momentQuality(session.id, now),
      ...(subject === undefined ? {} : { subject }),
      ...(intentSends === undefined ? {} : { intentSends }),
    });

    if (config.decision.policy === 'utility-shadow') {
      // A dry run: record the comparison and end the tick. The `score` policy's
      // tick is replaced, not doubled, so the comparison a shadow run exists for
      // is recorded here instead: what would `score` have said at this same
      // moment? `decide` is pure arithmetic and spends nothing.
      //
      // Both sides read a SHADOW ledger, not the real send log: a shadow run never
      // sends, so the real log stays empty and `outcome` never gets a `delivered`
      // line. Reading them would make every heartbeat look like a fresh
      // opportunity — `score` would band `generate` on every tick (its caps live in
      // `evaluateGuardrails`) and `utility` would never see `outreach_pending` — so
      // the stream would count ticks, not would-be sends (a 4-day run reported
      // 2,155 where the real policy made 24). `shadow-ledger.ts` simulates each
      // policy's post-send bookkeeping instead.
      const ledger = this.#shadowLedger;
      const scoreSends = ledger?.scoreSends(session.id, now) ?? [];
      const scoreLastSendAt = scoreSends.length > 0 ? (scoreSends[scoreSends.length - 1] as number) : undefined;
      const scoreThisHour = scoreSends.filter((at) => now - at < 3_600_000).length;
      const scoreDecision = decide({
        emotion,
        now,
        lastMessageAt: session.lastActivityAt,
        lastProactiveSendAt: scoreLastSendAt,
        sentThisHour: scoreThisHour,
        sentToday: scoreSends.length,
        config: config.decision,
        ...(config.timezone.user === '' ? {} : { timeZone: config.timezone.user }),
      });
      // `utility`'s shadow state: a would-be send is unanswered until the
      // engagement window passes or the user speaks after it.
      const shadowUtility =
        ledger?.utilityState(
          session.id,
          now,
          config.outcomes.engagementWindowHours * 3_600_000,
          clocks.lastUserMessageAt,
        ) ?? { openOutreach: false, unansweredStreak: 0 };
      const shadowVerdict = evaluateUtility({
        now,
        clocks,
        reciprocity: { ...reciprocity, unansweredStreak: shadowUtility.unansweredStreak },
        silence,
        utility: config.decision.utility,
        decision: config.decision,
        timeZone: config.timezone.user,
        jitterSeed: session.id,
        sentThisHour: scoreThisHour,
        sentToday: scoreSends.length,
        openOutreach: shadowUtility.openOutreach,
        ...this.#momentQuality(session.id, now),
        ...(subject === undefined ? {} : { subject }),
        ...(intentSends === undefined ? {} : { intentSends }),
      });
      try {
        if (shadowVerdict.kind === 'send') {
          ledger?.recordUtilitySend(session.id, now);
          this.#deps.shadow?.append({
            type: 'would-send',
            at: now,
            sessionId: session.id,
            intent: shadowVerdict.intent,
            utility: shadowVerdict.utility,
            threshold: shadowVerdict.breakdown.threshold,
            actualOutcome: scoreDecision.outcome,
            scoreValue: scoreDecision.score,
          });
        } else if (scoreDecision.outcome === 'generate') {
          // The other half of the disagreement: `score` would have spoken and the
          // utility policy held back. Recording only utility's sends would make
          // its restraint — the thing a switch trades on — invisible.
          this.#deps.shadow?.append({
            type: 'score-only',
            at: now,
            sessionId: session.id,
            utilityReason: shadowVerdict.reason,
            ...(shadowVerdict.kind === 'wait'
              ? { utility: shadowVerdict.breakdown.utility, threshold: shadowVerdict.breakdown.threshold }
              : {}),
            scoreValue: scoreDecision.score,
          });
        }
        // A `generate` is only a would-be send if the caps allowed it: `decide`
        // already folded cooldown/hourly/daily into `outcome`, so record exactly
        // when it said `generate`.
        if (scoreDecision.outcome === 'generate') ledger?.recordScoreSend(session.id, now);
      } catch {
        // A shadow stream must never break a heartbeat.
      }
      return;
    }

    if (verdict.kind !== 'send') {
      // `wait` and `none` both mean "no LLM spend this tick", and both are the
      // normal answer on most ticks. Only a hard veto is worth an event: the
      // rest would be one `proactive:skipped` per heartbeat per session, which
      // is noise the `score` policy never produced (`below_threshold` is emitted
      // once, on the branch that would have generated).
      if (verdict.kind === 'none' && verdict.reason.startsWith('veto:')) {
        this.#emitSkipped(session.id, verdict.reason);
      }
      return;
    }


    // The deterministic policy said send. The gate may still refuse it — that is
    // the direction the gate exists for — and a refusal costs no LLM call beyond
    // the gate itself.
    const synthetic: DecisionResult = {
      outcome: 'generate',
      score: verdict.utility,
      breakdown: utilityBreakdownFor(verdict.breakdown, clocks, now, counters),
      veto: null,
    };

    let gate: GateApplied | undefined;
    let gateAttempt: GateResult | undefined;
    let deliveryInfo: DeliveryOutcomeInfo = {
      gateMode: 'score',
      legacyOutcome: 'generate',
      intent: verdict.intent,
      ...(candidate === undefined ? {} : { candidateId: candidate.id }),
    };
    if (this.#shouldApplyGate()) {
      const gateGuardrails: GuardrailInput = {
        now,
        lastMessageAt: userSideActivityAt(clocks),
        lastProactiveSendAt: clocks.lastOutreachAt,
        sentThisHour: counters.sentThisHour,
        sentToday: counters.sentToday,
        config: config.decision,
        timeZone: config.timezone.user,
      };
      gateAttempt = await this.#applyGate(
        session,
        emotion,
        synthetic,
        now,
        gateGuardrails,
        tickUsage,
        {
          policy: 'utility',
          intent: verdict.intent,
          ...(candidate === undefined ? {} : { candidateId: candidate.id }),
          utility: {
            value: verdict.breakdown.value,
            timeFitness: verdict.breakdown.timeFitness,
            sendBudget: verdict.breakdown.sendBudget,
            utility: verdict.breakdown.utility,
            threshold: verdict.breakdown.threshold,
          },
        },
      );
      if (gateAttempt?.kind === 'applied') {
        gate = gateAttempt;
        deliveryInfo = {
          gateMode: gate.provider,
          legacyOutcome: gate.legacyOutcome,
          intent: verdict.intent,
          ...(candidate === undefined ? {} : { candidateId: candidate.id }),
          ...(gate.pInitiate === undefined ? {} : { pInitiate: gate.pInitiate }),
        };
      } else if (gateAttempt?.kind === 'failed') {
        // Fail open: the deterministic policy's `generate` stands, attributed to
        // the gate that was attempted.
        deliveryInfo = {
          gateMode: gateAttempt.provider,
          legacyOutcome: gateAttempt.legacyOutcome,
          intent: verdict.intent,
          ...(candidate === undefined ? {} : { candidateId: candidate.id }),
          gateFailed: true,
        };
      }
    }

    try {
      if (gate !== undefined && gate.outcome !== 'generate') {
        // The gate refused a send the arithmetic wanted. Nothing goes out. For a
        // candidate, the refusal is remembered against it (`defer` parks it,
        // `silent` counts toward the drop), so the same proposal cannot occupy
        // the gate on every tick.
        if (candidate !== undefined) {
          this.#deps.candidates?.applyGateAnswer(
            session.id,
            candidate.id,
            gate.outcome === 'hold' ? 'defer' : 'silent',
            now,
            config.decision.gate.minIntervalMinutes * 60_000,
          );
        }
        return;
      }
      if (config.delivery.mode === 'delegate') {
        await this.#delegate(session, emotion, synthetic, now, deliveryInfo, {
          ...(candidate === undefined ? {} : { candidate }),
        });
        return;
      }
      const result = await this.#tryGenerate(session, emotion, synthetic, now, tickUsage);
      if (this.#deps.isStopped()) return;
      if (result === undefined) return;
      if (result.kind === 'skipped') {
        this.#emitSkipped(session.id, result.reason);
        return;
      }
      // The candidate rides through to `#deliver`, which is the only place that
      // knows a delivery happened: without it a self-mode send leaves the
      // candidate `proposed`, so it is selected (and re-sent) on every later
      // eligible tick until it expires.
      await this.#deliver(result.candidate, deliveryInfo, {
        ...(candidate === undefined ? {} : { candidate }),
      });
    } finally {
      // Same audit discipline as the `score` branch: a judgment audits once the
      // tick's usage is known, and a reused verdict only when tokens were spent.
      this.#appendGateAudit(gateAttempt, tickUsage);
    }
  }

  /**
   * The rhythm and heat inputs for one tick.
   *
   * `rhythm` is per user, so it is read for this session; `heat` is *about*
   * other sessions, so it reads every session's activity and excludes this one
   * (talking to us here is `recent_activity`'s job).
   */
  #momentQuality(
    sessionId: string,
    now: number,
  ): { rhythm?: RhythmState; rhythmEnabled: boolean; heat: number } {
    const config = this.#deps.config.rhythm;
    if (!config.enabled) return { rhythmEnabled: false, heat: 1 };
    const rhythm = this.#deps.rhythm?.get(sessionId, now, config.halfLifeDays);
    const activity = this.#deps.activity?.snapshot(now);
    const heat = activity === undefined ? 1 : readHeat(sessionId, activity, now).heat;
    return {
      rhythmEnabled: true,
      ...(rhythm === undefined ? {} : { rhythm }),
      heat,
    };
  }

  /**
   * The best selectable candidate for the session, and its learned prior.
   *
   * Three kinds of candidate are excluded before ranking:
   *
   * - one whose `value` ceiling is under its own θ (it can never send);
   * - one whose **intent is muted** by the consecutive-unanswered streak;
   * - one whose **intent has no quota left** today or this week.
   *
   * The last two matter for the same reason as the first: selection returns a
   * single candidate and `#tickUtility` ends the tick on a `none`, so a blocked
   * candidate that won the ranking would hold the session — and the `resume`
   * fallback — for as long as it lives. The quota check reads the same
   * `intentSends` counts the policy will read, so the two cannot disagree.
   */
  #selectCandidate(sessionId: string, now: number): OutreachCandidate | undefined {
    const store = this.#deps.candidates;
    if (store === undefined) return undefined;
    const escalation = this.#deps.reciprocity?.get(sessionId).unansweredStreak ?? 0;
    const maxUnanswered = this.#deps.config.decision.reciprocity.maxUnanswered;

    // Cold start must use each intent's configured prior, not 1: `care`'s 0.5 is
    // the whole reason a care candidate is ranked below a follow-up, and the
    // threshold filter below compares against the value this produces.
    const priors: Record<string, number> = {};
    const thresholds: Record<string, number> = {};
    const blocked = new Set<string>();
    for (const [intent, rule] of Object.entries(this.#deps.config.decision.intents)) {
      const typed = intent as OutreachIntent;
      priors[intent] = this.#priorFor(sessionId, typed);
      thresholds[intent] = rule.threshold;
      if (intentMuted(typed, this.#deps.config.decision.intents, escalation, maxUnanswered)) {
        blocked.add(intent);
        continue;
      }
      const counts = this.#deps.intentSends?.counts(sessionId, typed, now);
      if (counts !== undefined && !intentQuotaAllows(rule, counts.today, counts.week)) {
        blocked.add(intent);
      }
    }
    return store.select(sessionId, priors, now, thresholds, blocked);
  }

  /** Learned prior for one intent, falling back to the configured cold start. */
  #priorFor(sessionId: string, intent: OutreachIntent): number {
    const fallback = this.#deps.config.decision.intents[intent].prior;
    return this.#deps.intentPriors?.get(sessionId, intent, fallback) ?? fallback;
  }

  /**
   * Append a completed (or memo-reused) gate judgment's audit line, if any.
   *
   * An `applied` result carries its judgment; a `failed` result carries a line
   * only when the failure was *remembered* and the tick went on to spend tokens
   * under it, so the cost table sees those tokens without counting a judgment.
   */
  #appendGateAudit(result: GateResult | undefined, tickUsage: JevAuditTickUsage): void {
    const entry = result?.kind === 'applied' ? result.auditEntry : result?.auditEntry;
    if (entry === undefined) return;
    if (result?.kind === 'applied' && result.reused === true && !hasTickUsage(tickUsage)) return;
    if (hasTickUsage(tickUsage)) entry.tickUsage = tickUsage;
    this.#deps.audit?.append(entry);
  }

  /**
   * Fold one outcome resolution into the session's reciprocity state.
   *
   * Called by the plugin from the same subscriptions that write the outcome
   * stream, so the adaptive threshold can only move along with a line on disk.
   */
  applyResolution(
    sessionId: string,
    resolution: { outcome: OutcomeResolution; latencyMs: number; resolvedAt: number },
  ): void {
    // The delivery behind whichever candidate was sent is done with, whether the
    // digest ever labels how it landed: the deterministic resolution is what ends
    // a candidate's life, and the label only refines the average afterwards.
    this.#deps.candidates?.markResolved(sessionId);
    const store = this.#deps.reciprocity;
    if (store === undefined) return;
    const config = this.#deps.config.decision.reciprocity;
    store.set(
      sessionId,
      applyOutcome(store.get(sessionId), resolution, {
        ewmaAlpha: config.ewmaAlpha,
        engagementWindowMs: this.#deps.config.outcomes.engagementWindowHours * 3_600_000,
        negativeCooldownMs: config.negativeCooldownDays * 24 * 3_600_000,
      }),
    );
  }

  /**
   * A user message arrived: the user is present, so the consecutive-unanswered
   * streak resets. The averaged response rate is deliberately untouched — one
   * reply says "still here", not "always answers".
   */
  noteUserPresence(sessionId: string): void {
    const store = this.#deps.reciprocity;
    if (store === undefined) return;
    const current = store.get(sessionId);
    const next = applyUserPresence(current);
    if (next !== current) store.set(sessionId, next);
  }

  /**
   * Fold the digest's reaction label into the session (design doc §6.3.4).
   *
   * Three effects, all driven by this one label:
   * - the reciprocity average is re-targeted (a warm late reply counts more, a
   *   dismissive one counts less), without counting the delivery twice;
   * - `negative` starts the `negativeCooldownDays` mute;
   * - the intent that produced the outreach gets its own prior update, so an
   *   intent the user keeps batting away sinks without silencing the others.
   *
   * `intent` is the intent of the annotated delivery; `resume` has no candidate
   * prior of its own beyond the session-level state, so nothing extra happens.
   */
  applyReactionLabel(
    sessionId: string,
    reaction: 'positive' | 'neutral' | 'dismissive' | 'negative',
    intent: OutreachIntent,
    latencyMs: number,
    now: number,
  ): void {
    const store = this.#deps.reciprocity;
    if (store === undefined) return;
    const config = this.#deps.config.decision.reciprocity;
    const engagementWindowMs = this.#deps.config.outcomes.engagementWindowHours * 3_600_000;
    const target = outcomeTarget('engaged', latencyMs, engagementWindowMs);
    const current = store.get(sessionId);
    store.set(sessionId, applyReaction(current, reaction, target, now, {
      ewmaAlpha: config.ewmaAlpha,
      engagementWindowMs,
      negativeCooldownMs: config.negativeCooldownDays * 24 * 3_600_000,
    }));

    // The intent prior learns from the same delayed target the average does,
    // except that a `negative` label is a hard zero for that intent.
    const priorTarget = reaction === 'negative' ? 0 : reaction === 'positive' ? 1 : target;
    this.#deps.intentPriors?.update(
      sessionId,
      intent,
      priorTarget,
      this.#deps.config.decision.intents[intent].prior,
      config.ewmaAlpha,
    );
    // The candidate that produced the annotated outreach is done with.
    this.#deps.candidates?.markResolved(sessionId);
  }

  /**
   * Whether a gate will actually run this tick, decided synchronously so the
   * default `score` mode never adds an await (or a microtask) to the pipeline.
   */
  #shouldApplyGate(): boolean {
    const { config } = this.#deps;
    if (config.decision.gate.mode === 'score') return false;
    if (config.decision.gate.mode === 'jev' && this.#deps.jev === undefined) return false;
    return true;
  }

  /**
   * Second-stage gate judgment. Runs only when the gate mode is `jev`/`llm`, a
   * provider is available (for `jev`), and the legacy score would not already
   * skip. Exactly one call is made per tick; on any failure the legacy banded
   * outcome is kept (fail-open), `jev:error` (with the failing `source`) is
   * emitted, and `undefined` is returned so the caller leaves promotion to the
   * deterministic score. The decision object is mutated in place so the existing
   * generate/hold/skip branches are reused unchanged, and the mapped outcome is
   * returned so promotion can honor the gate's verdict instead of the score.
   */
  async #applyGate(
    session: Session,
    emotion: EmotionState,
    decision: DecisionResult,
    now: number,
    guardrails: GuardrailInput,
    tickUsage: JevAuditTickUsage,
    /**
     * Phase-2 context: which policy is asking, what intent/candidate is on the
     * table, and (under `utility`) the arithmetic that chose it. The candidate id
     * joins the memo fingerprint, so a verdict about one candidate never stands
     * in for another; the rest is recorded on the audit line.
     */
    context: {
      policy?: 'score' | 'utility';
      intent?: OutreachIntent;
      candidateId?: string;
      utility?: JevAuditEntry['utility'];
    } = {},
  ): Promise<GateResult | undefined> {
    const { config } = this.#deps;
    const jev = this.#deps.jev;
    const gate = config.decision.gate;
    if (gate.mode === 'score') return undefined;
    if (gate.mode === 'jev' && jev === undefined) return undefined;
    // A legacy skip is decisive: never spend a gate call on it.
    if (decision.score < config.decision.holdThreshold) return undefined;

    const provider: GateProvider = gate.mode === 'llm' ? 'llm' : 'jev';
    const legacyOutcome = decision.outcome;

    // The memo: while the state the gate judges is unchanged, its last verdict
    // stands and no call is made.
    const fingerprint = gateFingerprint({
      score: decision.score,
      timeFitness: decision.breakdown.timeFitness,
      silenceFactor: decision.breakdown.silenceFactor,
      heldStubCount: this.#deps.queue.size(session.id),
      sentThisHour: guardrails.sentThisHour,
      sentToday: guardrails.sentToday,
      ...(context.candidateId === undefined ? {} : { candidateId: context.candidateId }),
    });
    if (!this.#gateMemo.shouldJudge(session.id, fingerprint, this.#deps.now())) {
      const verdict = this.#gateMemo.verdict(session.id);
      if (verdict === undefined) {
        // The remembered attempt failed: nothing to reuse, so stay fail-open —
        // but attribute it to the gate that failed, not to `score`, and let the
        // tick's token spend reach the audit stream through a memo line.
        const failedProvider = this.#gateMemo.failedGate(session.id) ?? provider;
        return {
          kind: 'failed',
          provider: failedProvider,
          legacyOutcome,
          auditEntry: hasTickUsage(tickUsage)
            ? buildMemoAuditEntry(
                session.id,
                now,
                this.#gateState(session, emotion, now, guardrails),
                { outcome: legacyOutcome, provider: failedProvider, answers: {} },
                decision,
                legacyOutcome,
                'memo_failed',
                context,
              )
            : undefined,
        };
      }
      decision.outcome = verdict.outcome;
      return {
        kind: 'applied',
        outcome: verdict.outcome,
        ...(verdict.pInitiate === undefined ? {} : { pInitiate: verdict.pInitiate }),
        provider: verdict.provider,
        legacyOutcome,
        reused: true,
        auditEntry: buildMemoAuditEntry(
          session.id,
          now,
          this.#gateState(session, emotion, now, guardrails),
          verdict,
          decision,
          legacyOutcome,
          'memo',
          context,
        ),
      };
    }

    const state = this.#gateState(session, emotion, now, guardrails);
    const questions = buildGateQuestions();
    const startedAt = this.#deps.now();

    let mapped: GateMapping;
    let answers: Record<string, unknown>;
    let usage: JudgmentUsage | undefined;
    try {
      if (gate.mode === 'llm') {
        const completion = await this.#deps.llm.complete({
          system: GATE_SYSTEM_PROMPT,
          messages: [
            { role: 'user', content: `${JSON.stringify(state)}\n\n${GATE_RESPONSE_INSTRUCTION}` },
          ],
          temperature: 0,
        });
        mapped = parseLlmGateResponse(completion.content, gate.jevThreshold);
        answers = summarizeGateAnswer(mapped);
        const gateUsage = toJudgmentUsage(completion.usage);
        if (gateUsage !== undefined) tickUsage.gate = gateUsage;
      } else if (jev !== undefined) {
        const result: JudgmentResult = await jev.judge({ state, questions });
        mapped = mapGateAnswers(result.answers, gate.jevThreshold);
        answers = result.answers;
        usage = result.usage;
        // Jev usage stays on the back-compat top-level `usage` field AND mirrors
        // into the per-tick cost breakdown.
        if (usage !== undefined) tickUsage.gate = usage;
      } else {
        return undefined;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#deps.emit('jev:error', {
        sessionId: session.id,
        reason,
        source: gate.mode === 'llm' ? 'llm' : 'jev',
      });
      this.#gateMemo.recordFailed(session.id, this.#deps.now(), provider);
      return { kind: 'failed', provider, legacyOutcome };
    }

    const latencyMs = Math.max(0, this.#deps.now() - startedAt);
    decision.outcome = mapped.outcome;
    this.#gateMemo.recordJudged(
      session.id,
      fingerprint,
      {
        outcome: mapped.outcome,
        ...(mapped.pInitiate === undefined ? {} : { pInitiate: mapped.pInitiate }),
        provider,
        answers,
      },
      this.#deps.now(),
    );
    const auditEntry = buildAuditEntry(
      session.id,
      now,
      state,
      questions,
      answers,
      mapped,
      decision,
      legacyOutcome,
      provider,
      latencyMs,
      usage,
    );
    applyGateContext(auditEntry, context);
    return {
      kind: 'applied',
      outcome: mapped.outcome,
      ...(mapped.pInitiate === undefined ? {} : { pInitiate: mapped.pInitiate }),
      provider,
      legacyOutcome,
      auditEntry,
    };
  }

  /** Plain facts sent to the gate; all arithmetic is resolved here, in code. */
  #gateState(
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
    const absenceMs = userAbsenceMs(readClocks(session, undefined), now);
    return {
      // How long the *user* has been absent. `lastActivityAt` also moves for our
      // own outreach and for the host's turn-ends, which under `utility` would
      // tell the gate "the user is here" right after we wrote to them. The
      // transcript's last user message is the honest clock in both policies;
      // a session with no user message is never gated, so the cap is a guard.
      idleMinutes: Number.isFinite(absenceMs)
        ? Math.max(0, Math.round(absenceMs / 60_000))
        : Number.MAX_SAFE_INTEGER,
      lastValence: emotion.valence,
      lastArousal: emotion.arousal,
      socialNeed: emotion.socialNeed,
      hourOfDay: Math.floor(minutesOfDay(now, this.#deps.config.timezone.user) / 60),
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
    outcome: DeliveryOutcomeInfo,
    extra: { candidate?: OutreachCandidate } = {},
  ): Promise<void> {
    if (this.#deps.isStopped()) return;
    const lastOutreach = this.#deps.lastOutreach?.get(session.id);
    const directive =
      extra.candidate === undefined
        ? buildDelegateDirective({
            sessionId: session.id,
            emotion,
            score: decision.score,
            breakdown: decision.breakdown,
            lastContactAt: session.lastActivityAt,
            now,
          })
        : buildOutreachBrief({
            sessionId: session.id,
            intent: extra.candidate.intent,
            candidate: extra.candidate,
            transcript: session.messages,
            ...(lastOutreach === undefined ? {} : { lastOutreachText: lastOutreach.text }),
            emotion,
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
        ...(outcome.intent === undefined ? {} : { intent: outcome.intent }),
        ...(outcome.candidateId === undefined ? {} : { candidateId: outcome.candidateId }),
      });
    }

    this.#deps.sends.record(session.id, now);
    this.#recordDeliverySideEffects(session.id, now, outcome, {
      ...(extra.candidate === undefined ? {} : { candidate: extra.candidate }),
      // No outreach text here: in delegate mode the host composes the words, and
      // the way back into this runtime is the `turn-end` with `origin: outreach`,
      // which is where the plugin records it.
    });
    this.#deps.persist?.();
    // An outreach just went out: whatever the gate decided before no longer applies.
    this.#gateMemo.forget(session.id);
  }

  /** Build a bundle and ask the LLM for content; `undefined` if unbuildable. */
  async #tryGenerate(
    session: Session,
    emotion: EmotionState,
    decision: DecisionResult,
    now: number,
    tickUsage: JevAuditTickUsage,
  ): Promise<ThoughtEngineResult | undefined> {
    const bundle = this.#deps.bundle(session.id, emotion, now);
    if (!bundle) return undefined;
    const result = await generateThought(this.#deps.llm, {
      sessionId: session.id,
      bundle,
      score: decision.score,
      breakdown: decision.breakdown,
      persona: this.#deps.config.persona,
      now,
    });
    if (result.usage !== undefined) tickUsage.generation = toJudgmentUsage(result.usage);
    return result;
  }

  async #deliver(
    candidate: ThoughtCandidate,
    outcome: DeliveryOutcomeInfo,
    extra: { candidate?: OutreachCandidate } = {},
  ): Promise<void> {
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
    await this.#deps.send(candidate.sessionId, candidate.content, { origin: 'outreach' });
    const now = this.#deps.now();
    this.#deps.sends.record(candidate.sessionId, now);
    this.#recordDeliverySideEffects(candidate.sessionId, now, outcome, {
      ...(extra.candidate === undefined ? {} : { candidate: extra.candidate }),
      outreachText: candidate.content,
    });
    this.#deps.emit('proactive:thought', {
      sessionId: candidate.sessionId,
      content: candidate.content,
      score: candidate.score,
      breakdown: candidate.breakdown,
      stimuli: candidate.stimuli,
      timestamp: now,
      ...(outcome.intent === undefined ? {} : { intent: outcome.intent }),
      ...(outcome.candidateId === undefined ? {} : { candidateId: outcome.candidateId }),
    });
    // Keep cooldown/cap state crash-safe: persist immediately after a send.
    this.#deps.persist?.();
    // An outreach just went out: whatever the gate decided before no longer applies.
    this.#gateMemo.forget(candidate.sessionId);
  }

  /**
   * Everything one delivery implies besides the send slot itself: the outcome
   * line, the intent quota, the candidate's lifecycle, and the text the next
   * brief must not repeat.
   *
   * Kept in one place so `self` and `delegate` cannot drift apart — a delivery
   * that skipped the intent record would silently reset that intent's quota.
   */
  #recordDeliverySideEffects(
    sessionId: string,
    deliveredAt: number,
    outcome: DeliveryOutcomeInfo,
    extra: { candidate?: OutreachCandidate; outreachText?: string },
  ): void {
    this.#recordDelivered(sessionId, deliveredAt, outcome);
    this.#deps.intentSends?.record(sessionId, outcome.intent ?? 'resume', deliveredAt);
    if (extra.candidate !== undefined) {
      this.#deps.candidates?.markSent(sessionId, extra.candidate.id);
    }
    if (extra.outreachText !== undefined && extra.outreachText !== '') {
      this.#deps.lastOutreach?.set(sessionId, extra.outreachText, deliveredAt);
    }
  }

  /** Append a `delivered` outcome line (no-op when the stream is disabled). */
  #recordDelivered(sessionId: string, deliveredAt: number, outcome: DeliveryOutcomeInfo): void {
    if (this.#deps.outcomes === undefined) return;
    const event: DeliveredOutcomeEvent = {
      type: 'delivered',
      deliveredAt,
      sessionId,
      gateMode: outcome.gateMode,
      legacyOutcome: outcome.legacyOutcome,
    };
    if (outcome.pInitiate !== undefined) event.pInitiate = outcome.pInitiate;
    if (outcome.gateFailed === true) event.gateFailed = true;
    if (outcome.intent !== undefined && outcome.intent !== 'resume') event.intent = outcome.intent;
    if (outcome.candidateId !== undefined) event.candidateId = outcome.candidateId;
    this.#deps.outcomes.recordDelivered(event);
  }

  async #assessEmotion(
    session: Session,
    emotion: EmotionState,
    now: number,
  ): Promise<{ emotion?: EmotionState; usage?: CompletionUsage }> {
    const bundle = this.#deps.bundle(session.id, emotion, now);
    if (!bundle) return {};
    return this.#requestEmotionAssessment(bundle);
  }

  async #requestEmotionAssessment(
    bundle: ContextBundle,
  ): Promise<{ emotion?: EmotionState; usage?: CompletionUsage }> {
    try {
      const result = await this.#deps.llm.complete({
        system: EMOTION_ASSESSMENT_INSTRUCTION,
        messages: [{ role: 'user', content: serializeContext(bundle) }],
        temperature: 0,
      });
      const emotion = parseEmotionAssessment(result.content);
      return emotion === undefined ? { usage: result.usage } : { emotion, usage: result.usage };
    } catch {
      return {};
    }
  }

  #emitSkipped(sessionId: string, reason: string): void {
    this.#deps.emit('proactive:skipped', { sessionId, reason });
  }
}

/** Outcome the gate answer mapped to, plus the rule that fired. */
interface GateMapping {
  outcome: DecisionOutcome;
  /** Machine-readable mapping rule (e.g. `initiate_above_threshold`). */
  rule: string;
  /** The raw choice the gate returned (`initiate` | `silent` | `defer`). */
  choice: string;
  /** The judgment's `initiate` probability, when the answer carried one. */
  pInitiate?: number;
}

/** A successful gate override. The audit line is built here but appended by `tick`. */
interface GateApplied {
  kind: 'applied';
  outcome: DecisionOutcome;
  pInitiate?: number;
  provider: GateProvider;
  /** The banded outcome before the override (for the outcome stream). */
  legacyOutcome: DecisionOutcome;
  /** True when no call was made and the memo's earlier verdict was reused. */
  reused?: boolean;
  /** Completed judgment record, appended once the tick's usage is known. */
  auditEntry: JevAuditEntry;
}

/** A gate that ran and threw; the caller fails open to the legacy banding. */
interface GateFailed {
  kind: 'failed';
  provider: GateProvider;
  legacyOutcome: DecisionOutcome;
  /**
   * Cost record for a *reused* failure (memo hit) that went on to spend tokens.
   * A fresh failure writes no audit line: there was no completed judgment, and
   * the failing call's own cost is not a judgment either.
   */
  auditEntry?: JevAuditEntry;
}

/** Result of one gate attempt: an applied override, a failure, or absent. */
type GateResult = GateApplied | GateFailed;

/** Context the delivery paths record in the outcome stream. */
interface DeliveryOutcomeInfo {
  gateMode: OutcomeGateMode;
  pInitiate?: number;
  legacyOutcome: DecisionOutcome;
  /** Set when this delivery was the fail-open legacy banding after a gate error. */
  gateFailed?: boolean;
  /** The intent that produced the delivery; `resume` is left implicit. */
  intent?: OutreachIntent;
  /** The digest candidate behind the delivery, when there was one. */
  candidateId?: string;
}

/** Map a provider's completion usage onto the Jev-style token pair. */
function toJudgmentUsage(usage: CompletionUsage | undefined): JudgmentUsage | undefined {
  if (usage === undefined) return undefined;
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

/** A fresh reciprocity state, mirroring `reciprocity.ts`'s `INITIAL_RECIPROCITY`. */
const INITIAL_RECIPROCITY_STATE: ReciprocityState = INITIAL_RECIPROCITY;

/**
 * Express a utility verdict in the `DecisionBreakdown` shape every delivery and
 * audit path already speaks, so `utility` needs no parallel plumbing.
 *
 * The four factors that actually decided the outcome carry the utility
 * arithmetic: `intensity` is the candidate's `value`, `timeFitness` and
 * `frequencyLimit` are its moment-quality factors, and `silenceFactor` is the
 * ratio of absence to threshold, clamped — 1 means "at least as absent as the
 * threshold requires". The emotion fields (`valence`/`arousal`/`socialNeed`) are
 * **zeroed** rather than echoed from the live state: under `utility` emotion is a
 * tone layer, not an input to "when should we speak", and a breakdown that showed
 * numbers which did not participate would invite reading them as causes. The
 * prompt reads the live emotion directly from the context bundle, so nothing the
 * model sees depends on this.
 */
function utilityBreakdownFor(
  breakdown: UtilityBreakdown,
  clocks: ConversationClocks,
  now: number,
  counters: { sentThisHour: number; sentToday: number },
): DecisionBreakdown {
  const absenceMinutes = clocks.lastUserMessageAt === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, now - clocks.lastUserMessageAt) / 60_000;
  const required = Math.max(1, breakdown.silenceThresholdMinutes);
  const silenceFactor = Number.isFinite(absenceMinutes)
    ? Math.min(1, absenceMinutes / required)
    : 1;
  return {
    valence: 0,
    arousal: 0,
    socialNeed: 0,
    intensity: breakdown.value,
    timeFitness: breakdown.timeFitness,
    silenceFactor,
    frequencyLimit: breakdown.sendBudget,
    silenceMinutes: absenceMinutes,
    sentThisHour: counters.sentThisHour,
    sentToday: counters.sentToday,
    score: breakdown.utility,
  };
}

/** Whether a tick made at least one token-bearing provider call. */
function hasTickUsage(usage: JevAuditTickUsage): boolean {
  return usage.assessment !== undefined || usage.gate !== undefined || usage.generation !== undefined;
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
 * Validate the optional `probabilities.initiate` value.
 *
 * An absent value is allowed (`defer`/`silent` need no probability), but a
 * present value must be a finite number in `[0, 1]`. Out-of-range probabilities
 * would otherwise flow into the outcome stream and calibration, where they are
 * skipped from bins yet still counted in the total/Brier — silently corrupting
 * the report (F3). Throwing routes the caller through the established fail-open.
 */
function parseInitiateProbability(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(
      `gate "initiate" probability must be a finite number in [0, 1]; got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Map the Jev answers to a decision outcome.
 *
 * - `initiate` with `probabilities.initiate >= threshold` → `generate`
 * - `defer` → `hold` (contentless stub, no LLM call)
 * - `silent`, or `initiate` below the threshold → `skip`
 *
 * Throws when the `gate` answer is missing, the wrong discriminant, carries an
 * unknown `choice`, lacks a finite `probabilities.initiate` (for `initiate`), or
 * presents an out-of-range probability — so the caller's fail-open path applies
 * and a malformed-but-parseable answer can never silently masquerade as a skip
 * or corrupt calibration binning.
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
  const pInitiate = parseInitiateProbability(gate.probabilities['initiate']);
  if (gate.choice === 'initiate') {
    if (pInitiate === undefined) {
      throw new Error('jev gate answer "gate" is missing a finite "probabilities.initiate"');
    }
    return pInitiate >= threshold
      ? { outcome: 'generate', rule: 'initiate_above_threshold', choice: 'initiate', pInitiate }
      : { outcome: 'skip', rule: 'initiate_below_threshold', choice: 'initiate', pInitiate };
  }
  if (gate.choice === 'defer') {
    return { outcome: 'hold', rule: 'defer', choice: 'defer', ...(pInitiate === undefined ? {} : { pInitiate }) };
  }
  if (gate.choice === 'silent') {
    return { outcome: 'skip', rule: 'silent', choice: 'silent', ...(pInitiate === undefined ? {} : { pInitiate }) };
  }
  throw new Error(`jev gate answer "gate" has an unknown choice ${JSON.stringify(gate.choice)}`);
}

/**
 * Parse the `llm` gate's strict JSON contract.
 *
 * Accepts an optional single code fence around the object. Throws on malformed
 * JSON, a missing/invalid `choice`, or a missing/non-finite/out-of-range
 * `pInitiate`, so the caller's fail-open path applies and a malformed completion
 * can never silently masquerade as a decision or corrupt calibration binning.
 */
function parseLlmGateResponse(content: string, threshold: number): GateMapping {
  let text = content.trim();
  if (text.startsWith('```')) {
    text = text
      .replace(/^```[a-zA-Z0-9_-]*\s*/, '')
      .replace(/\s*```$/, '')
      .trim();
  }
  const parsed: unknown = JSON.parse(text); // throws on malformed JSON
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('llm gate response was not a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const choice = record['choice'];
  const pInitiate = record['pInitiate'];
  if (
    typeof pInitiate !== 'number' ||
    !Number.isFinite(pInitiate) ||
    pInitiate < 0 ||
    pInitiate > 1
  ) {
    throw new Error('llm gate response is missing a finite "pInitiate" in [0, 1]');
  }
  if (choice === 'initiate') {
    return pInitiate >= threshold
      ? { outcome: 'generate', rule: 'llm_initiate_above_threshold', choice, pInitiate }
      : { outcome: 'skip', rule: 'llm_initiate_below_threshold', choice, pInitiate };
  }
  if (choice === 'defer') return { outcome: 'hold', rule: 'llm_defer', choice, pInitiate };
  if (choice === 'silent') return { outcome: 'skip', rule: 'llm_silent', choice, pInitiate };
  throw new Error(`llm gate response has an unknown choice ${JSON.stringify(choice)}`);
}

/** Shape an LLM gate mapping as a Jev-style `gate` choice answer for the audit. */
function summarizeGateAnswer(mapped: GateMapping): Record<string, unknown> {
  const probabilities: Record<string, number> = {};
  if (mapped.pInitiate !== undefined) probabilities['initiate'] = mapped.pInitiate;
  return {
    gate: {
      type: 'choice',
      choice: mapped.choice,
      probabilities,
      confidence: 1,
    },
  };
}

/** Assemble one audit record for a completed gate judgment. */
function buildAuditEntry(
  sessionId: string,
  ts: number,
  state: Record<string, unknown>,
  questions: Record<string, JevQuestion>,
  answers: Record<string, unknown>,
  mapped: GateMapping,
  decision: DecisionResult,
  legacyOutcome: DecisionOutcome,
  provider: GateProvider,
  latencyMs: number,
  usage: JudgmentUsage | undefined,
): JevAuditEntry {
  const entry: JevAuditEntry = {
    ts,
    sessionId,
    state,
    questions: Object.keys(questions),
    answers,
    mappedOutcome: mapped.outcome,
    legacyOutcome,
    score: decision.score,
    breakdown: {
      intensity: decision.breakdown.intensity,
      timeFitness: decision.breakdown.timeFitness,
      silenceFactor: decision.breakdown.silenceFactor,
      frequencyLimit: decision.breakdown.frequencyLimit,
    },
    provider,
    latencyMs,
  };
  if (usage !== undefined) entry.usage = usage;
  return entry;
}

/**
 * Audit record for a tick that acted on a remembered verdict instead of asking
 * the gate. The same shape as a judgment's record, marked `memoHit` and without
 * a latency, since nothing was called. It is appended only when the tick went on
 * to spend tokens under the reused verdict.
 */
/**
 * Audit record for a tick that acted on a remembered gate *attempt* instead of
 * asking the gate. Two shapes, both marked `memoHit` and without a latency since
 * nothing was called:
 *
 * - `rule: 'memo'` — a verdict was reused; it carries the answers that produced it.
 * - `rule: 'memo_failed'` — the remembered attempt *failed*, so the tick ran
 *   fail-open on the legacy banding. It carries no answers, and calibration
 *   counts only its cost, never a judgment or a gate call.
 *
 * Appended only when the tick went on to spend tokens; a memo hit that spent
 * nothing has nothing to report.
 */
function buildMemoAuditEntry(
  sessionId: string,
  ts: number,
  state: Record<string, unknown>,
  verdict: GateVerdict,
  decision: DecisionResult,
  legacyOutcome: DecisionOutcome,
  rule: 'memo' | 'memo_failed' = 'memo',
  context: {
    policy?: 'score' | 'utility';
    intent?: OutreachIntent;
    candidateId?: string;
    utility?: JevAuditEntry['utility'];
  } = {},
): JevAuditEntry {
  const mapped: GateMapping = {
    outcome: verdict.outcome,
    rule,
    choice: '',
    ...(verdict.pInitiate === undefined ? {} : { pInitiate: verdict.pInitiate }),
  };
  const entry = buildAuditEntry(
    sessionId,
    ts,
    state,
    {},
    verdict.answers,
    mapped,
    decision,
    legacyOutcome,
    verdict.provider,
    0,
    undefined,
  );
  delete entry.latencyMs;
  entry.memoHit = true;
  applyGateContext(entry, context);
  return entry;
}

/**
 * Attach the phase-2 context to an audit line.
 *
 * Every field is optional and written only when set, so a `score`-policy line is
 * byte-identical to what phase 1 wrote.
 */
function applyGateContext(
  entry: JevAuditEntry,
  context: {
    policy?: 'score' | 'utility';
    intent?: OutreachIntent;
    candidateId?: string;
    utility?: JevAuditEntry['utility'];
  },
): void {
  if (context.policy !== undefined) entry.policy = context.policy;
  if (context.intent !== undefined) entry.intent = context.intent;
  if (context.candidateId !== undefined) entry.candidateId = context.candidateId;
  if (context.utility !== undefined) entry.utility = { ...context.utility };
}
