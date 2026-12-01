import type { Unsubscribe } from '../../core/event-bus.js';
import type { JsonStore, JsonStoreReadResult } from '../../core/storage.js';
import type { Message } from '../../core/types.js';
import type { JevProvider } from '../../jev/types.js';
import type { Plugin, PluginContext } from '../../plugins/types.js';
import { defaultConfigWarn, type ConfigWarning } from '../../config/fields.js';
import {
  resolveProactiveChatConfig,
  type ConfigWarnHandler,
  type ProactiveChatConfig,
} from './config.js';
import { buildContextBundle } from './context.js';
import { CandidateStore, IntentSendLog, OpenLoopStore } from './candidates.js';
import { DelayedQueue } from './delayed-queue.js';
import {
  buildDigestRequest,
  DigestScheduler,
  parseDigest,
  type DigestInput,
  type ParsedDigest,
} from './digest.js';
import {
  applyUserMessageCoupling,
  clampEmotionState,
  DEFAULT_EMOTION_DYNAMICS,
  DEFAULT_EMOTION_STATE,
  EmotionStore,
  evolveEmotion,
  isDefaultEmotion,
  isEmotionState,
} from './emotion.js';
import { Heartbeat } from './heartbeat.js';
import { IntentPriorStore, candidateWindow, defaultExpireMinutes } from './intent.js';
import { JevAuditLog, type JevAuditSink } from './jev-audit.js';
import type { JsonlFs } from './jsonl-log.js';
import {
  OutcomesLog,
  OutcomeTracker,
  pendingDeliveries,
  type AnnotatedOutcomeEvent,
  type DeliveredOutcomeEvent,
  type OutcomeResolvedPayload,
  type OutcomesSink,
  type ResolvedOutcomeEvent,
} from './outcomes.js';

/** Narrow an outcome line to a `delivered` record. */
function isDeliveredEvent(event: { type?: string }): event is DeliveredOutcomeEvent {
  return event.type === 'delivered';
}
import { PolicyShadowLog, type PolicyShadowSink } from './policy-shadow.js';
import { ReciprocityStore } from './reciprocity.js';
import { RhythmStore } from './rhythm.js';
import { ActivityWindow } from './heat.js';
import { SendLog } from './sends.js';
import {
  LAST_OUTREACH_TEXT_MAX_CHARS,
  isProactivePersistedSession,
  PROACTIVE_CHAT_SNAPSHOT_VERSION,
  PROACTIVE_CHAT_SNAPSHOT_VERSION_V1,
  type EmotionState,
  type HeldStub,
  type OutreachCandidate,
  type ProactiveChatSnapshot,
  type ProactiveChatSnapshotAny,
  type ProactiveDeliveryHandler,
  type ProactivePersistedSession,
} from './types.js';

/** Plugin name used for config lookup and registry identity. */
export const PROACTIVE_CHAT_PLUGIN_NAME = 'proactive-chat';

/** Plugin version. */
export const PROACTIVE_CHAT_PLUGIN_VERSION = '0.2.0';

/** Scheduler task name for the evaluation heartbeat. */
export const PROACTIVE_CHAT_TASK_NAME = 'proactive-chat.heartbeat';

/** `JsonStore` name under which plugin state is persisted. */
export const PROACTIVE_CHAT_STATE_NAME = 'proactive-chat';

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Hours a session stays in the snapshot after it was last written.
 *
 * NOTE: not used for retention *yet*. The kernel's sessions are in-memory, so a
 * restored session can only be matched once the host recreates it — but
 * `plugin.test.ts` pins the opposite of the design doc's §6.5.1 "dormant session"
 * rule: a session that is not live at save time must be dropped, not kept.
 * That file is this plugin's wiring oracle and is not modified, so dormant
 * retention is deferred; only the timestamp is written, for the migration path
 * and for phase 2, when candidates make retention worth revisiting.
 */
export const DORMANT_SESSION_TTL_HOURS = 24 * 7;

/** How far a message stamp may be from the plugin clock and still be trusted. */
const RECENT_STAMP_WINDOW_MS = 60 * 60_000;

/** Validate the outer snapshot envelope; inner entries are guarded per-field. */
function isSnapshot(data: unknown): data is ProactiveChatSnapshotAny {
  if (typeof data !== 'object' || data === null) return false;
  const record = data as Record<string, unknown>;
  if (
    record['version'] !== PROACTIVE_CHAT_SNAPSHOT_VERSION &&
    record['version'] !== PROACTIVE_CHAT_SNAPSHOT_VERSION_V1
  ) {
    return false;
  }
  if (!isFiniteNumber(record['savedAt'])) return false;
  const sessions = record['sessions'];
  return typeof sessions === 'object' && sessions !== null && !Array.isArray(sessions);
}

/** Options for {@link ProactiveChatPlugin}. */
export interface ProactiveChatPluginOptions {
  /** Injectable clock (ms since epoch). Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Warning sink for config fields silently replaced by defaults. Defaults to
   * the shared `console.warn`-based {@link ConfigWarnHandler}.
   */
  onWarn?: ConfigWarnHandler;
  /**
   * Optional awaited delivery transport (the HTTP bridge supplies one that POSTs
   * to its callback URL). When present, the plugin awaits it *before* recording
   * a send slot; a rejection emits `proactive:delegate-failed` /
   * `proactive:delivery-failed` and skips the slot so a later tick can retry.
   * When absent, behavior is exactly the event-bus fallback used by non-bridge
   * deployments.
   */
  deliveryHandler?: ProactiveDeliveryHandler;
  /**
   * Optional Jev judgment provider override. When present it takes precedence
   * over the kernel-provided `ctx.jev` (the bridge/tests inject one); when
   * absent the plugin falls back to `ctx.jev`.
   */
  jev?: JevProvider;
  /**
   * Optional audit sink override (tests). When a judgment gate is configured
   * and this is absent, the plugin builds a real {@link JevAuditLog} under the
   * storage data dir.
   */
  jevAudit?: JevAuditSink;
  /**
   * Optional outcome-stream override (tests). When absent, the plugin builds a
   * real {@link OutcomesLog} under the storage data dir.
   */
  outcomes?: OutcomesSink;
  /**
   * Injectable filesystem for the real outcome log (tests). Only used when
   * `outcomes` is absent, so a test can seed an on-disk stream and exercise the
   * init-time replay of unresolved deliveries.
   */
  outcomesFs?: JsonlFs;
  /**
   * Optional `utility-shadow` stream override (tests). When absent and the
   * policy is `utility-shadow`, a real {@link PolicyShadowLog} is built under the
   * storage data dir.
   */
  shadow?: PolicyShadowSink;
}

/**
 * Agent-initiated conversation plugin.
 *
 * A heartbeat runs a two-stage gate per candidate session: a deterministic
 * guardrail/score pass ({@link decide}) decides whether to *ask*, and the LLM
 * ({@link generateThought}) decides what to say — or vetoes with `SKIP`.
 *
 * LLM spend is deliberately minimized: guardrails run before any LLM call, and
 * the HOLD band queues a contentless stub until a later tick promotes it.
 */
export class ProactiveChatPlugin implements Plugin {
  readonly name = PROACTIVE_CHAT_PLUGIN_NAME;
  readonly version = PROACTIVE_CHAT_PLUGIN_VERSION;

  #ctx: PluginContext | undefined;
  #config: ProactiveChatConfig | undefined;
  #emotionStore: EmotionStore | undefined;
  #queue: DelayedQueue | undefined;
  #heartbeatModule: Heartbeat | undefined;
  #outcomesTracker: OutcomeTracker | undefined;
  #storage: JsonStore | undefined;
  #unsubscribeMessage: Unsubscribe | undefined;
  /** Subscription to the kernel's relayed external events (contract v4). */
  #unsubscribeExternal: Unsubscribe | undefined;
  #heartbeatTicks = 0;
  #heartbeatRunning = false;
  #stopped = false;
  readonly #sends = new SendLog();
  readonly #nowFn: () => number;
  readonly #onWarn: ConfigWarnHandler | undefined;
  readonly #deliveryHandler: ProactiveDeliveryHandler | undefined;
  readonly #jevOption: JevProvider | undefined;
  readonly #jevAuditOption: JevAuditSink | undefined;
  readonly #outcomesOption: OutcomesSink | undefined;
  readonly #outcomesFsOption: JsonlFs | undefined;
  readonly #shadowOption: PolicyShadowSink | undefined;
  /** Per-session reciprocity state; survives re-init only through the snapshot. */
  readonly #reciprocity = new ReciprocityStore();
  /** Phase 3: the learned rhythm histogram (counts only, never text). */
  readonly #rhythm = new RhythmStore();
  /** Phase 3: recent user messages / turn ends across sessions, for the busy guard. */
  readonly #activity = new ActivityWindow();
  /** Phase 2: digest proposals, their lifecycle, and the intent bookkeeping. */
  readonly #candidates = new CandidateStore();
  readonly #openLoops = new OpenLoopStore();
  readonly #intentPriors = new IntentPriorStore();
  readonly #intentSends = new IntentSendLog();
  readonly #lastOutreach = new Map<string, { text: string; at: number }>();
  /** Debounced digest scheduling, one pending per session. */
  #digestScheduler: DigestScheduler | undefined;
  /** Sessions whose digest is running, so a tick never doubles one. */
  readonly #digestInFlight = new Set<string>();

  constructor(options: ProactiveChatPluginOptions = {}) {
    this.#nowFn = options.now ?? (() => Date.now());
    this.#onWarn = options.onWarn;
    this.#deliveryHandler = options.deliveryHandler;
    this.#jevOption = options.jev;
    this.#jevAuditOption = options.jevAudit;
    this.#outcomesOption = options.outcomes;
    this.#outcomesFsOption = options.outcomesFs;
    this.#shadowOption = options.shadow;
  }

  /** PluginContext captured at init; `undefined` before init / after teardown. */
  get context(): PluginContext | undefined {
    return this.#ctx;
  }

  /** Resolved configuration in effect; `undefined` before init / after teardown. */
  get config(): ProactiveChatConfig | undefined {
    return this.#config;
  }

  /** Observability hook: stored (un-evolved) emotion state for a session. */
  emotionState(sessionId: string): EmotionState | undefined {
    return this.#emotionStore?.peek(sessionId);
  }

  /** Observability hook: held HOLD-band stubs for a session. */
  heldStubs(sessionId: string): readonly HeldStub[] {
    return this.#queue?.entries(sessionId) ?? [];
  }

  /** Observability hook: tracked proactive send timestamps for a session. */
  sendTimestamps(sessionId: string): readonly number[] {
    return this.#sends.recent(sessionId, this.#nowFn());
  }

  /**
   * Run one heartbeat evaluation immediately (scheduler-independent).
   *
   * Reentrancy-guarded so a manual trigger overlapping a scheduled tick is
   * skipped rather than double-evaluating sessions. Used by the HTTP bridge.
   */
  async runOnce(): Promise<void> {
    await this.#runHeartbeat();
  }

  init(ctx: PluginContext): void {
    this.#stopped = false;
    this.#ctx = ctx;
    this.#storage = ctx.storage;
    this.#heartbeatTicks = 0;
    // Re-init must not leak state from a previous lifecycle: stale send
    // timestamps would otherwise survive teardown→init when the snapshot lacks
    // the session, and a live subscription would double-apply message coupling.
    this.#sends.clear();
    this.#reciprocity.clear();
    this.#rhythm.clear();
    this.#activity.clear();
    this.#candidates.clear();
    this.#openLoops.clear();
    this.#intentPriors.clear();
    this.#intentSends.clear();
    this.#lastOutreach.clear();
    this.#digestInFlight.clear();
    this.#unsubscribeMessage?.();
    this.#unsubscribeMessage = undefined;
    this.#unsubscribeExternal?.();
    this.#unsubscribeExternal = undefined;
    const onWarn = this.#onWarn ?? defaultConfigWarn;
    const config = resolveProactiveChatConfig(ctx.config['proactiveChat'], { onWarn });
    this.#config = config;
    this.#digestScheduler = new DigestScheduler({
      debounceMinutes: config.digest.debounceMinutes,
    });
    this.#emotionStore = new EmotionStore({
      now: this.#nowFn,
      config: config.emotion,
      initialState: DEFAULT_EMOTION_STATE,
    });
    this.#queue = new DelayedQueue({
      maxSize: config.delayedQueue.maxSize,
      maxAgeHours: config.delayedQueue.maxAgeHours,
      now: this.#nowFn,
    });

    // The gate mode is user config; the provider is kernel/injected. When the
    // gate is enabled without a provider the heartbeat silently falls back to
    // the legacy score banding, so make that loud (once, at init) but never
    // mutate the configured mode. No audit sink is built either: the gate can
    // never run, so the log would only ever be empty.
    const jev = this.#jevOption ?? ctx.jev;
    const gateMode = config.decision.gate.mode;
    if (gateMode === 'jev' && jev === undefined) {
      const warning: ConfigWarning = {
        field: 'decision.gate.mode',
        value: gateMode,
        reason:
          'jev gate enabled but no provider configured — missing JEV_API_KEY? falling back to score mode',
      };
      onWarn(warning);
    }
    const auditEnabled = (gateMode === 'jev' && jev !== undefined) || gateMode === 'llm';

    // Outcome feedback stream: append-only, always on, separate from the
    // snapshot. Replayed at init so an engagement sweep can span a restart.
    const outcomesTracker = this.#buildOutcomeTracker(ctx, config);
    this.#outcomesTracker = outcomesTracker;

    // The per-session pipeline lives in its own deep module; the plugin supplies
    // the adapters (clock, stores, outbound send, event bus, persistence, stop
    // flag) and keeps the lifecycle/scheduling concerns.
    const emotionStore = this.#emotionStore;
    const queue = this.#queue;
    const reciprocity = this.#reciprocity;
    const shadowEnabled = config.decision.policy === 'utility-shadow';
    this.#heartbeatModule = new Heartbeat({
      config,
      now: this.#nowFn,
      emotion: emotionStore,
      queue,
      sends: {
        recent: (sessionId, atMs) => this.#sends.recent(sessionId, atMs),
        record: (sessionId, atMs) => this.#sends.record(sessionId, atMs),
      },
      llm: ctx.llm,
      bundle: (sessionId, emotion, atMs) =>
        buildContextBundle(ctx.sessions, sessionId, emotion, atMs, {
          historyTailMessages: config.context.historyTailMessages,
          timeZone: config.timezone.user,
        }),
      send: (sessionId, content, metadata) => ctx.send(sessionId, content, metadata),
      emit: (topic, payload) => {
        ctx.eventBus.emit(topic, payload);
      },
      deliveryHandler: this.#deliveryHandler,
      jev,
      audit: auditEnabled
        ? (this.#jevAuditOption ?? new JevAuditLog({ dataDir: ctx.storage.dataDir }))
        : undefined,
      outcomes: {
        recordDelivered: (event) => outcomesTracker.recordDelivered(event),
        sweep: (atMs) => {
          outcomesTracker.sweep(atMs);
        },
        hasPending: (sessionId) => this.#hasPendingOutreach(sessionId),
      },
      reciprocity: {
        get: (sessionId) => reciprocity.get(sessionId),
        set: (sessionId, state) => reciprocity.set(sessionId, state),
      },
      candidates: {
        select: (sessionId, priors, atMs, thresholds, blocked) =>
          this.#candidates.select(sessionId, priors, atMs, thresholds, blocked),
        applyGateAnswer: (sessionId, id, answer, atMs, baseIntervalMs) =>
          this.#candidates.applyGateAnswer(sessionId, id, answer, atMs, baseIntervalMs),
        markSent: (sessionId, id) => this.#candidates.markSent(sessionId, id),
        markResolved: (sessionId) => this.#candidates.markResolved(sessionId),
        prune: (atMs) => {
          this.#candidates.prune(atMs);
          this.#openLoops.prune(atMs);
        },
      },
      intentPriors: {
        get: (sessionId, intent, fallback) => this.#intentPriors.get(sessionId, intent, fallback),
        update: (sessionId, intent, target, fallbackPrior, alpha) =>
          this.#intentPriors.update(sessionId, intent, target, fallbackPrior, alpha),
        all: (sessionId) => this.#intentPriors.all(sessionId),
      },
      intentSends: {
        counts: (sessionId, intent, atMs) => this.#intentSends.counts(sessionId, intent, atMs),
        record: (sessionId, intent, atMs) => this.#intentSends.record(sessionId, intent, atMs),
      },
      rhythm: {
        get: (sessionId, atMs, halfLifeDays) => this.#rhythm.get(sessionId, atMs, halfLifeDays),
        record: (sessionId, at, halfLifeDays, timeZone) =>
          this.#rhythm.record(sessionId, at, halfLifeDays, timeZone),
      },
      activity: {
        snapshot: (atMs) => this.#activity.snapshot(atMs),
      },
      lastOutreach: {
        get: (sessionId) => this.#lastOutreach.get(sessionId),
        set: (sessionId, text, at) => {
          this.#lastOutreach.set(sessionId, {
            text: text.slice(0, LAST_OUTREACH_TEXT_MAX_CHARS),
            at,
          });
        },
      },
      ...(shadowEnabled
        ? {
            shadow:
              this.#shadowOption ?? new PolicyShadowLog({ dataDir: ctx.storage.dataDir }),
          }
        : {}),
      persist: () => this.#save(),
      isStopped: () => this.#stopped,
    });

    if (config.persistence.enabled) this.#restore();

    // User messages signal presence: excitement rises while the urge to reach
    // out drops. Agent-originated messages deliberately do not couple.
    this.#unsubscribeMessage = ctx.eventBus.on('message:appended', (payload) => {
      this.#handleMessageAppended(payload);
    });

    // Contract v4: an external event becomes a candidate of the `event` intent.
    // The plugin decides what the event means; the kernel and the bridge only
    // relay it. Subscribed only when a policy that reads candidates is active:
    // `score` never consults the candidate store, so an event there would be
    // work with no consumer — and `plugin.test.ts` pins that the plugin holds
    // exactly one subscription under the default policy.
    if (config.decision.policy !== 'score') {
      this.#unsubscribeExternal = ctx.eventBus.on('external:event', (payload) => {
        this.#handleExternalEvent(payload);
      });
    }

    ctx.scheduler.registerTask({
      name: PROACTIVE_CHAT_TASK_NAME,
      intervalMs: config.heartbeat.intervalMs,
      run: () => this.#runHeartbeat(),
    });
    console.log(`[plugin] registered ${this.name}@${this.version}`);
  }

  teardown(): void {
    // Set before cancelling so an in-flight heartbeat aborts silently.
    this.#stopped = true;
    this.#unsubscribeMessage?.();
    this.#unsubscribeMessage = undefined;
    this.#unsubscribeExternal?.();
    this.#unsubscribeExternal = undefined;
    this.#ctx?.scheduler.cancelTask(PROACTIVE_CHAT_TASK_NAME);
    if (this.#config?.persistence.enabled) this.#save();
    this.#queue?.clear();
    this.#emotionStore?.clear();
    this.#heartbeatModule = undefined;
    this.#outcomesTracker = undefined;
    this.#sends.clear();
    this.#reciprocity.clear();
    this.#rhythm.clear();
    this.#activity.clear();
    this.#candidates.clear();
    this.#openLoops.clear();
    this.#intentPriors.clear();
    this.#intentSends.clear();
    this.#lastOutreach.clear();
    this.#digestInFlight.clear();
    this.#digestScheduler?.clearAll();
    this.#digestScheduler = undefined;
    this.#ctx = undefined;
    this.#config = undefined;
    this.#storage = undefined;
    console.log(`[plugin] stopped ${this.name}@${this.version}`);
  }

  /**
   * Build the outcome tracker. With an injected sink (tests) no replay happens;
   * with the real log, unresolved deliveries are replayed from disk so an
   * engagement sweep can span a restart.
   */
  #buildOutcomeTracker(ctx: PluginContext, config: ProactiveChatConfig): OutcomeTracker {
    let sink: OutcomesSink;
    let initialDelivered: DeliveredOutcomeEvent[];
    let initialAnnotated: AnnotatedOutcomeEvent[] | undefined;
    let resolvedForSeeding: ResolvedOutcomeEvent[] | undefined;
    let deliveredForSeeding: DeliveredOutcomeEvent[] | undefined;
    if (this.#outcomesOption) {
      sink = this.#outcomesOption;
      initialDelivered = [];
    } else {
      const log = new OutcomesLog({ dataDir: ctx.storage.dataDir, fs: this.#outcomesFsOption });
      sink = log;
      const events = log.read();
      initialDelivered = pendingDeliveries(events);
      // Replayed so a restart cannot re-label a delivery the digest already read,
      // and so a resolution that landed just before the restart is still
      // labelable afterwards (a lost label can be a lost `negative`).
      initialAnnotated = events.filter(
        (event): event is AnnotatedOutcomeEvent => event.type === 'annotated',
      );
      resolvedForSeeding = events.filter(
        (event): event is ResolvedOutcomeEvent => event.type === 'resolved',
      );
      deliveredForSeeding = events.filter(isDeliveredEvent);
    }
    const tracker = new OutcomeTracker({
      sink,
      engagementWindowMs: config.outcomes.engagementWindowHours * 60 * 60 * 1000,
      now: this.#nowFn,
      emit: (payload) => {
        // The adaptive threshold moves only where an outcome line was written.
        this.#heartbeatModule?.applyResolution(payload.sessionId, {
          outcome: payload.outcome,
          latencyMs: payload.latencyMs,
          resolvedAt: this.#nowFn(),
        });
        ctx.eventBus.emit('outcome:resolved', payload);
      },
      emitAnnotated: (payload) => {
        this.#heartbeatModule?.applyReactionLabel(
          payload.sessionId,
          payload.reaction,
          payload.intent,
          payload.latencyMs,
          this.#nowFn(),
        );
        ctx.eventBus.emit('outcome:annotated', payload);
      },
      initialDelivered,
      ...(initialAnnotated === undefined ? {} : { initialAnnotated }),
    });
    // A resolution that landed just before a restart is still labelable: without
    // this the pending-label queue starts empty and that outcome can never be
    // annotated — including a `negative`, the only automatic mute signal.
    if (resolvedForSeeding !== undefined && deliveredForSeeding !== undefined) {
      tracker.seedAnnotationQueue(resolvedForSeeding, deliveredForSeeding);
    }
    return tracker;
  }

  /** Whether a delivery for the session is still awaiting the user's answer. */
  #hasPendingOutreach(sessionId: string): boolean {
    return this.#outcomesTracker?.hasPending(sessionId) === true;
  }

  /** Couple a user message to the session's emotion state. */
  #handleMessageAppended(payload: unknown): void {
    const config = this.#config;
    const store = this.#emotionStore;
    if (!config || !store || this.#stopped) return;
    if (typeof payload !== 'object' || payload === null) return;
    const message = (payload as { message?: Message }).message;
    if (message === undefined) return;
    // The host composed and spoke an outreach in delegate mode. This is the only
    // writer of `lastOutreach` on that path — `self` mode records its own send
    // directly — and without it the next brief cannot say "do not repeat" and the
    // digest has nothing to label, so a `negative` could never be detected.
    if (
      message.role === 'agent' &&
      message.metadata?.origin === 'outreach' &&
      message.content !== ''
    ) {
      this.#lastOutreach.set(message.sessionId, {
        text: message.content.slice(0, LAST_OUTREACH_TEXT_MAX_CHARS),
        at: message.timestamp,
      });
    }
    // A finished host turn schedules a digest, but only a `reply` with a user
    // side: our own outreach turns carry no conversation to summarise, and a
    // content-less `unknown` marker carries nothing at all. This runs before the
    // user-role filter below because a turn-end is an `agent` message.
    if (this.#isTurnEnd(message)) {
      this.#digestScheduler?.noteTurnEnd(message.sessionId, this.#nowFn());
      // A finished turn is a *boundary*: for the next 20 minutes another session
      // may reach this user at `heat = 1.2` (design doc §6.4.4). Gated the same
      // way as the histogram: `score` has no reader for it.
      if (this.#config?.rhythm.enabled === true && this.#config.decision.policy !== 'score') {
        const turnNow = this.#nowFn();
        const turnTrusted =
          Number.isFinite(message.timestamp) &&
          Math.abs(turnNow - message.timestamp) <= RECENT_STAMP_WINDOW_MS;
        this.#activity.noteTurnEnd(message.sessionId, turnTrusted ? message.timestamp : turnNow);
      }
      return;
    }
    // Pin: only a USER message resolves a pending delivery. The agent messages
    // this plugin itself appends (self delivery) also emit `message:appended`,
    // but must never mark the plugin's own outreach as engaged — hence the role
    // check must gate both the emotion coupling and the outcome resolution.
    if (message === undefined || message.role !== 'user') return;
    // `get` evolves the stored state to the current clock time first.
    const current = store.get(message.sessionId);
    store.set(
      message.sessionId,
      applyUserMessageCoupling(current, {
        userMessageArousalBump: config.emotion.userMessageArousalBump,
        interactionSocialNeedReset: config.emotion.interactionSocialNeedReset,
      }),
    );
    // A user message is engagement: resolve the session's earliest pending
    // delivery (FIFO). Shares this one subscription — agent messages never reach
    // here, so the plugin's own outreach cannot mark itself engaged.
    this.#outcomesTracker?.resolveOnUserMessage(message.sessionId);
    // The user is present: the consecutive-unanswered streak ends here.
    this.#heartbeatModule?.noteUserPresence(message.sessionId);
    // What the gate reads first has just changed: its earlier verdict is stale.
    this.#heartbeatModule?.forgetGateVerdict(message.sessionId);
    // A user message pushes a not-yet-run digest forward, so a burst of turns
    // collapses into one summary (design doc §6.2.3).
    this.#digestScheduler?.noteUserMessage(message.sessionId, this.#nowFn());
    // Phase 3 signals. The rhythm histogram learns *when* this user writes (counts
    // only, never text) and the activity window feeds the busy guard, which reads
    // every session but the one being judged.
    this.#noteActivity(message);
  }

  /**
   * Turn one relayed external event into an `event`-intent candidate.
   *
   * The event is not a message: nothing is appended to the transcript, so the
   * user never "said" it and the digest never has to explain it. What it becomes
   * is a candidate the policy might send — with the event's own summary as its
   * reason and no message evidence, because there is no transcript line to cite.
   * The `event` intent's rules (θ 0.5, 2/day, 24h expiry) bound it like any other.
   *
   * Candidates of this kind are only useful under `utility`/`utility-shadow`:
   * `score` never reads the candidate store, so nothing is created there.
   */
  #handleExternalEvent(payload: unknown): void {
    const config = this.#config;
    if (!config || this.#stopped) return;
    if (config.decision.policy === 'score') return;
    if (typeof payload !== 'object' || payload === null) return;
    const event = payload as { sessionId?: unknown; kind?: unknown; summary?: unknown; at?: unknown };
    if (typeof event.sessionId !== 'string' || event.sessionId === '') return;
    if (typeof event.summary !== 'string' || event.summary.trim() === '') return;
    const now = this.#nowFn();
    // The event's `at` is when the *thing happened*, which may be in the future (a
    // calendar entry for next week) or stale (a retried delivery). It anchors the
    // candidate's window, but it must never move the clock: `prune` is global (it
    // walks every session), so pruning against a far-future event would silently
    // delete other sessions' live candidates. Clamp it to `now` and prune against
    // `now`.
    const rawAt = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now;
    const at = Math.min(rawAt, now);
    const rule = config.decision.intents.event;
    // The intent's own not-before floor applies here too: an operator who sets
    // `decision.intents.event.notBeforeMinutes` expects it honored.
    const window = candidateWindow(at, rule, rule.notBeforeMinutes, defaultExpireMinutes(rule));
    const summary = event.summary.trim().slice(0, config.digest.maxSummaryChars);
    this.#candidates.add(event.sessionId, [
      {
        id: `ev${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        sessionId: event.sessionId,
        intent: 'event',
        reason: summary,
        // No transcript evidence: an external event cites nothing the user said,
        // and inventing an id would defeat the evidence gate everywhere else.
        // `source` is what makes an evidence-free candidate legal.
        evidence: [],
        source: 'event',
        createdAt: at,
        notBefore: window.notBefore,
        expireAt: window.expireAt,
        // An external fact is harder evidence than a digest inference, so it ranks
        // at the top of what its intent's prior allows. With the shipped `event`
        // prior (0.6) this is 1.0 × 0.6 = 0.6, which clears θ (0.5).
        priority: 1,
        state: 'proposed',
      },
    ]);
    // Prune against *now*, never against the event's own timestamp (see above).
    this.#candidates.prune(now);
  }

  /**
   * Feed the phase-3 signals from one user-role message.
   *
   * Both stores are fed here and only here, so they cannot drift: the histogram
   * learns the message's *time*, and the activity window learns that this session
   * was active (which silences the busy guard for every *other* session).
   */
  #noteActivity(message: Message): void {
    const config = this.#config;
    if (config === undefined || !config.rhythm.enabled) return;
    // `score` never reads either store, so writing them there would only persist
    // ~1KB of histogram per session that nothing ever consults — and it would
    // break the "default deployment writes no new state" promise.
    if (config.decision.policy === 'score') return;
    // The stamp is trusted only when it is close to the plugin's own clock. The
    // bridge and `SessionManager` stamp `Date.now()`, which can sit far from an
    // injected clock in tests; a stamp months away would land in a cell no tick
    // reads and be pruned out of the activity window immediately. Anything
    // implausible falls back to `now`, which is the honest reading.
    const now = this.#nowFn();
    const trusted =
      Number.isFinite(message.timestamp) &&
      Math.abs(now - message.timestamp) <= RECENT_STAMP_WINDOW_MS;
    const at = trusted ? message.timestamp : now;
    this.#rhythm.record(message.sessionId, at, config.rhythm.halfLifeDays, config.timezone.user);
    this.#activity.noteUserMessage(message.sessionId, at);
  }

  /**
   * A host turn finished (`turn-end`). Only a `reply` with a user side schedules
   * a digest: our own outreach turns carry no conversation to summarise, and a
   * content-less `unknown` marker carries nothing at all.
   */
  #isTurnEnd(message: Message): boolean {
    return message.role === 'agent' && message.metadata?.origin === 'reply';
  }

  /**
   * Reentrancy guard shared by the scheduler task and {@link runOnce}: a tick
   * requested while another is in flight is dropped.
   */
  async #runHeartbeat(): Promise<void> {
    if (this.#heartbeatRunning) return;
    this.#heartbeatRunning = true;
    try {
      await this.#heartbeat();
    } finally {
      this.#heartbeatRunning = false;
    }
  }

  /** One heartbeat tick: evaluate every candidate session. */
  async #heartbeat(): Promise<void> {
    const ctx = this.#ctx;
    const config = this.#config;
    if (!ctx || !config) return;
    if (!config.enabled) return;

    const now = this.#nowFn();
    // Digests run before the session loop, and only for sessions whose debounce
    // has elapsed: they are content signals, never sending decisions, so they
    // must not sit between a veto and the work a tick already does.
    //
    // The `score` policy is excluded outright, not merely by config default: the
    // digest writes emotion and candidate text, and `score`'s promise is that the
    // default deployment is byte-identical to the pre-policy plugin. An operator
    // who wants digests under `score` would be opting into a different product —
    // that is phase 4's decision, not a config flag.
    if (config.digest.enabled && config.decision.policy !== 'score') {
      await this.#runDueDigests(now);
    }
    if (this.#stopped) return;

    for (const session of ctx.sessions.list()) {
      if (this.#stopped) return;
      await this.#heartbeatModule?.tick(session, now);
    }

    this.#heartbeatTicks += 1;
    const interval = config.persistence.saveIntervalTicks;
    if (config.persistence.enabled && interval > 0 && this.#heartbeatTicks % interval === 0) {
      this.#save();
    }
  }

  /**
   * Run every digest whose debounce has elapsed.
   *
   * One session at a time, and each is dropped from the queue before the call so
   * a slow or failing digest cannot run twice on overlapping ticks. A failure
   * simply produces no digest: the policy's `resume` fallback is unaffected, and
   * there is no retry (design doc §6.2.3).
   */
  async #runDueDigests(now: number): Promise<void> {
    const scheduler = this.#digestScheduler;
    const ctx = this.#ctx;
    if (scheduler === undefined || ctx === undefined) return;
    for (const sessionId of scheduler.due(now)) {
      if (this.#stopped) return;
      if (this.#digestInFlight.has(sessionId)) continue;
      const session = ctx.sessions.get(sessionId);
      if (session === undefined) {
        // The session is gone: its pending digest has nothing to summarise.
        scheduler.clear(sessionId);
        continue;
      }
      scheduler.clear(sessionId);
      this.#digestInFlight.add(sessionId);
      try {
        await this.#runDigest(session.id, now);
      } finally {
        this.#digestInFlight.delete(sessionId);
      }
    }
  }

  /**
   * Ask the model for one digest and fold in whatever validated.
   *
   * Runs entirely outside `Heartbeat.tick`, so the "a vetoed tick spends zero
   * LLM calls" invariant is untouched: a digest happens only for a session whose
   * host turn has already finished, and it never sends.
   */
  async #runDigest(sessionId: string, now: number): Promise<void> {
    const ctx = this.#ctx;
    const config = this.#config;
    const emotionStore = this.#emotionStore;
    const tracker = this.#outcomesTracker;
    if (ctx === undefined || config === undefined || emotionStore === undefined) return;
    if (this.#stopped) return;

    const session = ctx.sessions.get(sessionId);
    if (session === undefined) return;

    // Only a transcript that actually holds a user message is worth summarising;
    // a host with no `post_llm_call` produces turn-ends with no user side.
    const userMessages = session.messages.filter((message) => message.role === 'user');
    if (userMessages.length === 0) return;

    const history = session.messages.slice(-config.digest.historyMessages);
    const lastOutreach = this.#lastOutreach.get(sessionId);
    const repliesSinceOutreach =
      lastOutreach === undefined
        ? []
        : session.messages.filter(
            (message) => message.role === 'user' && message.timestamp >= lastOutreach.at,
          );
    const target = tracker?.annotationTarget(sessionId);
    const input: DigestInput = {
      sessionId,
      history,
      ...(lastOutreach === undefined ? {} : { lastOutreachText: lastOutreach.text }),
      repliesSinceOutreach,
      emotion: emotionStore.get(sessionId, now),
      canLabelReaction: lastOutreach !== undefined && target !== undefined,
    };

    const request = buildDigestRequest(input, config.digest);
    let content: string;
    try {
      const completion = await ctx.llm.complete(request);
      content = completion.content;
    } catch {
      // No retry: this conversation segment simply has no digest.
      return;
    }
    if (this.#stopped) return;

    const parsed = parseDigest(content, input, {
      now,
      config: config.digest,
      intents: config.decision.intents,
    });
    if (parsed === undefined) return;
    this.#applyDigest(sessionId, parsed, input, now);
  }

  /** Fold a validated digest into the stores. */
  #applyDigest(sessionId: string, digest: ParsedDigest, input: DigestInput, now: number): void {
    const config = this.#config;
    if (config === undefined) return;

    // Open loops are **replaced** (the digest's view of the conversation is the
    // current one); candidates are **merged**, de-duplicated by
    // `(intent, reason)` and capped. Merging matters because an earlier
    // candidate may still be parked or not yet due, and re-digesting the same
    // conversation must not resurrect or double it. Both are pruned right after.
    this.#candidates.add(sessionId, digest.candidates);
    this.#openLoops.replace(sessionId, digest.openLoops);
    this.#candidates.prune(now);
    this.#openLoops.prune(now);

    // A reaction label refines the outcome it refers to. The target is fetched
    // again (not reused) so a delivery resolved while the model was running is
    // still the one that gets labelled.
    const tracker = this.#outcomesTracker;
    if (digest.reaction !== undefined && tracker !== undefined) {
      const target = tracker.annotationTarget(sessionId);
      if (target !== undefined) tracker.annotate(sessionId, target.refDeliveredAt, digest.reaction);
    }

    // The digest's tone read nudges the persisted emotion state. Weighted low on
    // purpose: emotion is a tone layer here, not a scheduling input (design doc
    // §6.2.5), so the evolved state stays the dominant term.
    if (digest.emotion !== undefined) {
      const store = this.#emotionStore;
      if (store !== undefined) {
        const current = store.get(sessionId, now);
        store.set(sessionId, {
          valence: current.valence * 0.7 + digest.emotion.valence * 0.3,
          arousal: current.arousal * 0.7 + digest.emotion.arousal * 0.3,
          socialNeed: current.socialNeed * 0.7 + digest.emotion.socialNeed * 0.3,
        });
      }
    }
    // `input` is only read for its evidence ids during validation; the stores
    // above already hold the accepted items.
    void input;
  }

  /**
   * Restore persisted state, pruning to current rules and evolving emotions
   * forward by the wall-clock gap since the snapshot was taken.
   *
   * A version-1 file is read as version 2: `emotion`, `sends` and `queue` carry
   * over untouched, and `reciprocity` starts at the cold-start state. `lastSeenAt`
   * is **not** written here — the next save stamps it — and nothing reads it yet
   * (dormant-session retention is deferred; see `DORMANT_SESSION_TTL_HOURS`).
   */
  #restore(): void {
    const storage = this.#storage;
    const store = this.#emotionStore;
    const queue = this.#queue;
    const config = this.#config;
    if (!storage || !store || !queue || !config) return;

    let result: JsonStoreReadResult | undefined;
    try {
      result = storage.read(PROACTIVE_CHAT_STATE_NAME);
    } catch (error) {
      console.warn('[plugin] failed to read proactive-chat state; starting fresh:', error);
      return;
    }
    if (!result) return;
    if (!isSnapshot(result.data)) {
      console.warn('[plugin] proactive-chat state has an unsupported version/shape; starting fresh');
      return;
    }

    const snapshot = result.data;
    const now = this.#nowFn();
    const elapsed = Math.max(0, now - snapshot.savedAt);

    for (const [sessionId, raw] of Object.entries<unknown>(snapshot.sessions)) {
      if (!isProactivePersistedSession(raw)) continue;

      const savedEmotion = raw.emotion;
      // Out-of-range/tampered values are rejected by `isEmotionState` and fall
      // back to the pristine default; `clampEmotionState` guards the (currently
      // unreachable) in-range-but-unclamped case as defense in depth.
      const emotion = isEmotionState(savedEmotion)
        ? clampEmotionState(savedEmotion)
        : DEFAULT_EMOTION_STATE;
      store.set(sessionId, evolveEmotion(emotion, elapsed, config.emotion));

      if (Array.isArray(raw.sends)) this.#sends.restore(sessionId, raw.sends, now);

      if (Array.isArray(raw.queue)) queue.restore(sessionId, raw.queue);

      // v2 fields. A v1 entry has neither, and both defaults are correct: no
      // outcomes have shaped this session yet, and it was last written at the
      // snapshot's own timestamp.
      if (raw.reciprocity !== undefined) this.#reciprocity.restore(sessionId, raw.reciprocity);

      // Phase-2 fields (additive to schema version 2; absent in a v1 or phase-1
      // file, and every one of them defaults to "nothing learned yet").
      this.#candidates.restore(sessionId, raw.candidates);
      this.#openLoops.restore(sessionId, raw.openLoops);
      // Counts only: the histogram stores when, never what.
      this.#rhythm.restore(sessionId, raw.rhythm);
      this.#intentPriors.restore(sessionId, raw.intentPriors);
      this.#intentSends.restore(sessionId, raw.intentSends, now);
      if (raw.lastOutreachText !== undefined && raw.lastOutreachText !== '') {
        this.#lastOutreach.set(sessionId, {
          text: raw.lastOutreachText.slice(0, LAST_OUTREACH_TEXT_MAX_CHARS),
          at: raw.lastOutreachAt ?? now,
        });
      }
    }
  }

  /** Snapshot all per-session plugin state. Never throws into the heartbeat. */
  #save(): void {
    const storage = this.#storage;
    const store = this.#emotionStore;
    const queue = this.#queue;
    const config = this.#config;
    const ctx = this.#ctx;
    if (!storage || !store || !queue || !config || !config.persistence.enabled) return;

    try {
      // One clock read drives both the per-session `get()`s and `savedAt`, so a
      // restore evolves from an exactly-consistent baseline.
      const now = this.#nowFn();
      // Prune to sessions that still exist: sessions removed at runtime, or not
      // re-created after a restart (fresh UUIDs), must not be re-persisted.
      const liveIds = ctx
        ? new Set(ctx.sessions.list().map((session) => session.id))
        : undefined;
      const sessions: Record<string, ProactivePersistedSession> = {};
      // Expired candidates and open loops are pruned before saving, so the
      // snapshot only ever carries proposals that can still fire (§6.5.2).
      this.#candidates.prune(now);
      this.#openLoops.prune(now);
      const ids = new Set<string>([
        ...store.sessions(),
        ...this.#sends.sessionIds(),
        ...queue.sessions(),
        ...this.#reciprocity.sessions(),
        ...this.#candidates.sessions(),
        ...this.#openLoops.sessions(),
        ...this.#intentPriors.sessions(),
        ...this.#intentSends.sessions(),
        ...this.#lastOutreach.keys(),
        ...this.#rhythm.sessions(),
      ]);
      for (const sessionId of ids) {
        if (liveIds && !liveIds.has(sessionId)) continue;
        // `get` (not `peek`) evolves the stored state to `now` so the snapshot
        // and its `savedAt` stamp stay consistent for restore.
        const emotion = store.get(sessionId, now);
        const sends = this.#sends.recent(sessionId, now);
        const held = [...queue.entries(sessionId)];
        const hasReciprocity = !this.#reciprocity.isPristine(sessionId);
        const candidates = this.#candidates.serialize(sessionId);
        const openLoops = this.#openLoops.serialize(sessionId);
        const intentPriors = this.#intentPriors.serialize(sessionId);
        const intentSends = this.#intentSends.serialize(sessionId, now);
        const lastOutreach = this.#lastOutreach.get(sessionId);
        const rhythm = this.#rhythm.serialize(sessionId, now, config.rhythm.halfLifeDays);
        // Drop entries that carry no signal: a pristine-default emotion with no
        // sends, no held stubs, a cold-start reciprocity and no phase-2 state is
        // indistinguishable from a fresh session.
        if (
          held.length === 0 &&
          sends.length === 0 &&
          !hasReciprocity &&
          candidates === undefined &&
          openLoops === undefined &&
          intentPriors === undefined &&
          intentSends === undefined &&
          lastOutreach === undefined
          && rhythm === undefined &&
          isDefaultEmotion(emotion)
        ) {
          continue;
        }
        const reciprocity = this.#reciprocity.peek(sessionId);
        sessions[sessionId] = {
          emotion,
          sends,
          queue: held,
          ...(reciprocity === undefined || !hasReciprocity ? {} : { reciprocity }),
          ...(candidates === undefined ? {} : { candidates }),
          ...(openLoops === undefined ? {} : { openLoops }),
          ...(intentPriors === undefined ? {} : { intentPriors }),
          ...(intentSends === undefined ? {} : { intentSends }),
          ...(rhythm === undefined ? {} : { rhythm }),
          ...(lastOutreach === undefined
            ? {}
            : { lastOutreachText: lastOutreach.text, lastOutreachAt: lastOutreach.at }),
          lastSeenAt: now,
        };
      }

      const snapshot: ProactiveChatSnapshot = {
        version: PROACTIVE_CHAT_SNAPSHOT_VERSION,
        savedAt: now,
        sessions,
      };
      storage.write(PROACTIVE_CHAT_STATE_NAME, snapshot);
    } catch (error) {
      console.warn('[plugin] failed to persist proactive-chat state:', error);
    }
  }
}

/** Factory used by the runtime bootstrap. */
export function createProactiveChatPlugin(options: ProactiveChatPluginOptions = {}): Plugin {
  return new ProactiveChatPlugin(options);
}

/** Re-exported for consumers that need the default dynamics/state constants. */
export { DEFAULT_EMOTION_DYNAMICS, DEFAULT_EMOTION_STATE };
