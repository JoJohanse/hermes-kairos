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
import { DelayedQueue } from './delayed-queue.js';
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
import { JevAuditLog, type JevAuditSink } from './jev-audit.js';
import type { JsonlFs } from './jsonl-log.js';
import {
  OutcomesLog,
  OutcomeTracker,
  pendingDeliveries,
  type DeliveredOutcomeEvent,
  type OutcomeResolvedPayload,
  type OutcomesSink,
} from './outcomes.js';
import { PolicyShadowLog, type PolicyShadowSink } from './policy-shadow.js';
import { ReciprocityStore } from './reciprocity.js';
import { SendLog } from './sends.js';
import {
  isProactivePersistedSession,
  PROACTIVE_CHAT_SNAPSHOT_VERSION,
  PROACTIVE_CHAT_SNAPSHOT_VERSION_V1,
  type EmotionState,
  type HeldStub,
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
    this.#unsubscribeMessage?.();
    this.#unsubscribeMessage = undefined;
    const onWarn = this.#onWarn ?? defaultConfigWarn;
    const config = resolveProactiveChatConfig(ctx.config['proactiveChat'], { onWarn });
    this.#config = config;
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
    this.#ctx?.scheduler.cancelTask(PROACTIVE_CHAT_TASK_NAME);
    if (this.#config?.persistence.enabled) this.#save();
    this.#queue?.clear();
    this.#emotionStore?.clear();
    this.#heartbeatModule = undefined;
    this.#outcomesTracker = undefined;
    this.#sends.clear();
    this.#reciprocity.clear();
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
    if (this.#outcomesOption) {
      sink = this.#outcomesOption;
      initialDelivered = [];
    } else {
      const log = new OutcomesLog({ dataDir: ctx.storage.dataDir, fs: this.#outcomesFsOption });
      sink = log;
      initialDelivered = pendingDeliveries(log.read());
    }
    return new OutcomeTracker({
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
      initialDelivered,
    });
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
      const ids = new Set<string>([
        ...store.sessions(),
        ...this.#sends.sessionIds(),
        ...queue.sessions(),
        ...this.#reciprocity.sessions(),
      ]);
      for (const sessionId of ids) {
        if (liveIds && !liveIds.has(sessionId)) continue;
        // `get` (not `peek`) evolves the stored state to `now` so the snapshot
        // and its `savedAt` stamp stay consistent for restore.
        const emotion = store.get(sessionId, now);
        const sends = this.#sends.recent(sessionId, now);
        const held = [...queue.entries(sessionId)];
        const hasReciprocity = !this.#reciprocity.isPristine(sessionId);
        // Drop entries that carry no signal: a pristine-default emotion with no
        // sends, no held stubs and a cold-start reciprocity is indistinguishable
        // from a fresh session.
        if (
          held.length === 0 &&
          sends.length === 0 &&
          !hasReciprocity &&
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
