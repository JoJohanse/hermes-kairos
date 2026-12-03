/**
 * Shadow bookkeeping for the `utility-shadow` policy (design doc §8.2 phase 4).
 *
 * A shadow run replaces the tick and never sends, so the *real* send log stays
 * empty and the outcome stream never gets a `delivered` line. Feeding the
 * shadow's arithmetic from those empty stores makes every tick look like a fresh
 * opportunity: `score` bands `generate` on every heartbeat (its cooldown and caps
 * live in `evaluateGuardrails`), and `utility` never sees `outreach_pending`, so
 * it "sends" on every heartbeat too. The counts then scale with the heartbeat
 * rate, which is how the defect was caught — a 4-day shadow run reported 2,155
 * would-be sends where the real policy made 24.
 *
 * This ledger simulates what each policy *would* have recorded, so the shadow
 * stream counts **would-be sends**, not ticks above a threshold:
 *
 * - **`score`**: each `generate` is recorded; the cooldown, hourly and daily caps
 *   are then applied by `decide()`'s own `evaluateGuardrails` against these
 *   stamps.
 * - **`utility`**: each would-be send opens an outreach; `resume` is blocked
 *   (`outreach_pending`) until it is `engagementWindowMs` old, and once older it
 *   counts as unanswered — the same pessimistic assumption the real sweep makes
 *   for a user who does not answer. A real user message in the session resolves
 *   everything before it, exactly as `noteUserPresence` clears the streak.
 *
 * The assumption is deliberately pessimistic: it models "the user never replies
 * to what the shadow would have sent", which is the conservative case for an
 * intrusiveness comparison (a policy that looks quiet when nobody answers is
 * quiet when somebody does). It is *not* a prediction of real engagement — that
 * is why `npm run shadow` reports no response rate at all.
 *
 * Pure: every call takes the clock. Nothing here reads a wall clock or a file.
 */

const DAY_MS = 24 * 3_600_000;

/** What `utility`'s shadow history says at one instant. */
export interface ShadowUtilityState {
  /** A would-be send is still unanswered (within the engagement window). */
  openOutreach: boolean;
  /** Would-be sends that went unanswered and are now past the window. */
  unansweredStreak: number;
}

/** Per-session shadow history for both policies. */
export class ShadowLedger {
  /** `score`'s would-be send stamps, newest last (pruned to one day). */
  readonly #score = new Map<string, number[]>();
  /** `utility`'s would-be send stamps, newest last. */
  readonly #utility = new Map<string, number[]>();

  /** `score`'s would-be sends inside the trailing day, pruned in place. */
  scoreSends(sessionId: string, now: number): number[] {
    const existing = this.#score.get(sessionId) ?? [];
    const recent = existing.filter((at) => now - at < DAY_MS);
    if (recent.length === 0) this.#score.delete(sessionId);
    else this.#score.set(sessionId, recent);
    return recent;
  }

  /** Record one `score` would-be send. */
  recordScoreSend(sessionId: string, at: number): void {
    const recent = this.scoreSends(sessionId, at);
    recent.push(at);
    this.#score.set(sessionId, recent);
  }

  /** Record one `utility` would-be send. */
  recordUtilitySend(sessionId: string, at: number): void {
    const list = this.#utility.get(sessionId) ?? [];
    list.push(at);
    this.#utility.set(sessionId, list);
  }

  /**
   * `utility`'s shadow state at `now`.
   *
   * `lastUserMessageAt` is the real transcript's last user message: a user who
   * spoke after a would-be send has answered it, so everything before that
   * instant is resolved (mirrors `noteUserPresence` clearing the streak).
   */
  utilityState(
    sessionId: string,
    now: number,
    engagementWindowMs: number,
    lastUserMessageAt: number | undefined,
  ): ShadowUtilityState {
    const list = this.#utility.get(sessionId) ?? [];
    const cutoff = lastUserMessageAt === undefined ? Number.NEGATIVE_INFINITY : lastUserMessageAt;
    let openOutreach = false;
    let unansweredStreak = 0;
    for (const at of list) {
      if (at <= cutoff) continue;
      if (now - at <= engagementWindowMs) openOutreach = true;
      else unansweredStreak += 1;
    }
    return { openOutreach, unansweredStreak };
  }

  /** Forget one session (teardown / prune). */
  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.#score.clear();
      this.#utility.clear();
      return;
    }
    this.#score.delete(sessionId);
    this.#utility.delete(sessionId);
  }
}
