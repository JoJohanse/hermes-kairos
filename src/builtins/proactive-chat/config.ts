/**
 * Configuration for the proactive-chat plugin.
 *
 * The plugin owns its config slice end-to-end: the defaults live here, the
 * kernel passes the raw user-provided slice from `hermes.config.json` through
 * untouched, and {@link resolveProactiveChatConfig} performs the single
 * resolution pass (at plugin init).
 */

import {
  asObject,
  booleanFrom,
  clockFrom,
  defaultConfigWarn,
  numberField,
  stringFrom,
  warnIf,
  type ConfigWarnHandler,
} from '../../config/fields.js';
import { DEFAULT_TIME_WINDOWS } from './decision.js';
import {
  DEFAULT_EMOTION_DYNAMICS,
  DEFAULT_INTERACTION_SOCIAL_NEED_RESET,
  DEFAULT_USER_MESSAGE_AROUSAL_BUMP,
} from './emotion.js';
import { DEFAULT_INTENTS, OUTREACH_INTENTS } from './intent.js';
import { DEFAULT_PERSONA_SYSTEM_PROMPT } from './prompts.js';
import type {
  ProactiveChatResolvedConfig,
  ProactiveRhythmConfig,
  ProactiveDeliveryMode,
  ProactiveDigestConfig,
  ProactiveGateMode,
  ProactiveIntentConfig,
  ProactiveIntentRuleConfig,
  ProactivePolicy,
  ProactiveReciprocityConfig,
  ProactiveTimeWindow,
  ProactiveUtilityConfig,
} from './types.js';

export type { ConfigWarnHandler } from '../../config/fields.js';

/** Default periodic snapshot interval, in heartbeats. */
export const DEFAULT_PERSISTENCE_SAVE_INTERVAL_TICKS = 20;

/**
 * Configuration for the built-in proactive-chat plugin.
 *
 * Extends the fully resolved shape with the original placeholder fields, which
 * remain honored for backward compatibility (see {@link resolveProactiveChatConfig}).
 */
export interface ProactiveChatConfig extends ProactiveChatResolvedConfig {
  /** @deprecated Superseded by `heartbeat.intervalMs`. */
  checkIntervalMs?: number;
  /** @deprecated Superseded by `decision.noSendAfterActivityMinutes`. */
  idleThresholdMs?: number;
  /** @deprecated Superseded by `decision.maxPerHour`. */
  maxInitiationsPerHour?: number;
  /** @deprecated No v1 support for opening sessions unprompted. */
  allowNewSessions?: boolean;
}

/** Options for {@link resolveProactiveChatConfig}. */
export interface ResolveProactiveChatConfigOptions {
  /** Warning sink for silently-rejected fields. Defaults to `console.warn`. */
  onWarn?: ConfigWarnHandler;
}

/** Default `utility` policy slice. */
export const DEFAULT_UTILITY: ProactiveUtilityConfig = {
  lookaheadMinutes: 180,
  margin: 0.05,
  jitterMinutes: 20,
};

/** Default adaptive silence threshold (design doc §6.4.2). */
export const DEFAULT_RECIPROCITY: ProactiveReciprocityConfig = {
  baseSilenceHours: 24,
  minSilenceHours: 4,
  maxSilenceHours: 168,
  maxUnanswered: 2,
  ewmaAlpha: 0.3,
  negativeCooldownDays: 7,
};

/** Default rhythm/heat slice (design doc §6.2.4, §6.4.4). */
export const DEFAULT_RHYTHM: ProactiveRhythmConfig = {
  enabled: true,
  halfLifeDays: 30,
};

/** Default conversation-digest slice (design doc §6.2.3). */
export const DEFAULT_DIGEST: ProactiveDigestConfig = {
  enabled: true,
  debounceMinutes: 4,
  historyMessages: 12,
  maxSummaryChars: 200,
};

/** Deep copy of the intent rule table, so the defaults can never be mutated. */
function cloneIntents(source: ProactiveIntentConfig): ProactiveIntentConfig {
  const out = {} as ProactiveIntentConfig;
  for (const intent of OUTREACH_INTENTS) out[intent] = { ...source[intent] };
  return out;
}

/** Default proactive-chat configuration (also the base for {@link resolveProactiveChatConfig}). */
export const DEFAULT_PROACTIVE_CHAT: ProactiveChatConfig = {
  enabled: true,
  heartbeat: { intervalMs: 60_000 },
  decision: {
    sendThreshold: 0.6,
    holdThreshold: 0.3,
    maxPerHour: 2,
    maxPerDay: 8,
    cooldownMinutes: 30,
    noSendAfterActivityMinutes: 5,
    quietHours: { start: '23:30', end: '07:00' },
    timeWindows: [...DEFAULT_TIME_WINDOWS],
    gate: { mode: 'score', jevThreshold: 0.6, minIntervalMinutes: 15 },
    policy: 'score',
    reciprocity: { ...DEFAULT_RECIPROCITY },
    utility: { ...DEFAULT_UTILITY },
    intents: cloneIntents(DEFAULT_INTENTS),
  },
  emotion: {
    ...DEFAULT_EMOTION_DYNAMICS,
    useLlmAssessment: false,
    userMessageArousalBump: DEFAULT_USER_MESSAGE_AROUSAL_BUMP,
    interactionSocialNeedReset: DEFAULT_INTERACTION_SOCIAL_NEED_RESET,
  },
  context: { historyTailMessages: 20 },
  delayedQueue: { maxSize: 10, maxAgeHours: 4 },
  persona: { systemPrompt: DEFAULT_PERSONA_SYSTEM_PROMPT },
  persistence: { enabled: true, saveIntervalTicks: DEFAULT_PERSISTENCE_SAVE_INTERVAL_TICKS },
  delivery: { mode: 'self' },
  outcomes: { engagementWindowHours: 24 },
  timezone: { user: '' },
  digest: { ...DEFAULT_DIGEST },
  rhythm: { ...DEFAULT_RHYTHM },
  // Deprecated placeholders retained so direct construction stays back-compatible.
  // The kernel only ever hands resolveProactiveChatConfig the raw user slice, so
  // these can never masquerade as user-provided values at resolve time.
  checkIntervalMs: 60_000,
  idleThresholdMs: 5 * 60_000,
  maxInitiationsPerHour: 3,
  allowNewSessions: false,
};

const MINUTE_MS = 60_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

/**
 * One field-resolution pattern for a replacement field with a deprecated
 * root-level alias: the replacement wins when valid, the alias is honored only
 * when the replacement is absent, and every rejection warns. A fourth
 * deprecated field is one more declaration of this pattern, not another copy.
 */
function fieldWithDeprecatedFallback(
  options: {
    /** Section object holding the replacement field. */
    section: Record<string, unknown>;
    /** Replacement field key inside `section`. */
    key: string;
    /** Dotted label used in warnings for the replacement. */
    label: string;
    /** Whether the replacement value is usable. */
    isValid: (value: unknown) => value is number;
    /** Warning reason when the replacement is present but unusable. */
    invalidReason: string;
    /** Raw root object holding the deprecated alias. */
    root: Record<string, unknown>;
    /** Deprecated alias key. */
    legacyKey: string;
    /** Whether the alias value is usable. */
    legacyIsValid: (value: unknown) => value is number;
    /** Convert a usable alias value into the replacement's unit. */
    convertLegacy: (value: number) => number;
    /** Warning reason when the alias is present but unusable. */
    legacyInvalidReason: string;
    /** Fallback when neither field is usable. */
    fallback: number;
  },
  warn: ConfigWarnHandler,
): number {
  const primary = options.section[options.key];
  const legacy = options.root[options.legacyKey];
  if (primary !== undefined) {
    if (options.isValid(primary)) {
      if (legacy !== undefined) {
        warn({
          field: options.legacyKey,
          value: legacy,
          reason: `deprecated; ignored because ${options.label} is set`,
        });
      }
      return primary;
    }
    warn({ field: options.label, value: primary, reason: options.invalidReason });
  }
  if (legacy !== undefined) {
    if (options.legacyIsValid(legacy)) return options.convertLegacy(legacy);
    warn({ field: options.legacyKey, value: legacy, reason: options.legacyInvalidReason });
  }
  return options.fallback;
}

function timeWindowsFrom(value: unknown, fallback: ProactiveTimeWindow[]): ProactiveTimeWindow[] {
  if (!Array.isArray(value) || value.length === 0) return [...fallback];
  const windows: ProactiveTimeWindow[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    const { startMinute, endMinute, fitness } = entry;
    if (
      typeof startMinute !== 'number' ||
      typeof endMinute !== 'number' ||
      typeof fitness !== 'number' ||
      !Number.isFinite(startMinute) ||
      !Number.isFinite(endMinute) ||
      !Number.isFinite(fitness)
    ) {
      continue;
    }
    windows.push({ startMinute, endMinute, fitness });
  }
  return windows.length > 0 ? windows : [...fallback];
}

/** Parse a proactive delivery mode (`self` | `delegate`). */
function proactiveDeliveryModeFrom(
  source: Record<string, unknown>,
  key: string,
  fallback: ProactiveDeliveryMode,
  warn: ConfigWarnHandler,
  field: string,
): ProactiveDeliveryMode {
  const value = source[key];
  if (value === undefined) return fallback;
  if (value === 'self' || value === 'delegate') return value;
  warn({ field, value, reason: "expected 'self' or 'delegate'; using default" });
  return fallback;
}

/** Parse a gate mode (`score` | `jev` | `llm`). */
function proactiveGateModeFrom(
  source: Record<string, unknown>,
  key: string,
  fallback: ProactiveGateMode,
  warn: ConfigWarnHandler,
  field: string,
): ProactiveGateMode {
  const value = source[key];
  if (value === undefined) return fallback;
  if (value === 'score' || value === 'jev' || value === 'llm') return value;
  warn({ field, value, reason: "expected 'score', 'jev' or 'llm'; using default" });
  return fallback;
}

/** Parse a sending policy (`score` | `utility-shadow` | `utility`). */
function proactivePolicyFrom(
  source: Record<string, unknown>,
  key: string,
  fallback: ProactivePolicy,
  warn: ConfigWarnHandler,
  field: string,
): ProactivePolicy {
  const value = source[key];
  if (value === undefined) return fallback;
  if (value === 'score' || value === 'utility-shadow' || value === 'utility') return value;
  warn({
    field,
    value,
    reason: "expected 'score', 'utility-shadow' or 'utility'; using default",
  });
  return fallback;
}

/** Whether `value` names a time zone this runtime can resolve (`Asia/Shanghai`). */
export function isKnownTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read `timezone.user`: a known IANA zone, or `''` for the server's own clock.
 * An unknown name would make every clock read throw, so it is never honored.
 */
function userTimeZoneFrom(
  source: Record<string, unknown>,
  fallback: string,
  warn: ConfigWarnHandler,
): string {
  const value = source['user'];
  if (value === undefined) return fallback;
  if (value === '' || isKnownTimeZone(value)) return value;
  warn({
    field: 'timezone.user',
    value,
    reason: 'expected a known IANA time zone such as Asia/Shanghai, or "" for server-local time; using default',
  });
  return fallback;
}

/**
 * Resolve one intent's rule: the user's fields override the default per field,
 * and every unusable value warns and falls back (never throws).
 */
function intentRuleFrom(
  intent: keyof ProactiveIntentConfig,
  raw: Record<string, unknown>,
  defaults: ProactiveIntentConfig,
  warn: ConfigWarnHandler,
): ProactiveIntentRuleConfig {
  const fallback = defaults[intent];
  const label = `decision.intents.${intent}`;
  const numberIn = (key: string, min: number): number => {
    const value = numberField(raw, key, fallback[key as keyof ProactiveIntentRuleConfig] as number, warn, `${label}.${key}`);
    return value >= min ? value : fallback[key as keyof ProactiveIntentRuleConfig] as number;
  };
  /** A probability field: usable only inside `[0, 1]`, and every rejection warns. */
  const probabilityIn = (key: 'prior' | 'threshold'): number => {
    const value = numberIn(key, 0);
    const inRange = value <= 1;
    warnIf(warn, `${label}.${key}`, value, !inRange, 'must be within [0, 1]; using default');
    return inRange ? value : fallback[key];
  };
  const prior = probabilityIn('prior');
  const threshold = probabilityIn('threshold');
  const muteableRaw = raw['muteable'];
  const muteable =
    muteableRaw === undefined
      ? fallback.muteable
      : typeof muteableRaw === 'boolean'
        ? muteableRaw
        : fallback.muteable;
  if (muteableRaw !== undefined && typeof muteableRaw !== 'boolean') {
    warn({ field: `${label}.muteable`, value: muteableRaw, reason: 'expected a boolean; using default' });
  }
  return {
    threshold,
    dailyCap: numberIn('dailyCap', 0),
    weeklyCap: numberIn('weeklyCap', 0),
    expireHours: numberIn('expireHours', 0),
    notBeforeMinutes: numberIn('notBeforeMinutes', 0),
    muteable,
    prior,
  };
}

/** Resolve the whole intent table, warning once per bad field. */
function intentsFrom(
  raw: unknown,
  defaults: ProactiveIntentConfig,
  warn: ConfigWarnHandler,
): ProactiveIntentConfig {
  if (raw !== undefined && !isPlainObject(raw)) {
    warn({
      field: 'decision.intents',
      value: raw,
      reason: 'expected an object keyed by intent; using defaults',
    });
  }
  const source = asObject(raw);
  for (const key of Object.keys(source)) {
    if (!(OUTREACH_INTENTS as readonly string[]).includes(key)) {
      warn({
        field: `decision.intents.${key}`,
        value: source[key],
        reason: 'unknown intent; ignored',
      });
    }
  }
  const out = {} as ProactiveIntentConfig;
  for (const intent of OUTREACH_INTENTS) {
    const entry = source[intent];
    if (entry !== undefined && !isPlainObject(entry)) {
      warn({
        field: `decision.intents.${intent}`,
        value: entry,
        reason: 'expected an object; using defaults',
      });
    }
    out[intent] = intentRuleFrom(intent, asObject(entry), defaults, warn);
  }
  return out;
}

/** Resolve the rhythm/heat slice. */
function rhythmFrom(
  raw: unknown,
  defaults: ProactiveRhythmConfig,
  warn: ConfigWarnHandler,
): ProactiveRhythmConfig {
  if (raw !== undefined && !isPlainObject(raw)) {
    warn({ field: 'rhythm', value: raw, reason: 'expected an object; using defaults' });
  }
  const source = asObject(raw);
  const enabled = booleanFrom(source, 'enabled', defaults.enabled);
  if (source['enabled'] !== undefined && typeof source['enabled'] !== 'boolean') {
    warn({ field: 'rhythm.enabled', value: source['enabled'], reason: 'expected a boolean; using default' });
  }
  const halfLifeDays = numberField(source, 'halfLifeDays', defaults.halfLifeDays, warn, 'rhythm.halfLifeDays');
  warnIf(warn, 'rhythm.halfLifeDays', halfLifeDays, halfLifeDays <= 0, 'must be greater than zero; using default');
  return {
    enabled,
    halfLifeDays: halfLifeDays > 0 ? halfLifeDays : defaults.halfLifeDays,
  };
}

/** Resolve the digest slice. */
function digestFrom(
  raw: unknown,
  defaults: ProactiveDigestConfig,
  warn: ConfigWarnHandler,
): ProactiveDigestConfig {
  if (raw !== undefined && !isPlainObject(raw)) {
    warn({ field: 'digest', value: raw, reason: 'expected an object; using defaults' });
  }
  const source = asObject(raw);
  const enabled = booleanFrom(source, 'enabled', defaults.enabled);
  if (source['enabled'] !== undefined && typeof source['enabled'] !== 'boolean') {
    warn({ field: 'digest.enabled', value: source['enabled'], reason: 'expected a boolean; using default' });
  }
  const debounceMinutes = numberField(
    source,
    'debounceMinutes',
    defaults.debounceMinutes,
    warn,
    'digest.debounceMinutes',
  );
  const historyMessages = numberField(
    source,
    'historyMessages',
    defaults.historyMessages,
    warn,
    'digest.historyMessages',
  );
  const maxSummaryChars = numberField(
    source,
    'maxSummaryChars',
    defaults.maxSummaryChars,
    warn,
    'digest.maxSummaryChars',
  );
  warnIf(warn, 'digest.debounceMinutes', debounceMinutes, debounceMinutes < 0, 'must not be negative; using default');
  warnIf(warn, 'digest.historyMessages', historyMessages, historyMessages < 2, 'must be at least 2; using default');
  warnIf(warn, 'digest.maxSummaryChars', maxSummaryChars, maxSummaryChars < 20, 'must be at least 20; using default');
  return {
    enabled,
    debounceMinutes: debounceMinutes >= 0 ? debounceMinutes : defaults.debounceMinutes,
    historyMessages: historyMessages >= 2 ? Math.floor(historyMessages) : defaults.historyMessages,
    maxSummaryChars: maxSummaryChars >= 20 ? Math.floor(maxSummaryChars) : defaults.maxSummaryChars,
  };
}

/**
 * Resolve the raw user-provided `proactiveChat` slice into the full plugin
 * configuration.
 *
 * This is the plugin's single resolution pass (called once at init): the kernel
 * hands over exactly what the config file said, and missing or malformed fields
 * fall back to {@link DEFAULT_PROACTIVE_CHAT}. The deprecated placeholder fields
 * (`checkIntervalMs`, `idleThresholdMs`, `maxInitiationsPerHour`) are consulted
 * only when their replacements are absent.
 */
export function resolveProactiveChatConfig(
  raw: unknown,
  options: ResolveProactiveChatConfigOptions = {},
): ProactiveChatConfig {
  const warn = options.onWarn ?? defaultConfigWarn;
  const defaults = DEFAULT_PROACTIVE_CHAT;

  if (raw !== undefined && !isPlainObject(raw)) {
    warn({
      field: 'proactiveChat',
      value: raw,
      reason: 'expected an object; using defaults',
    });
  }
  const root = asObject(raw);
  if (root['allowNewSessions'] !== undefined) {
    warn({
      field: 'allowNewSessions',
      value: root['allowNewSessions'],
      reason: 'deprecated and unsupported; ignored',
    });
  }
  const enabled = booleanFrom(root, 'enabled', defaults.enabled);
  if (root['enabled'] !== undefined && typeof root['enabled'] !== 'boolean') {
    warn({ field: 'enabled', value: root['enabled'], reason: 'expected a boolean; using default' });
  }
  const heartbeat = asObject(root['heartbeat']);
  const decision = asObject(root['decision']);
  const emotion = asObject(root['emotion']);
  const context = asObject(root['context']);
  const delayedQueue = asObject(root['delayedQueue']);
  const persona = asObject(root['persona']);
  const persistence = asObject(root['persistence']);
  const delivery = asObject(root['delivery']);
  const quietHours = asObject(decision['quietHours']);
  const gate = asObject(decision['gate']);
  const outcomes = asObject(root['outcomes']);

  const intervalMs = fieldWithDeprecatedFallback(
    {
      section: heartbeat,
      key: 'intervalMs',
      label: 'heartbeat.intervalMs',
      isValid: isPositiveFinite,
      invalidReason: 'must be a positive finite number',
      root,
      legacyKey: 'checkIntervalMs',
      legacyIsValid: isPositiveFinite,
      convertLegacy: (value) => value,
      legacyInvalidReason: 'must be a positive finite number; using default',
      fallback: defaults.heartbeat.intervalMs,
    },
    warn,
  );
  const noSendAfterActivityMinutes = fieldWithDeprecatedFallback(
    {
      section: decision,
      key: 'noSendAfterActivityMinutes',
      label: 'decision.noSendAfterActivityMinutes',
      isValid: isFiniteNumber,
      invalidReason: 'expected a finite number; using fallback',
      root,
      legacyKey: 'idleThresholdMs',
      legacyIsValid: isFiniteNumber,
      convertLegacy: (value) => value / MINUTE_MS,
      legacyInvalidReason: 'expected a finite number of milliseconds; using default',
      fallback: defaults.decision.noSendAfterActivityMinutes,
    },
    warn,
  );
  const maxPerHour = fieldWithDeprecatedFallback(
    {
      section: decision,
      key: 'maxPerHour',
      label: 'decision.maxPerHour',
      isValid: isFiniteNumber,
      invalidReason: 'expected a finite number; using fallback',
      root,
      legacyKey: 'maxInitiationsPerHour',
      legacyIsValid: isFiniteNumber,
      convertLegacy: (value) => value,
      legacyInvalidReason: 'expected a finite number; using default',
      fallback: defaults.decision.maxPerHour,
    },
    warn,
  );

  const sendThreshold = numberField(
    decision,
    'sendThreshold',
    defaults.decision.sendThreshold,
    warn,
    'decision.sendThreshold',
  );
  const holdThreshold = numberField(
    decision,
    'holdThreshold',
    defaults.decision.holdThreshold,
    warn,
    'decision.holdThreshold',
  );
  const maxPerDay = numberField(
    decision,
    'maxPerDay',
    defaults.decision.maxPerDay,
    warn,
    'decision.maxPerDay',
  );
  const cooldownMinutes = numberField(
    decision,
    'cooldownMinutes',
    defaults.decision.cooldownMinutes,
    warn,
    'decision.cooldownMinutes',
  );
  // `jevThreshold` is a probability: values outside [0, 1] are unusable, so they
  // warn and fall back to the default (matching the "invalid field" contract).
  const gateMode = proactiveGateModeFrom(
    gate,
    'mode',
    defaults.decision.gate.mode,
    warn,
    'decision.gate.mode',
  );
  const jevThresholdValue = numberField(
    gate,
    'jevThreshold',
    defaults.decision.gate.jevThreshold,
    warn,
    'decision.gate.jevThreshold',
  );
  const jevThresholdInRange = jevThresholdValue >= 0 && jevThresholdValue <= 1;
  warnIf(
    warn,
    'decision.gate.jevThreshold',
    jevThresholdValue,
    !jevThresholdInRange,
    'must be within [0, 1]; using default',
  );
  const jevThreshold = jevThresholdInRange
    ? jevThresholdValue
    : defaults.decision.gate.jevThreshold;
  const gateMinIntervalMinutesValue = numberField(
    gate,
    'minIntervalMinutes',
    defaults.decision.gate.minIntervalMinutes,
    warn,
    'decision.gate.minIntervalMinutes',
  );
  warnIf(
    warn,
    'decision.gate.minIntervalMinutes',
    gateMinIntervalMinutesValue,
    gateMinIntervalMinutesValue < 0,
    'must not be negative; using default',
  );
  const gateMinIntervalMinutes =
    gateMinIntervalMinutesValue >= 0
      ? gateMinIntervalMinutesValue
      : defaults.decision.gate.minIntervalMinutes;

  const timezone = asObject(root['timezone']);
  const userTimeZone = userTimeZoneFrom(timezone, defaults.timezone.user, warn);

  // --- sending policy -------------------------------------------------------
  const policy = proactivePolicyFrom(
    decision,
    'policy',
    defaults.decision.policy,
    warn,
    'decision.policy',
  );

  // --- adaptive silence threshold ------------------------------------------
  const reciprocityRaw = asObject(decision['reciprocity']);
  // All four hour fields are durations; the ordering rule (min ≤ base ≤ max) is a
  // semantic warning, not a rejection: the clamps still apply at use time.
  const baseSilenceHours = numberField(
    reciprocityRaw,
    'baseSilenceHours',
    defaults.decision.reciprocity.baseSilenceHours,
    warn,
    'decision.reciprocity.baseSilenceHours',
  );
  const minSilenceHours = numberField(
    reciprocityRaw,
    'minSilenceHours',
    defaults.decision.reciprocity.minSilenceHours,
    warn,
    'decision.reciprocity.minSilenceHours',
  );
  const maxSilenceHours = numberField(
    reciprocityRaw,
    'maxSilenceHours',
    defaults.decision.reciprocity.maxSilenceHours,
    warn,
    'decision.reciprocity.maxSilenceHours',
  );
  warnIf(
    warn,
    'decision.reciprocity',
    {
      minSilenceHours,
      baseSilenceHours,
      maxSilenceHours,
    },
    !(minSilenceHours <= baseSilenceHours && baseSilenceHours <= maxSilenceHours),
    'expected minSilenceHours <= baseSilenceHours <= maxSilenceHours; the clamps still apply',
  );
  const ewmaAlphaValue = numberField(
    reciprocityRaw,
    'ewmaAlpha',
    defaults.decision.reciprocity.ewmaAlpha,
    warn,
    'decision.reciprocity.ewmaAlpha',
  );
  const ewmaAlphaInRange = ewmaAlphaValue > 0 && ewmaAlphaValue <= 1;
  warnIf(
    warn,
    'decision.reciprocity.ewmaAlpha',
    ewmaAlphaValue,
    !ewmaAlphaInRange,
    'must be within (0, 1]; using default',
  );
  const negativeCooldownDaysValue = numberField(
    reciprocityRaw,
    'negativeCooldownDays',
    defaults.decision.reciprocity.negativeCooldownDays,
    warn,
    'decision.reciprocity.negativeCooldownDays',
  );
  warnIf(
    warn,
    'decision.reciprocity.negativeCooldownDays',
    negativeCooldownDaysValue,
    negativeCooldownDaysValue < 0,
    'must not be negative; using default',
  );
  const reciprocity: ProactiveReciprocityConfig = {
    baseSilenceHours,
    minSilenceHours,
    maxSilenceHours,
    maxUnanswered: numberField(
      reciprocityRaw,
      'maxUnanswered',
      defaults.decision.reciprocity.maxUnanswered,
      warn,
      'decision.reciprocity.maxUnanswered',
    ),
    ewmaAlpha: ewmaAlphaInRange ? ewmaAlphaValue : defaults.decision.reciprocity.ewmaAlpha,
    negativeCooldownDays:
      negativeCooldownDaysValue >= 0
        ? negativeCooldownDaysValue
        : defaults.decision.reciprocity.negativeCooldownDays,
  };

  // --- utility policy -------------------------------------------------------
  const utilityRaw = asObject(decision['utility']);
  const marginValue = numberField(
    utilityRaw,
    'margin',
    defaults.decision.utility.margin,
    warn,
    'decision.utility.margin',
  );
  const marginInRange = marginValue >= 0 && marginValue <= 1;
  warnIf(
    warn,
    'decision.utility.margin',
    marginValue,
    !marginInRange,
    'must be within [0, 1]; using default',
  );
  const utility: ProactiveUtilityConfig = {
    lookaheadMinutes: numberField(
      utilityRaw,
      'lookaheadMinutes',
      defaults.decision.utility.lookaheadMinutes,
      warn,
      'decision.utility.lookaheadMinutes',
    ),
    margin: marginInRange ? marginValue : defaults.decision.utility.margin,
    jitterMinutes: numberField(
      utilityRaw,
      'jitterMinutes',
      defaults.decision.utility.jitterMinutes,
      warn,
      'decision.utility.jitterMinutes',
    ),
  };

  const engagementWindowHoursValue = numberField(
    outcomes,
    'engagementWindowHours',
    defaults.outcomes.engagementWindowHours,
    warn,
    'outcomes.engagementWindowHours',
  );
  const engagementWindowHoursInRange = engagementWindowHoursValue > 0;
  warnIf(
    warn,
    'outcomes.engagementWindowHours',
    engagementWindowHoursValue,
    !engagementWindowHoursInRange,
    'must be greater than zero; using default',
  );
  const engagementWindowHours = engagementWindowHoursInRange
    ? engagementWindowHoursValue
    : defaults.outcomes.engagementWindowHours;

  // --- intent layer and digest ---------------------------------------------
  // `resume`'s threshold is `decision.sendThreshold`: a silence greeting has no
  // competing candidate, so the configured send threshold is its utility bar.
  const intents = intentsFrom(decision['intents'], defaults.decision.intents, warn);
  intents.resume.threshold = sendThreshold;
  const digest = digestFrom(root['digest'], defaults.digest, warn);
  const rhythm = rhythmFrom(root['rhythm'], defaults.rhythm, warn);

  // Semantic checks: values may still be honored, but warn loudly.
  warnIf(
    warn,
    'decision.sendThreshold',
    sendThreshold,
    sendThreshold < holdThreshold,
    `sendThreshold is below holdThreshold (${holdThreshold}); every HOLD becomes a GENERATE`,
  );
  warnIf(
    warn,
    'decision.maxPerHour',
    maxPerHour,
    maxPerHour <= 0,
    'must be greater than zero; the frequency limit will clamp to its floor',
  );
  warnIf(
    warn,
    'decision.maxPerDay',
    maxPerDay,
    maxPerDay <= 0,
    'must be greater than zero',
  );
  warnIf(
    warn,
    'decision.cooldownMinutes',
    cooldownMinutes,
    cooldownMinutes <= 0,
    'must be greater than zero',
  );
  warnIf(
    warn,
    'persistence.saveIntervalTicks',
    persistence['saveIntervalTicks'],
    isFiniteNumber(persistence['saveIntervalTicks']) &&
      persistence['saveIntervalTicks'] <= 0,
    'must be greater than zero; periodic saves will not run',
  );

  const useLlmAssessment = booleanFrom(
    emotion,
    'useLlmAssessment',
    defaults.emotion.useLlmAssessment,
  );
  if (emotion['useLlmAssessment'] !== undefined && typeof emotion['useLlmAssessment'] !== 'boolean') {
    warn({
      field: 'emotion.useLlmAssessment',
      value: emotion['useLlmAssessment'],
      reason: 'expected a boolean; using default',
    });
  }

  const persistenceEnabled = booleanFrom(persistence, 'enabled', defaults.persistence.enabled);
  if (persistence['enabled'] !== undefined && typeof persistence['enabled'] !== 'boolean') {
    warn({
      field: 'persistence.enabled',
      value: persistence['enabled'],
      reason: 'expected a boolean; using default',
    });
  }
  const personaSystemPrompt = stringFrom(persona, 'systemPrompt', defaults.persona.systemPrompt);
  if (persona['systemPrompt'] !== undefined && typeof persona['systemPrompt'] !== 'string') {
    warn({
      field: 'persona.systemPrompt',
      value: persona['systemPrompt'],
      reason: 'expected a string; using default',
    });
  }

  return {
    enabled,
    heartbeat: { intervalMs },
    decision: {
      sendThreshold,
      holdThreshold,
      maxPerHour,
      maxPerDay,
      cooldownMinutes,
      noSendAfterActivityMinutes,
      quietHours: {
        start: clockFrom(
          quietHours,
          'start',
          defaults.decision.quietHours.start,
          warn,
          'decision.quietHours.start',
        ),
        end: clockFrom(
          quietHours,
          'end',
          defaults.decision.quietHours.end,
          warn,
          'decision.quietHours.end',
        ),
      },
      timeWindows: timeWindowsFrom(decision['timeWindows'], defaults.decision.timeWindows),
      gate: {
        mode: gateMode,
        jevThreshold,
        minIntervalMinutes: gateMinIntervalMinutes,
      },
      policy,
      reciprocity,
      utility,
      intents,
    },
    emotion: {
      decayRatePerHour: numberField(
        emotion,
        'decayRatePerHour',
        defaults.emotion.decayRatePerHour,
        warn,
        'emotion.decayRatePerHour',
      ),
      socialNeedGrowthPerHour: numberField(
        emotion,
        'socialNeedGrowthPerHour',
        defaults.emotion.socialNeedGrowthPerHour,
        warn,
        'emotion.socialNeedGrowthPerHour',
      ),
      arousalFloor: numberField(
        emotion,
        'arousalFloor',
        defaults.emotion.arousalFloor,
        warn,
        'emotion.arousalFloor',
      ),
      useLlmAssessment,
      userMessageArousalBump: numberField(
        emotion,
        'userMessageArousalBump',
        defaults.emotion.userMessageArousalBump,
        warn,
        'emotion.userMessageArousalBump',
      ),
      interactionSocialNeedReset: numberField(
        emotion,
        'interactionSocialNeedReset',
        defaults.emotion.interactionSocialNeedReset,
        warn,
        'emotion.interactionSocialNeedReset',
      ),
    },
    context: {
      historyTailMessages: numberField(
        context,
        'historyTailMessages',
        defaults.context.historyTailMessages,
        warn,
        'context.historyTailMessages',
      ),
    },
    delayedQueue: {
      maxSize: numberField(
        delayedQueue,
        'maxSize',
        defaults.delayedQueue.maxSize,
        warn,
        'delayedQueue.maxSize',
      ),
      maxAgeHours: numberField(
        delayedQueue,
        'maxAgeHours',
        defaults.delayedQueue.maxAgeHours,
        warn,
        'delayedQueue.maxAgeHours',
      ),
    },
    persona: {
      systemPrompt: personaSystemPrompt,
    },
    persistence: {
      enabled: persistenceEnabled,
      saveIntervalTicks: numberField(
        persistence,
        'saveIntervalTicks',
        defaults.persistence.saveIntervalTicks,
        warn,
        'persistence.saveIntervalTicks',
      ),
    },
    delivery: {
      mode: proactiveDeliveryModeFrom(delivery, 'mode', defaults.delivery.mode, warn, 'delivery.mode'),
    },
    outcomes: { engagementWindowHours },
    timezone: { user: userTimeZone },
    digest,
    rhythm,
  };
}
