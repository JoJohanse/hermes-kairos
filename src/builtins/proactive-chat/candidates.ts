/**
 * Candidate and open-loop stores (design doc §6.3.2), plus the per-intent send
 * log that backs the hard per-intent quotas.
 *
 * A candidate is a *proposal*: it says what to talk about and why, never when.
 * Timing belongs to `policy-utility.ts`; this module only owns the lifecycle
 * (`proposed → eligible → deferred → sent → resolved | dropped`), deterministic
 * ranking, and pruning. Keeping it separate is what lets a test drive a hundred
 * candidates through every transition without a clock or an LLM.
 *
 * Pure of I/O: the stores are in memory, the clock arrives with every call, and
 * the snapshot shape is plain data.
 */

import type {
  CandidateState,
  OpenLoop,
  OutreachCandidate,
  OutreachIntent,
} from './types.js';
import {
  applyDefer,
  applySilent,
  isCandidateSelectable,
  isOutreachIntent,
  selectCandidate,
} from './intent.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;

/** How many candidates one session may hold, oldest-and-lowest dropped first. */
export const MAX_CANDIDATES_PER_SESSION = 24;

/** How many open loops one session may hold. */
export const MAX_OPEN_LOOPS_PER_SESSION = 16;

/** One send, tagged with the intent that produced it. */
export interface IntentSendRecord {
  at: number;
  intent: OutreachIntent;
}

/** Every legal candidate lifecycle state. */
const CANDIDATE_STATES: readonly CandidateState[] = [
  'proposed',
  'eligible',
  'deferred',
  'sent',
  'resolved',
  'dropped',
];

/**
 * Whether a raw value is a well-formed candidate (restore path).
 *
 * The intent must be one the policy knows and must not be `resume` (that is the
 * fallback, not a proposal), and the state must be a legal one: a corrupt or
 * hand-edited snapshot with `intent: "career"` would otherwise reach
 * `evaluateCandidate` as `rule: undefined` and throw out of `tick`, aborting the
 * whole session loop rather than skipping one candidate.
 */
export function isOutreachCandidate(value: unknown): value is OutreachCandidate {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const intent = record['intent'];
  const state = record['state'];
  return (
    typeof record['id'] === 'string' &&
    typeof record['sessionId'] === 'string' &&
    isOutreachIntent(intent) &&
    intent !== 'resume' &&
    typeof record['reason'] === 'string' &&
    Array.isArray(record['evidence']) &&
    record['evidence'].every((entry) => typeof entry === 'string') &&
    // Only an `event` candidate may arrive with no transcript evidence; a
    // digest candidate without evidence would be a fabricated follow-up.
    (record['evidence'].length > 0 || record['source'] === 'event') &&
    typeof record['createdAt'] === 'number' &&
    typeof record['notBefore'] === 'number' &&
    typeof record['expireAt'] === 'number' &&
    typeof record['priority'] === 'number' &&
    typeof state === 'string' &&
    (CANDIDATE_STATES as readonly string[]).includes(state)
  );
}

/** Whether a raw value is a well-formed open loop (restore path). */
export function isOpenLoop(value: unknown): value is OpenLoop {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['kind'] === 'string' &&
    typeof record['summary'] === 'string' &&
    Array.isArray(record['evidence'])
  );
}

/** Per-session candidate list with lifecycle transitions. */
export class CandidateStore {
  readonly #bySession = new Map<string, OutreachCandidate[]>();

  /** Every candidate the session holds, oldest first. */
  list(sessionId: string): OutreachCandidate[] {
    return [...(this.#bySession.get(sessionId) ?? [])];
  }

  /** Whether the session holds any candidate at all. */
  has(sessionId: string): boolean {
    return (this.#bySession.get(sessionId)?.length ?? 0) > 0;
  }

  sessions(): string[] {
    return [...this.#bySession.keys()];
  }

  /**
   * Add the digest's proposals. Identical `(intent, reason)` pairs are merged —
   * a re-digest of the same conversation must not double the candidate list — and
   * the list is capped, dropping the least valuable first.
   */
  add(sessionId: string, candidates: readonly OutreachCandidate[]): OutreachCandidate[] {
    const existing = this.#bySession.get(sessionId) ?? [];
    const keys = new Set(
      existing
        .filter((candidate) => candidate.state !== 'dropped' && candidate.state !== 'resolved')
        .map((candidate) => `${candidate.intent}\u0000${candidate.reason}`),
    );
    const added: OutreachCandidate[] = [];
    for (const candidate of candidates) {
      const key = `${candidate.intent}\u0000${candidate.reason}`;
      if (keys.has(key)) continue;
      keys.add(key);
      existing.push(candidate);
      added.push(candidate);
    }
    this.#bySession.set(sessionId, existing);
    this.#cap(sessionId);
    return added;
  }

  /** The best selectable candidate at `now`, or `undefined`. */
  select(
    sessionId: string,
    priors: Readonly<Record<string, number>>,
    now: number,
    thresholds: Readonly<Record<string, number>> = {},
    blocked: ReadonlySet<string> = new Set<string>(),
  ): OutreachCandidate | undefined {
    return selectCandidate(this.#bySession.get(sessionId) ?? [], priors, now, thresholds, blocked);
  }

  /** Whether any candidate is selectable at `now`. */
  hasSelectable(sessionId: string, now: number): boolean {
    return (this.#bySession.get(sessionId) ?? []).some((candidate) =>
      isCandidateSelectable(candidate, now),
    );
  }

  /** Replace one candidate by id; a no-op when it vanished. */
  update(sessionId: string, next: OutreachCandidate): void {
    const list = this.#bySession.get(sessionId);
    if (list === undefined) return;
    const index = list.findIndex((candidate) => candidate.id === next.id);
    if (index >= 0) list[index] = next;
  }

  /** The candidate with `id`, if the session still holds it. */
  get(sessionId: string, id: string): OutreachCandidate | undefined {
    return this.#bySession.get(sessionId)?.find((candidate) => candidate.id === id);
  }

  /** Mark a candidate sent (a delivery happened). */
  markSent(sessionId: string, id: string): void {
    const candidate = this.get(sessionId, id);
    if (candidate !== undefined) this.update(sessionId, { ...candidate, state: 'sent' });
  }

  /** Mark every sent candidate of the session resolved (an outcome landed). */
  markResolved(sessionId: string): void {
    const list = this.#bySession.get(sessionId);
    if (list === undefined) return;
    for (const [index, candidate] of list.entries()) {
      if (candidate.state === 'sent') list[index] = { ...candidate, state: 'resolved' };
    }
  }

  /** Fold a gate answer into the chosen candidate (`silent` may drop it). */
  applyGateAnswer(
    sessionId: string,
    id: string,
    answer: 'defer' | 'silent',
    now: number,
    baseIntervalMs: number,
  ): void {
    const candidate = this.get(sessionId, id);
    if (candidate === undefined) return;
    if (answer === 'defer') {
      this.update(sessionId, applyDefer(candidate, now, baseIntervalMs));
      return;
    }
    const next = applySilent(candidate, now, baseIntervalMs);
    if (next === undefined) this.drop(sessionId, id);
    else this.update(sessionId, next);
  }

  /** Drop one candidate. */
  drop(sessionId: string, id: string): void {
    const list = this.#bySession.get(sessionId);
    if (list === undefined) return;
    const index = list.findIndex((candidate) => candidate.id === id);
    if (index >= 0) list[index] = { ...list[index]!, state: 'dropped' };
  }

  /**
   * Prune: expired candidates and finished ones are removed, and the list is
   * capped. Runs at the start of a tick so a long-idle session cannot accumulate.
   */
  prune(now: number): void {
    for (const [sessionId, list] of this.#bySession) {
      const kept = list.filter(
        (candidate) =>
          candidate.state !== 'dropped' &&
          candidate.state !== 'resolved' &&
          now < candidate.expireAt,
      );
      if (kept.length === 0) this.#bySession.delete(sessionId);
      else this.#bySession.set(sessionId, kept);
    }
  }

  /** Replace a session's list wholesale (restore path). */
  restore(sessionId: string, raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const list = raw.filter(isOutreachCandidate).map((candidate) => ({ ...candidate }));
    if (list.length > 0) this.#bySession.set(sessionId, list);
  }

  /** The snapshot shape: `undefined` when nothing is held. */
  serialize(sessionId: string): OutreachCandidate[] | undefined {
    const list = this.#bySession.get(sessionId);
    return list === undefined || list.length === 0 ? undefined : list.map((c) => ({ ...c }));
  }

  clear(): void {
    this.#bySession.clear();
  }

  /** Keep the list bounded, dropping the lowest-priority expired-adjacent entries. */
  #cap(sessionId: string): void {
    const list = this.#bySession.get(sessionId);
    if (list === undefined || list.length <= MAX_CANDIDATES_PER_SESSION) return;
    const ranked = [...list].sort(
      (a, b) => a.priority - b.priority || a.createdAt - b.createdAt,
    );
    const drop = new Set(ranked.slice(0, list.length - MAX_CANDIDATES_PER_SESSION).map((c) => c.id));
    this.#bySession.set(
      sessionId,
      list.filter((candidate) => !drop.has(candidate.id)),
    );
  }
}

/** Per-session open-loop list (the digest's other product). */
export class OpenLoopStore {
  readonly #bySession = new Map<string, OpenLoop[]>();

  list(sessionId: string): OpenLoop[] {
    return [...(this.#bySession.get(sessionId) ?? [])];
  }

  /** Replace the session's loops with the digest's current view, capped. */
  replace(sessionId: string, loops: readonly OpenLoop[]): void {
    const unique: OpenLoop[] = [];
    const seen = new Set<string>();
    for (const loop of loops) {
      const key = `${loop.kind}\u0000${loop.summary}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ ...loop });
    }
    if (unique.length === 0) {
      this.#bySession.delete(sessionId);
      return;
    }
    this.#bySession.set(sessionId, unique.slice(0, MAX_OPEN_LOOPS_PER_SESSION));
  }

  /** Drop loops whose deadline has passed. */
  prune(now: number): void {
    for (const [sessionId, loops] of this.#bySession) {
      const kept = loops.filter((loop) => loop.deadlineAt === undefined || now < loop.deadlineAt);
      if (kept.length === 0) this.#bySession.delete(sessionId);
      else this.#bySession.set(sessionId, kept);
    }
  }

  sessions(): string[] {
    return [...this.#bySession.keys()];
  }

  restore(sessionId: string, raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const loops = raw.filter(isOpenLoop).map((loop) => ({ ...loop }));
    if (loops.length > 0) this.#bySession.set(sessionId, loops);
  }

  serialize(sessionId: string): OpenLoop[] | undefined {
    const loops = this.#bySession.get(sessionId);
    return loops === undefined || loops.length === 0 ? undefined : loops.map((l) => ({ ...l }));
  }

  clear(): void {
    this.#bySession.clear();
  }
}

/**
 * Per-session, per-intent send timestamps.
 *
 * The intent quotas are *hard* ceilings (design doc §6.3.1) sitting under the
 * global `maxPerHour` / `maxPerDay`, and unlike `SendLog` they need the intent
 * each send belonged to. Only a week is kept, because the longest window any
 * rule uses is a week.
 */
export class IntentSendLog {
  readonly #bySession = new Map<string, IntentSendRecord[]>();

  /** Records inside the week, pruned in place. */
  recent(sessionId: string, now: number): IntentSendRecord[] {
    const existing = this.#bySession.get(sessionId) ?? [];
    const recent = existing.filter((record) => now - record.at < WEEK_MS);
    if (recent.length === 0) this.#bySession.delete(sessionId);
    else this.#bySession.set(sessionId, recent);
    return recent;
  }

  /** How many sends of `intent` happened in the trailing day and week. */
  counts(
    sessionId: string,
    intent: OutreachIntent,
    now: number,
  ): { today: number; week: number } {
    let today = 0;
    let week = 0;
    for (const record of this.recent(sessionId, now)) {
      if (record.intent !== intent) continue;
      week += 1;
      if (now - record.at < DAY_MS) today += 1;
    }
    return { today, week };
  }

  record(sessionId: string, intent: OutreachIntent, at: number): void {
    const recent = this.recent(sessionId, at);
    recent.push({ at, intent });
    this.#bySession.set(sessionId, recent);
  }

  sessions(): string[] {
    return [...this.#bySession.keys()];
  }

  restore(sessionId: string, raw: unknown, now: number): void {
    if (!Array.isArray(raw)) return;
    const records: IntentSendRecord[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'object' || entry === null) continue;
      const record = entry as Record<string, unknown>;
      const at = record['at'];
      const intent = record['intent'];
      if (typeof at !== 'number' || !Number.isFinite(at)) continue;
      if (typeof intent !== 'string') continue;
      if (now - at >= WEEK_MS) continue;
      records.push({ at, intent: intent as OutreachIntent });
    }
    if (records.length > 0) this.#bySession.set(sessionId, records);
  }

  serialize(sessionId: string, now: number): IntentSendRecord[] | undefined {
    const records = this.recent(sessionId, now);
    return records.length === 0 ? undefined : records.map((r) => ({ ...r }));
  }

  clear(): void {
    this.#bySession.clear();
  }
}
