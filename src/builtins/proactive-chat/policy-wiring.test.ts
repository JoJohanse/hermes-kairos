/**
 * Plugin-level wiring for phase 1: the policy switch, snapshot v2 migration, the
 * shadow stream, and reciprocity persistence.
 *
 * Kept apart from `plugin.test.ts` on purpose — that file is the untouched
 * wiring oracle for the `score` policy, and these tests boot the runtime with
 * `decision.policy` turned on instead.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfig } from '../../core/runtime.js';
import { HermesRuntime } from '../../core/runtime.js';
import { MockProvider } from '../../llm/mock.js';
import { ProactiveChatPlugin, PROACTIVE_CHAT_STATE_NAME } from './index.js';
import { POLICY_SHADOW_FILE_NAME, type PolicyShadowEvent } from './policy-shadow.js';
import type { OutcomesSink } from './outcomes.js';
import {
  PROACTIVE_CHAT_SNAPSHOT_VERSION,
  type ProactiveChatSnapshot,
  type ProactiveSkippedEvent,
} from './types.js';

const tempDirs: string[] = [];
const noopOutcomes: OutcomesSink = { append: () => {} };

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-policy-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** A slice with the utility policy on and the jitter off. */
function utilitySlice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    heartbeat: { intervalMs: 60_000 },
    decision: {
      policy: 'utility',
      sendThreshold: 0.5,
      holdThreshold: 0.3,
      maxPerHour: 2,
      maxPerDay: 8,
      cooldownMinutes: 30,
      noSendAfterActivityMinutes: 5,
      quietHours: { start: '23:30', end: '07:00' },
      timeWindows: [
        { startMinute: 7 * 60, endMinute: 9 * 60, fitness: 1 },
        { startMinute: 9 * 60, endMinute: 22 * 60, fitness: 0.8 },
        { startMinute: 22 * 60, endMinute: 23 * 60 + 30, fitness: 0.5 },
      ],
      utility: { lookaheadMinutes: 180, margin: 0.05, jitterMinutes: 0 },
      ...overrides,
    },
    emotion: {
      decayRatePerHour: 0.1,
      socialNeedGrowthPerHour: 0.2,
      arousalFloor: 0.2,
      useLlmAssessment: false,
    },
    persona: { systemPrompt: 'test persona' },
  };
}

function runtimeConfig(slice: Record<string, unknown>, dataDir: string): RuntimeConfig {
  return {
    llm: { baseURL: 'http://localhost:0/v1', apiKey: '', model: 'mock' },
    storage: { dataDir },
    plugins: { proactiveChat: slice },
  };
}

interface Booted {
  runtime: HermesRuntime;
  plugin: ProactiveChatPlugin;
  skipped: ProactiveSkippedEvent[];
  outbound: Array<{ sessionId: string; content: string }>;
}

async function boot(
  slice: Record<string, unknown>,
  dataDir: string,
  options: { now?: () => number; shadow?: PolicyShadowEvent[] } = {},
): Promise<Booted> {
  const runtime = new HermesRuntime({ config: runtimeConfig(slice, dataDir), llm: new MockProvider() });
  const plugin = new ProactiveChatPlugin({
    outcomes: noopOutcomes,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.shadow === undefined
      ? {}
      : {
          shadow: {
            append: (event: PolicyShadowEvent) => options.shadow!.push(event),
          },
        }),
  });
  runtime.register(plugin);
  const skipped: ProactiveSkippedEvent[] = [];
  const outbound: Array<{ sessionId: string; content: string }> = [];
  runtime.eventBus.on('proactive:skipped', (payload) => skipped.push(payload as ProactiveSkippedEvent));
  runtime.eventBus.on('message:outbound', (payload) => outbound.push(payload));
  await runtime.start();
  return { runtime, plugin, skipped, outbound };
}

/** Read the snapshot the plugin wrote, if any. */
function readSnapshot(dataDir: string): ProactiveChatSnapshot | undefined {
  const path = join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`);
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ProactiveChatSnapshot;
  } catch {
    return undefined;
  }
}

describe('decision.policy wiring', () => {
  it('utility sends through the ordinary speak path once the absence qualifies', async () => {
    const dataDir = makeDataDir();
    let nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    try {
      const session = booted.runtime.sessions.create();
      // The user spoke 30h ago: past the 24h cold-start threshold.
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      const last = session.messages[0];
      if (last) last.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      await booted.plugin.runOnce();

      expect(booted.outbound).toHaveLength(1);
      expect(booted.outbound[0]?.sessionId).toBe(session.id);
    } finally {
      await booted.runtime.stop();
    }
  });

  it('utility spends nothing when the user just spoke', async () => {
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');

      await booted.plugin.runOnce();

      expect(booted.outbound).toHaveLength(0);
      // A veto is the one stop worth an event (see `#tickUtility`); the quiet
      // "not yet" answers are not events, or a heartbeat would flood the bus.
      expect(booted.skipped.map((event) => event.reason)).toEqual(['veto:recent_activity']);
    } finally {
      await booted.runtime.stop();
    }
  });

  it('says nothing at all on a tick whose only answer is "wait"', async () => {
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 15, 30, 0).getTime();
    const booted = await boot(
      utilitySlice({ sendThreshold: 0.6, timeWindows: [
        { startMinute: 9 * 60, endMinute: 18 * 60, fitness: 0.8 },
        { startMinute: 18 * 60, endMinute: 22 * 60, fitness: 1 },
      ] }),
      dataDir,
      { now: () => nowMs },
    );
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      const last = session.messages[0];
      if (last) last.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      await booted.plugin.runOnce();

      // 15:30 has a better window at 18:00 → `wait`, which emits nothing.
      expect(booted.outbound).toHaveLength(0);
      expect(booted.skipped).toHaveLength(0);
    } finally {
      await booted.runtime.stop();
    }
  });

  it('utility-shadow writes the would-send line to the real stream and ships nothing', async () => {
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(
      utilitySlice({ policy: 'utility-shadow' }),
      dataDir,
      { now: () => nowMs },
    );
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      const last = session.messages[0];
      if (last) last.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      await booted.plugin.runOnce();

      expect(booted.outbound).toHaveLength(0);
      const lines = readFileSync(join(dataDir, POLICY_SHADOW_FILE_NAME), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as PolicyShadowEvent);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        type: 'would-send',
        sessionId: session.id,
        intent: 'resume',
      });
    } finally {
      await booted.runtime.stop();
    }
  });

  it('the default score policy is unaffected by the utility machinery', async () => {
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(
      utilitySlice({ policy: 'score', sendThreshold: 0.05 }),
      dataDir,
      { now: () => nowMs },
    );
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      const last = session.messages[0];
      if (last) last.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      await booted.plugin.runOnce();

      // The score path still delivers; no shadow stream is written (the log is
      // only constructed when the policy is `utility-shadow`).
      expect(booted.outbound).toHaveLength(1);
      expect(() => readFileSync(join(dataDir, POLICY_SHADOW_FILE_NAME), 'utf8')).toThrow();
    } finally {
      await booted.runtime.stop();
    }
  });
});

describe('snapshot v2 and the v1 migration', () => {
  it('writes version 2 with lastSeenAt', async () => {
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      await booted.plugin.runOnce();
    } finally {
      await booted.runtime.stop();
    }

    const snapshot = readSnapshot(dataDir);
    expect(snapshot?.version).toBe(PROACTIVE_CHAT_SNAPSHOT_VERSION);
    expect(PROACTIVE_CHAT_SNAPSHOT_VERSION).toBe(2);
    const entries = Object.values(snapshot?.sessions ?? {});
    expect(entries).toHaveLength(1);
    expect(entries[0]?.lastSeenAt).toBe(nowMs);
  });

  it('reads a version-1 file, keeps its emotion and sends, and rewrites it as version 2', async () => {
    const dataDir = makeDataDir();
    const at = new Date(2026, 0, 15, 12, 0, 0).getTime();
    const v1 = {
      version: 1,
      savedAt: at,
      sessions: {
        legacy: {
          emotion: { valence: 0.2, arousal: 0.3, socialNeed: 0.4 },
          sends: [at - 60_000],
          queue: [],
        },
      },
    };
    writeFileSync(join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`), JSON.stringify(v1), 'utf8');

    const booted = await boot(utilitySlice(), dataDir, { now: () => at + 60_000 });
    try {
      // Restored: the send window survived, and the emotion was evolved forward
      // by the one-minute gap (never reset to the pristine default).
      const emotion = booted.plugin.emotionState('legacy');
      expect(emotion?.arousal).toBeCloseTo(0.3, 2);
      expect(emotion?.socialNeed).toBeGreaterThan(0.4);
      expect(booted.plugin.sendTimestamps('legacy')).toEqual([at - 60_000]);
    } finally {
      await booted.runtime.stop();
    }

    const snapshot = readSnapshot(dataDir);
    expect(snapshot?.version).toBe(2);
    // The legacy session is not in the kernel (the runtime never recreated it),
    // so the save prunes it — the same rule `plugin.test.ts` pins. The migration
    // itself is what the restore above proved.
    expect(snapshot?.sessions['legacy']).toBeUndefined();
  });

  it('refuses a version above the current one instead of guessing', async () => {
    const dataDir = makeDataDir();
    writeFileSync(
      join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`),
      JSON.stringify({ version: 99, savedAt: 0, sessions: { s: {} } }),
      'utf8',
    );

    const booted = await boot(utilitySlice(), dataDir);
    try {
      expect(booted.plugin.emotionState('s')).toBeUndefined();
    } finally {
      await booted.runtime.stop();
    }
  });

  it('persists reciprocity across a restart and restores it', async () => {
    const dataDir = makeDataDir();
    let nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const first = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    const session = first.runtime.sessions.create();
    first.runtime.sessions.appendMessage(session.id, 'user', 'hi');
    const last = session.messages[0];
    if (last) last.timestamp = nowMs - 30 * 3_600_000;
    session.lastActivityAt = nowMs - 30 * 3_600_000;

    // One delivered outreach that goes unanswered long enough to be ignored.
    await first.plugin.runOnce();
    nowMs += 25 * 3_600_000;
    await first.plugin.runOnce();
    await first.runtime.stop();

    const snapshot = readSnapshot(dataDir);
    const entry = snapshot?.sessions[session.id];
    expect(entry?.reciprocity).toMatchObject({ unansweredStreak: 1, resolvedCount: 1 });

    const second = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    try {
      // Still persisted after the reload, and still one unanswered delivery.
      const reloaded = readSnapshot(dataDir)?.sessions[session.id];
      expect(reloaded?.reciprocity?.unansweredStreak).toBe(1);
    } finally {
      await second.runtime.stop();
    }
  });
});

describe('the plugin wires the outcome stream into the policy', () => {
  it('a user message clears the consecutive-unanswered streak', async () => {
    // `noteUserPresence` is called from the plugin's `message:appended` handler.
    // Without it a muted streak never lifts, and a user who comes back is still
    // treated as one who ignores us. Seeded from a snapshot so the state is
    // explicit, then observed through the only thing that matters: whether the
    // policy will speak again.
    const dataDir = makeDataDir();
    const nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const sessionId = 'seed-session';
    writeFileSync(
      join(dataDir, `${PROACTIVE_CHAT_STATE_NAME}.json`),
      JSON.stringify({
        version: 2,
        savedAt: nowMs,
        sessions: {
          [sessionId]: {
            emotion: { valence: 0.7, arousal: 0.8, socialNeed: 0.5 },
            sends: [],
            queue: [],
            reciprocity: { engageEwma: 0.5, unansweredStreak: 2, resolvedCount: 2, mutedUntil: null },
            lastSeenAt: nowMs,
          },
        },
      }),
      'utf8',
    );

    const booted = await boot(
      utilitySlice({ noSendAfterActivityMinutes: 0 }),
      dataDir,
      { now: () => nowMs },
    );
    try {
      const session = booted.runtime.sessions.getOrCreate(sessionId);
      session.messages.push({
        id: 'u1', sessionId, role: 'user', content: 'hi', timestamp: nowMs - 30 * 3_600_000,
      });
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      // Streak 2 mutes `resume` outright, whatever the absence.
      await booted.plugin.runOnce();
      expect(booted.outbound).toHaveLength(0);

      // The user speaks, which resets the streak; the same absence now sends.
      // `utility` measures `recent_activity` from the transcript's last user
      // message, so that is what has to be old, not `lastActivityAt`.
      const back = booted.runtime.sessions.appendMessage(sessionId, 'user', 'back');
      back.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;
      await booted.plugin.runOnce();
      expect(booted.outbound).toHaveLength(1);
    } finally {
      await booted.runtime.stop();
    }
  });

  it('holds a second greeting while the first is still unresolved', async () => {
    // `hasPending` is the plugin's view of the outcome stream; without it the
    // policy would greet again on the next tick (the sim's 9-in-4-weeks bug).
    const dataDir = makeDataDir();
    let nowMs = new Date(2026, 0, 15, 18, 0, 0).getTime();
    const booted = await boot(utilitySlice(), dataDir, { now: () => nowMs });
    try {
      const session = booted.runtime.sessions.create();
      booted.runtime.sessions.appendMessage(session.id, 'user', 'hi');
      const first = session.messages[0];
      if (first) first.timestamp = nowMs - 30 * 3_600_000;
      session.lastActivityAt = nowMs - 30 * 3_600_000;

      await booted.plugin.runOnce();
      expect(booted.outbound).toHaveLength(1);

      // Two more ticks well past the silence threshold but inside the 24h
      // engagement window: the delivery is still pending, so nothing more goes out.
      nowMs += 60 * 60_000;
      session.lastActivityAt = nowMs - 31 * 3_600_000;
      await booted.plugin.runOnce();
      await booted.plugin.runOnce();

      expect(booted.outbound).toHaveLength(1);
    } finally {
      await booted.runtime.stop();
    }
  });
});
