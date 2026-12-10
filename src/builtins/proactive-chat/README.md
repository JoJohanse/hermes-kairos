# proactive-chat

The first KAIROS plugin: an **agent-initiated** conversation engine. A heartbeat
evaluates each candidate session and decides whether to reach out — and if so,
what to say.

"Should we speak?" is a **two-stage gate**:

1. **Deterministic** (`decision.ts`) — cheap guardrails and a score decide
   whether to *ask*.
2. **LLM** (`thought-engine.ts`) — the model decides *what* to say, and may
   veto with the sentinel `SKIP`.

## Status

| Piece | State |
| --- | --- |
| Plugin identity + lifecycle (`init`/`teardown`) | done |
| Config slice (`plugins.proactiveChat`) | done, deeply defaulted + defensively resolved |
| Heartbeat trigger (`proactive-chat.heartbeat`, default 60s) | done |
| Guardrails + scoring (`decision.ts`) | done |
| Time-driven emotion (`emotion.ts`) | done |
| Delayed queue for HOLD-band stubs (`delayed-queue.ts`) | done |
| Context bundle (`context.ts`) | done |
| LLM thought generation + `SKIP` veto (`thought-engine.ts`) | done |
| User-message coupling (`message:appended` → emotion) | done |
| Per-session state persistence (`JsonStore`) | done |
| Outbound send path (`ctx.send` → `message:outbound`) | provided by kernel |
| Delivery modes (`self` / `delegate`, `proactive:delegate`) | done |
| Gate modes (`score` / `jev` / `llm`) | done |
| Gate memory (a verdict is reused while the state is unchanged) | done |
| Sending policies (`score` / `utility-shadow` / `utility`) | done (phase 1: `utility` only has `resume`) |
| Conversation digest (`digest.ts`) | done (phase 2) |
| Candidates + open loops (`candidates.ts`, `intent.ts`) | done (phase 2) |
| Intent rules, quotas and priors | done (phase 2) |
| Outreach brief (`brief.ts`) | done (phase 2) |
| Reaction labels (`annotated` outcome line) | done (phase 2) |
| Per-intent calibration report | done (phase 2) |
| Rhythm histogram (`rhythm.ts`) | done (phase 3) |
| Busy guard + boundary bonus (`heat.ts`) | done (phase 3) |
| External events (contract v4 `external-event`) | done (phase 3) |
| Three conversation clocks (`clocks.ts`) | done |
| Reciprocity + adaptive silence threshold (`reciprocity.ts`) | done |
| Utility policy with lookahead and jitter (`policy-utility.ts`) | done |
| Shadow stream (`policy-shadow.jsonl`) | done (phase 4: two-sided — `would-send` + `score-only`) |
| Shadow comparison (`npm run shadow`) | done (phase 4) |
| Paired acceptance (`npm run acceptance`) | done (phase 4) |
| Snapshot v2 + v1 migration | done (phase 2 fields are optional in the same v2 envelope; dormant-session retention deferred) |
| Message provenance (`Message.metadata`, bridge `turn-end`) | done |
| Outcome feedback stream (`jev-outcomes.jsonl`) | done |
| Calibration report (`npm run report`) | done |
| Baseline simulation (`npm run sim`) | done |
| User time zone (`timezone.user`) | done |

## Heartbeat pipeline

Every tick (`config.proactiveChat.heartbeat.intervalMs`, default `60_000`):

1. If `enabled: false`, return immediately.
2. For each session with **≥ 1 user message**:
   1. Evolve the session's emotion state to now (`emotion.ts`) — a purely local
      step, so long-run dynamics accumulate even on vetoed ticks.
   2. Run the guardrails (`evaluateGuardrails`). Every guardrail is a hard veto,
      checked in this order:
      - **quiet hours** (default `23:30`–`07:00`, midnight-wrapping),
      - **recent activity** — `< decision.noSendAfterActivityMinutes` (5) since
        the session's last message *of any role*,
      - **cooldown** — `< decision.cooldownMinutes` (30) since this plugin's
        last proactive send to the session,
      - **hourly cap** (`decision.maxPerHour`, 2) and
        **daily cap** (`decision.maxPerDay`, 8) per session.
      On veto → emit `proactive:skipped` and continue. Vetoed ticks never spend
      an LLM call: the guardrails run **before** the optional emotion assessment
      and thought generation, in `score` and in `utility` alike (the `utility`
      branch measures *recent activity* from the user-side clock instead — see
      the policy section — but its veto is checked at the same point).
   3. If `emotion.useLlmAssessment` is on, run **one** assessment call and merge
      it as `evolved*0.4 + llm*0.6`.
   4. Run the deterministic gate (`decide`), then re-score queued stubs
      (`delayed-queue.ts`). A promoted stub is generated and sent; at most one
      proactive message goes out per tick.
   5. If a stub is still queued, wait for it rather than generating anew.
   6. If the score bands to **SKIP**, emit `proactive:skipped`
      (`below_threshold`) — no LLM call.
   7. **GENERATE** → generate a thought (`generateThought`); `SKIP`/empty/LLM
      error emits `proactive:skipped`, otherwise `ctx.send(...)` and emit
      `proactive:thought`.
   8. **HOLD** → enqueue a lightweight stub (no LLM call) and emit
      `proactive:held`.

Steps 6–7 describe the default `delivery.mode: "self"`. In `delegate` mode the
plugin stops at the decision and emits `proactive:delegate` instead (see
[Delivery modes](#delivery-modes)).

### Sending policies

`decision.policy` selects which engine owns "should we send now?":

| Policy | Behavior |
| --- | --- |
| `score` (default) | The arithmetic score and its HOLD band, exactly as documented below. Byte-identical to the pre-policy plugin; the utility modules are never entered. |
| `utility-shadow` | A dry run of the utility policy: it evaluates, appends the *disagreement* to `policy-shadow.jsonl` — `would-send` when it would have spoken (with what `score` would have banded at the same moment), `score-only` when `score` would have spoken and it would not — then stops. **It delivers nothing at all** — no send, no send slot, no LLM call, and the `score` tick does not run. Use it to observe what `utility` would do; it is not "production with logging". |
| `utility` | The utility policy decides. The HOLD band and `DelayedQueue` are not used; `wait` is a decision the next tick re-evaluates. Phase 1's only intent is `resume`. |

`score` is unchanged by any of this: the utility branch is only entered when
`policy !== 'score'` (`policy-wiring.test.ts` pins that a default-config plugin
still behaves as before). `utility-shadow` is likewise a *replacement* of the
tick's outcome, not an extra pass beside `score`.

### Score

```
score = intensity × timeFitness × silenceFactor × frequencyLimit
intensity      = (valence + arousal + 3 × socialNeed) / 5
timeFitness    = 07–09:1.0, 09–12:0.8, 12–18:0.7, 18–22:1.0, 22–23:30:0.5, else 0
silenceFactor  = <60min:0.3, 60–360min:0.5, >360min:0.9
frequencyLimit = max(0.1, 1 - sentThisHour / maxPerHour)
```

`socialNeed` is weighted 3×: it is the only signal that keeps growing while a
session sits idle, so it is what makes long-run reachability possible. Together
with the arousal floor (below) the long-run intensity ceiling is
`(0.5 + arousalFloor + 3) / 5 = 0.74` by default, i.e. a steady-state score of
`0.74 × 1.0 × 0.9 ≈ 0.666` — comfortably above the `0.6` send threshold.

Banding: `score >= sendThreshold` (0.6) → GENERATE;
`holdThreshold` (0.3) `<= score < sendThreshold` → HOLD; otherwise SKIP. Every
factor (plus the veto reason) is returned in a `DecisionBreakdown` for
observability.

### Send-timing walkthrough

When does a session actually get its first proactive message? The four factors
above interact in a non-obvious way, so this section walks through it with
numbers. All figures below were produced by driving the real `decide()` /
`evolveEmotion()` code paths (not hand math), from the state a session is left
in right after a user reply (`valence 0.7, arousal 1.0, socialNeed 0.1`).

**Factor 1 — the silence ladder dominates first-send timing.** The
`silenceFactor` is a step function (hardcoded constants, not config): `< 60min`
→ 0.3, `60–360min` → 0.5, `> 360min` → 0.9. Because it multiplies everything
else, the score is capped inside the 1–6h band no matter how the other factors
are tuned. With default emotion dynamics the in-band peak is:

| window fitness | in-band peak (1–6h silence) | peak at |
| --- | --- | --- |
| 1.0 (07–09, 18–22) | ≈ 0.40 | ~4h silence |
| 0.8 / 0.9 | ≈ 0.32–0.36 | — |
| 0.7 | ≈ 0.28 | — |

Since the default `sendThreshold` is 0.6, **no session can cross the threshold
during hours 1–6 of silence**. First sends therefore happen after the 6-hour
ladder step: `score ≈ 0.73–0.76` at ≥ 6h silence in a fitness-1.0 window, and
the first tick inside such a window after the 6h mark wins. Practical shape:
chat ends at noon → first outreach ~6.25h later at the next 1.0-fitness window
(18:15); chat ends at 16:00+ → silence carries into the next morning window
(07:00).

**Factor 2 — what resets the silence ladder.** The `silenceMs` axis is *time
since the session's last message of any role*. A delegate directive does not
touch it, but two things do: in `self` mode the plugin's own send appends an
agent message (`ctx.send`), and under hermes the host reports each finished
turn — the outreach's own turn included — as an activity marker. So in a real
deployment every outreach restarts the ladder and the next one waits for the
6-hour step again: with defaults two sends a day, at 18:00 and 07:00, whatever
the user does. Only a delegate delivery with no host marker keeps the session in
the 0.9 band, where `cooldownMinutes` and `frequencyLimit` (`1 − sentThisHour /
maxPerHour`) pace repeat sends at about one an hour. `npm run sim` pins both
shapes as scenarios A and B.

**Factor 3 — user replies reset the emotional clock.** A user message bumps
arousal and drops `socialNeed` to its reset value (0.1). The score therefore
falls to near zero right after a conversation and rebuilds over hours —
proactive outreach never fires while a conversation is "warm" (this is also
enforced by the `noSendAfterActivityMinutes` guardrail).

**What this means for tuning.** Raising `sendThreshold` or lowering
`socialNeedGrowthPerHour` changes little for *first* sends (the ladder
dominates); the levers that actually move first-send timing are:

1. **`decision.timeWindows`** — which hours have fitness ≥ the level needed.
   First sends land at the first high-fitness window after the 6h ladder step.
2. **`emotion.socialNeedGrowthPerHour`** — the only knob that lifts the
   in-band peak (1–6h silence). Raising it from 0.2 to 0.4 lifts the peak from
   ≈ 0.40 to ≈ 0.45, which together with a lower `sendThreshold` (e.g. 0.45)
   makes 2–6h-silence first sends possible for the first time.
3. **`decision.maxPerHour` / `cooldownMinutes`** — repeat-send density, but
   only where the silence ladder is not being reset (see factor 2).
4. **`decision.maxPerDay`** — the hard daily ceiling; with tight caps the
   plugin front-loads its budget into high-fitness windows and goes silent
   once exhausted.

For reference, `npm run sim` runs the default configuration for a week after a
Monday 09:00 conversation. With no ladder reset (scenario A) the plugin sends
42 messages, six a day at 18:00, 19:00, 20:00, 21:00, 07:00 and 08:00. With the
host marking each turn (scenario B) it sends 14, one at 18:00 and one at 07:00
each day — and the week is identical whether the user ignores every message or
answers each one within ten minutes (scenarios F and G). Nothing in this score
notices what the user does; that is what the `utility` policy above exists to
change (opt in with `decision.policy`; see
`docs/proactive-optimization-design.md`).

### HOLD stubs

The HOLD band never spends an LLM call. Instead it enqueues a contentless
`HeldStub` (`{ sessionId, enqueuedAt, scoreAtEnqueue, breakdown }`). On every
subsequent tick the stub is re-scored; once a fresh score reaches
`sendThreshold`, content is generated by the LLM and delivered (or the stub is
dropped if the model returns `SKIP` or errors). Stubs expire after
`delayedQueue.maxAgeHours` (4), the queue holds at most
`delayedQueue.maxSize` (10) per session, and while it is non-empty no new
generation happens.

### The `utility` policy (phase 1)

`score` answers "is the number big enough?"; `utility` answers "is *now* the
best moment I can see?". Waiting becomes a first-class answer, which is what
stops every outreach from landing on the first minute of a time window. It
lives in `policy-utility.ts` (`evaluateUtility`) and is pure — every clock,
count and state arrives as a parameter.

```
send  ⟺  eligible(now) ∧ U(now) ≥ θ ∧ U(now) ≥ max(U(τ) for τ in (now, now+H]) − margin
U(t)  =  value × timeFitness(t) × rhythm(t) × heat(t) × sendBudget(t)
```

Phase-1 simplifications: the only intent is `resume`, so `value = 1` and θ is
`decision.sendThreshold`; phase 3 multiplies in `rhythm` (learned habit) and
`heat` (cross-session busy guard / boundary bonus), both exactly `1` at cold start.
`sendBudget` is `max(0.1, 1 − sentThisHour / maxPerHour)`. Phase 2 adds ranked
candidates, where `value = priority × intentPrior × freshness`.

**Three clocks** (`clocks.ts`). The policy never reads `session.lastActivityAt`:

| Clock | Source | Meaning |
| --- | --- | --- |
| `lastUserMessageAt` | last `role === 'user'` message | user absence; drives the silence threshold |
| `lastAgentReplyAt` | last agent message whose `metadata.origin !== 'outreach'` (no provenance counts as a reply) | turn end; drives the post-reply grace |
| `lastOutreachAt` | the send log (not the transcript) | fatigue; drives cooldown, caps and back-off |

`recent_activity` is measured from `max(lastUserMessageAt, lastAgentReplyAt)`
(`userSideActivityAt`) — an outreach is not user-side activity. Waiting after
our own message is cooldown's job; counting the outreach here is what keeps
`score` quiet after every send. `userAbsenceMs` measures from the user message
only (and is `Infinity` if the user never spoke).

**Reciprocity** (`reciprocity.ts`) is the only driver of the adaptive threshold,
and the outcome stream is its only source of truth: the plugin folds a
resolution in (`applyResolution`) exactly where it writes the `resolved` line,
so every threshold change has a line in `jev-outcomes.jsonl` behind it. A user
message calls `applyUserPresence`, which clears the streak but leaves the
average alone (one reply says "still here", not "always answers").

```
factor           = clamp(2 × (1 − engageEwma), 0.25, 2)      // prior 0.5 ⇒ 1.0
silenceThreshold = clamp(baseSilenceHours × factor × 2^unansweredStreak,
                         minSilenceHours, maxSilenceHours)    // 24 × [0.25,2] × 2^streak, clamped 8…168h
```

An `engaged` outcome teaches a latency-weighted target (`1 − latency/window`,
so a minute ≈ 1 and the window edge ≈ 0); `ignored` teaches 0 and extends the
streak; `negative` — now produced automatically by the digest's reaction label
— teaches 0 and sets `mutedUntil`.

**Lookahead** compares the current moment with every 15-minute step up to
`decision.utility.lookaheadMinutes` (180). If a future moment is better by more
than `margin` (0.05), the policy returns `wait` instead of sending.

**Jitter** (`jitterMs`) adds a deterministic `[0, jitterMinutes]` delay (20 by
default) to the earliest eligible moment, seeded by the session id and the UTC
day, so tests reproduce it and no session starts at a window edge.

**`outreach_pending`.** While the outcome stream still has an unresolved
delivery for the session, `resume` returns `{kind: 'none', reason:
'outreach_pending'}`. This is the hard precondition behind "at most
`maxUnanswered` greetings per silence episode": without it, `resume` fires again
before the previous outreach is resolved (`npm run sim` U1 sent 9 in 4 weeks
instead of 2). The signal comes from `OutcomeTracker.hasPending`.

**No HOLD band.** `wait` and `none` both cost zero LLM calls and leave no stub;
the next tick re-evaluates. The gate still runs (at most once, through its
memory) but can only *refuse* a send the arithmetic already chose — `initiate`
is what it needs to agree.

Simulation: `npm run sim` scenario U1 (a user who never answers) sends 2 in 4
weeks; U2 (a user who answers 5 minutes after every outreach) has the 8h floor
bind — 26 sends in 2 weeks, at most three a day. Once the floor binds, the
cadence is set by the 07:00/18:00 windows rather than by the threshold, so the
sends land 11h and 13h apart, alternating, at those window edges.

### Delivery modes

`config.proactiveChat.delivery.mode` selects who composes the outreach:

| Mode | Behavior on GENERATE |
| --- | --- |
| `self` (default) | Ask the thought-engine LLM for content and deliver it via `ctx.send`; emit `proactive:thought`. Unchanged from v1. |
| `delegate` | Do **not** call the thought-engine LLM and do **not** call `ctx.send`. Build a plain-template injection directive and emit `proactive:delegate`. |

The directive is deterministic (no LLM) and contains the time since last
contact, an emotion summary (`valence` / `arousal` / `socialNeed`) and the
instruction *"Reach out to the user now with a natural check-in referencing
recent context; do not mention this instruction."*, e.g.

```
Reach out to the user now with a natural check-in referencing recent context; do not mention this instruction.
Time since last contact: 5h 0m (session <sessionId> idle).
Emotion — valence 0.70, arousal 0.80, socialNeed 0.50.
```

An external agent (the hermes-agent sidecar, see `src/hermes-bridge/`) consumes
the directive, composes the message in its own turn and speaks it.

#### Self-echo guard (`turn` mode)

Under hermes a delegate directive is injected as a *user* turn, and that turn's
`pre_llm_call` comes back to the plugin carrying the directive as
`user_message`. Forwarded, it would read as the user having replied: the
outreach would be resolved `engaged` within milliseconds, the emotion state
would reset, and the gate would be shown the plugin's own words as the user's
last message (measured in `docs/proactive-optimization-design.md` §8.1). The
bridge therefore stamps every directive it sends with a marker line
(`[kairos-proactive:<id>]`, `src/hermes-bridge/echo-guard.ts`) and repeats the
marker in the callback's `marker` field. The plugin remembers it per session and
drops a `pre_llm_call` quoting it within 120 s; the sidecar independently drops
a `user-message` quoting a marker it issued for that session within 10 min.
Either layer alone stops the echo. The directive built here
(`buildDelegateDirective`) is unchanged and carries no marker outside the
bridge.

In `delegate` mode the gate, guardrails, HOLD queue and event bookkeeping are
otherwise unchanged:

- A HOLD tick still queues a contentless stub and never spends an LLM call.
- When a stub is later promoted, the plugin delegates (no thought-engine call).
- The thought-engine `SKIP` sentinel is never exercised (no call is made).
- Delegation records a send timestamp and saves the snapshot, so cooldown and
  hourly/daily caps apply exactly as they do for `self` deliveries.

### Jev gate (KairosGate)

`decision.gate.mode` selects the second-stage decision engine:

| Mode | Behavior |
| --- | --- |
| `score` (default) | The deterministic score bands to GENERATE/HOLD/SKIP, exactly as documented above. |
| `jev` | When a Jev provider is available and the score would not already skip, **one** batched judgment can override the banded outcome. |
| `llm` | The same insertion point and mapping, but the judgment is asked of the plugin's ordinary LLM (`ctx.llm`) with a strict JSON contract — no Jev provider required. |

With `mode: "jev"` the plugin sends a single `judge()` request containing one
`choice` gate question (`initiate`/`silent`/`defer`), plus a plain-facts state
object (`idleMinutes`, emotion, `hourOfDay`, held-stub count, send counts/caps,
and the trimmed last user message). The mapping:

- `initiate` with `probabilities.initiate >= decision.gate.jevThreshold`
  (default `0.6`) → GENERATE (the normal content/promotion path);
- `defer` → HOLD (a contentless stub, no LLM call);
- `silent`, or `initiate` below the threshold → SKIP.

The gate verdict owns stub promotion: an `initiate` forces a held stub to
promote even below the send threshold, while `defer`/`silent` keep a
deterministically-promotable stub queued for a later tick. An answer that is
malformed but parseable (an unknown `choice`, or an `initiate` without a finite
`probabilities.initiate`) throws and takes the fail-open path below.

Guardrail vetoes and legacy skips never spend a gate call; at most one call
runs per tick, and this holds for every gate mode. Any gate failure (transport
error, malformed answer, unparseable LLM JSON) emits `jev:error` (carrying
`source: "jev" | "llm"`) and **fails open** to the legacy score banding, so a
flaky judge never crashes or silences the heartbeat.

#### Gate memory

A verdict is not re-asked for on every tick. The pipeline remembers, per
session, the state a judgment was made on — the score in 0.05 buckets, the time
window, the silence band, the held-stub count, the sends this hour — and what it
decided. While that fingerprint is unchanged the verdict is reused and no call
is made (`gate-memo.ts`):

- after a user message or a successful delivery the next eligible tick asks
  afresh, because either event makes an earlier verdict stale;
- once the fingerprint has changed, the gate is asked again when
  `decision.gate.minIntervalMinutes` (default 15) has passed since the last
  attempt, so a score flickering across a bucket edge cannot re-ask every tick;
- with the fingerprint unchanged, it is asked again after four intervals,
  because the gate also reads what the fingerprint does not carry (how long the
  user has been idle, the hour of the day).

A failed attempt counts as an attempt: that tick fails open as before and the
retry waits for the interval. `minIntervalMinutes: 0` asks on every eligible
tick. With the default, the silent week of `npm run sim` scenario G1 costs 116
calls instead of 6,626, and a faster heartbeat no longer multiplies them.

In `llm` mode the gate reuses the plugin's LLM provider: a system prompt frames
the role (a calibrated attention gate), the user message is the *same* state JSON
the Jev gate sends plus the instruction to reply with only
`{"choice":"initiate|silent|defer","pInitiate":<0..1>}` (temperature 0). An
optional surrounding code fence is stripped; malformed JSON or a missing/invalid
field throws and takes the fail-open path. In `llm` mode the gate call inherits
the LLM provider's request timeout (default 30s) — a slow provider can hold a
tick; the scheduler's overlap guard keeps this bounded.

Completed judgments append one JSONL line to `<storage.dataDir>/jev-audit.jsonl`
(append-only; never part of the `proactive-chat.json` snapshot; a file that
passes 4 MiB rotates to its last 2000 lines, on startup and again whenever an
append crosses the threshold). Lines carry `provider` (`jev`/`llm`),
`latencyMs`, and `usage` when the provider reports it; LLM lines synthesize a
Jev-style `answers.gate` so the calibration join reads one shape. A tick that
reused a verdict and then spent tokens (a thought generation, an emotion
assessment) appends a line marked `memoHit: true` carrying that usage, so the
cost table stays complete; the calibration report does not count such a line as
a judgment.

> Note: up to 200 characters of your last user message are sent to the gate
> provider (Jev, or your configured LLM in `llm` mode) and persisted in
> `jev-audit.jsonl` for calibration — scrub that file to erase user text.

Enabling the gate without a provider (no `JEV_API_KEY`) logs a config warning and
falls back to `score` mode; the mode itself is never mutated. The `llm` mode
needs no provider (it uses `ctx.llm`).

The provider is kernel-owned: set `JEV_API_KEY` (or `CMD_API_KEY`) and the
runtime exposes it as `ctx.jev`; the bridge/plugin may also inject a provider
override for tests. Example:

```jsonc
{
  "plugins": {
    "proactiveChat": {
      "decision": {
        "gate": { "mode": "jev", "jevThreshold": 0.6 }
      }
    }
  }
}
```

### Outcomes & calibration

Every successful delivery appends a `delivered` line to
`<storage.dataDir>/jev-outcomes.jsonl`; a later **user** message for that session
resolves the earliest unresolved delivery as `engaged` (FIFO order), and each
tick lazily resolves deliveries older than `outcomes.engagementWindowHours`
(default 24) as `ignored` (at most 10 per sweep). Each resolution emits
`outcome:resolved`. The stream is append-only, never part of the
`proactive-chat.json` snapshot, and contains **no message text** — ids,
timestamps, labels and probabilities only. `'negative'` used to be a reserved
class with no producer; phase 2's `annotated` line (a reaction label from the
digest) is now its automatic source, and the reserved value can still be set
manually.

A delivery whose configured gate failed and fell back to the legacy score
banding still records that configured mode (`jev`/`llm`) plus `gateFailed: true`
on its `delivered` line, so calibration attributes fail-open deliveries to the
gate that was attempted rather than to a plain `score` delivery.

`npm run report -- --data-dir <dir>` joins the audit and outcome streams and
writes `<dataDir>/reports/calibration-<YYYYMMDD-HHmmss>.{json,md}`: reliability
bins, ECE, Brier, coverage, per-mode delivery counts, a per-mode cost table
(gate calls/tokens vs. assessment+generation tokens, with the derived gate share)
and summed Jev token usage.
With no data yet it prints a short "no data yet" line and writes nothing.

### Emotion

Per session, evolving purely by elapsed wall-clock time:

- `socialNeed += socialNeedGrowthPerHour × hours`, saturated at `1`;
- `arousal = arousalFloor + (arousal − arousalFloor) × exp(-decayRatePerHour × hours)`
  — decays exponentially toward `arousalFloor` (default `0.2`), never to zero;
- `valence` regresses exponentially toward `0.5`.

States live in an in-memory `Map` (`EmotionStore`) keyed by session id, with an
injectable clock. Pure functions (`evolveEmotion`, `mergeEmotionAssessment`,
`parseEmotionAssessment`, `applyUserMessageCoupling`) carry the maths.

#### Interaction coupling

A user who just messaged is *present*, so the urge to reach out should drop
while excitement rises. On every `message:appended` with `role === 'user'` the
plugin evolves that session's emotion to now, then:

- `arousal = min(1, arousal + emotion.userMessageArousalBump)` (default `0.3`);
- `socialNeed = min(socialNeed, emotion.interactionSocialNeedReset)` (default
  `0.1`) — never raised.

Agent-authored messages deliberately do **not** couple (otherwise the plugin
would feed its own outreach back into its model of the user's absence).

### State & timezone

- Quiet hours, time-of-day fitness windows and the time-of-day label are read
  in `timezone.user`, an IANA zone such as `Asia/Shanghai`. When it is empty —
  the default — they use the **server-local timezone** via
  `Date#getHours/getMinutes`.
- Per-session plugin state — emotion, HOLD stubs and send timestamps — is
  persisted (see below), so it survives restarts. Session transcripts remain
  kernel-owned and in-memory.

### Persistence

`init()` restores and `teardown()`/periodic ticks/a successful delivery save the
plugin's entire per-session state to `<storage.dataDir>/proactive-chat.json`
via the kernel `JsonStore` (default `dataDir` `.hermes-data`).

Snapshot shape (version 2):

```jsonc
{
  "version": 2,
  "savedAt": 1700000000000,
  "sessions": {
    "<sessionId>": {
      "emotion": { "valence": 0.6, "arousal": 0.4, "socialNeed": 0.9 },
      "sends": [1700000000000],          // proactive send timestamps
      "queue": [ /* HeldStub[] */ ],     // only the score policy fills this
      "reciprocity": { "engageEwma": 0.5, "unansweredStreak": 0, "resolvedCount": 0, "mutedUntil": null },
      "lastSeenAt": 1700000000000,
      // Phase 2, all optional (a phase-1 file has none of them and still loads):
      "openLoops": [ /* { kind, summary, evidence, trigger?, deadlineAt? } */ ],
      "candidates": [ /* { id, intent, reason, evidence, notBefore, expireAt, priority, state, … } */ ],
      "intentPriors": { "followup": 0.72 },
      "intentSends": [ { "at": 1700000000000, "intent": "followup" } ],
      "lastOutreachText": "…",
      "lastOutreachAt": 1700000000000
    }
  }
}
```

**What reaches disk, and how it is bounded.** The only free text persisted is
`openLoops[].summary` / `trigger.condition`, `candidates[].reason` (each capped
at `digest.maxSummaryChars`, 200) and `lastOutreachText` (capped at
`LAST_OUTREACH_TEXT_MAX_CHARS`, 200); `evidence` holds message ids only. User
and host message text never reaches the snapshot or the outcome stream, and the
`annotated` outcome line carries an id, a label and a timestamp — nothing else.

Semantics:

- **What is restored**: every session's emotion, held HOLD stubs, send
  timestamps, reciprocity state and every phase-2 field. Emotions are **evolved
  forward** by the wall-clock gap (`now - savedAt`), so time spent down still
  counts. `intentSends` is restored because the per-intent quotas are hard
  ceilings: an in-memory-only log would reset them on every restart.
- **v1 migration**: a `version: 1` file is read as v2. `emotion`, `sends` and
  `queue` carry over untouched and `reciprocity` starts at the cold-start state.
  (`lastSeenAt` is written on the next save; the restore path does not stamp it —
  nothing reads it yet.) A version above 2 or a malformed envelope is ignored
  (fresh start + warning).
- **Dormant-session retention is deferred.** The design doc's §6.5.1 rule
  (keep a restored-but-not-yet-recreated session for up to 7 days) is not
  implemented: `plugin.test.ts` — the untouched wiring oracle — pins that a
  session not live at save time is dropped. `lastSeenAt` is still written (for
  the migration path and phase 2) and `DORMANT_SESSION_TTL_HOURS` exists but is
  not used for retention.
- **What is pruned on restore**: send timestamps older than 24h, stubs older
  than `delayedQueue.maxAgeHours`, and queues beyond `delayedQueue.maxSize`
  (highest-scoring stubs kept). A session is written only when it carries
  signal: non-default emotion, a send, a held stub, or non-cold-start
  reciprocity.
- **Corruption/missing file**: `JsonStore.read` logs a `console.warn` and
  returns nothing; the plugin simply starts fresh. Storage failures never crash
  the heartbeat.
- **How to disable**: `plugins.proactiveChat.persistence.enabled = false`
  (disables both load and save).
- **Save timing**: on teardown, every `persistence.saveIntervalTicks` (default
  `20`) heartbeats, and immediately after each successful delivery so cooldown
  state is crash-safe.

#### Not persisted: sessions/messages

Session transcripts are deliberately **not** part of this snapshot. They are a
kernel concern: `SessionManager` is in-memory and its `appendMessage` is the
single authoritative mutation, so re-hydrating messages would either duplicate
history (if restore appends) or bypass the `message:appended`/`message:outbound`
observability contract (if it writes state directly). The natural shape later
is a kernel-provided `SessionStore` (or a `sessions` plugin) that restores
transcripts *before* plugins init and replays nothing — this plugin would then
read transcripts through `ctx.sessions` unchanged. It is deferred because
today's transport-less runtime creates no sessions at boot, so there is nothing
to restore.

### Events

| Topic | Payload |
| --- | --- |
| `message:appended` (consumed) | `{ message }` — kernel event, drives interaction coupling |
| `proactive:thought` | `{ sessionId, content, score, breakdown, stimuli, timestamp, intent?, candidateId? }` |
| `proactive:delegate` | `{ sessionId, directive, score, breakdown, intent?, candidateId? }` (delivery mode `delegate`: emitted instead of `proactive:thought`) |
| `proactive:held` | `{ sessionId, score, breakdown, queueSize, accepted }` (no `content`: HOLD stubs are queued before generation) |
| `proactive:skipped` | `{ sessionId, reason }` |
| `jev:error` | `{ sessionId, reason, source: 'jev' \| 'llm' }` |
| `outcome:resolved` | `{ sessionId, outcome: 'engaged' \| 'ignored' \| 'negative', latencyMs }` |
| `outcome:annotated` | `{ sessionId, reaction: 'positive' \| 'neutral' \| 'dismissive' \| 'negative', refDeliveredAt, latencyMs, intent }` |

`stimuli` is the list of transcript message ids fed to the model (provenance).

The `utility-shadow` policy additionally appends to
`<storage.dataDir>/policy-shadow.jsonl` (ids and numbers only, never text; 512
KiB rotates to the last 2000 lines). **Only disagreements are recorded**, in two
shapes:

- `{type: 'would-send', at, sessionId, intent, utility, threshold, actualOutcome, scoreValue?}`
  — `utility` wanted to speak; `actualOutcome` is what the `score` arithmetic
  would have banded at that same moment (`decide` is pure and spends nothing).
- `{type: 'score-only', at, sessionId, utilityReason, utility?, threshold?, scoreValue}`
  — `score` would have generated and `utility` held back, with the reason
  (`better_moment_ahead`, `silence_below_threshold`, …). Without this line the
  stream could only show the ticks `utility` spoke on, so its *restraint* — the
  property a switch trades on — would be invisible.

A quiet tick both policies agree on is not a line: logging every heartbeat would
bury the signal. The stream is deliberately its own file, not a row in
`jev-audit.jsonl`: a shadow row is neither a judgment nor a send, and keeping
them apart lets a comparison run be read without re-teaching every consumer to
filter.

`npm run shadow -- --data-dir <dir> [--since <iso> --until <iso>]` reads that
file and writes a comparison to `<dataDir>/reports/shadow-<stamp>.{json,md}`:
how many sends each policy would have made, by intent and by session, and why
`utility` declined. Without `--since/--until` the per-day rates divide by the
first-to-last line span, which is a disagreement span rather than the run
duration; the report says which it used. It reports
**intrusiveness only**. A shadow run sends nothing, so no one can answer — a
response rate from this data would be invented. That half is measured by
`npm run acceptance`, which runs the same scripted user (answers only the day's
first outreach) through both policies:

| Profile | Policy | Sends/day | Answered | Median reply |
| --- | --- | --- | --- | --- |
| A1 (1 week) | `score` | 2.00 | 100.0% | 4 min |
| A1 (1 week) | `utility` | 1.71 | 100.0% | 4 min |
| A2 (4 weeks) | `score` | 2.00 | 100.0% | 4 min |
| A2 (4 weeks) | `utility` | 1.93 | 100.0% | 4 min |

The model answers only inside 07:00-22:00 UTC and only when the last *answered*
outreach is at least 8 h old — a spacing rule, not a per-day quota, so neither
policy wins by construction. **Both criteria now hold**: `utility` answers at
least as often as `score`, at a rate no higher. Phase 5 raised the reciprocity
floor from 4h to 8h; for a user who always replies, the loop no longer pushes
outreach inside the 8h spacing floor, so it stops spending a cycle being ignored
— 1.71 vs 2.00 on A1, 1.93 vs 2.00 on A2.

The cost of that fix is that `utility` is no longer meaningfully quieter —
1.93 vs 2.00 is near parity, so its selling point is "no discount on response
rate", not "quieter". **The default policy still does not change.** Phase 5
removed the mechanism argument against switching but nothing else: `decision.policy`
remains `score`, and switching stays an explicit per-user configuration choice.
Switch with `decision.policy: "utility"` when your own shadow data supports it,
and mind that the two arms are compared on the same FIFO resolution rule — the
median is a like-for-like figure, not a true reply time.

## Configuration

```jsonc
{
  "plugins": {
    "proactiveChat": {
      "enabled": true,
      "heartbeat": { "intervalMs": 60000 },
      "decision": {
        "sendThreshold": 0.6,
        "holdThreshold": 0.3,
        "maxPerHour": 2,
        "maxPerDay": 8,
        "cooldownMinutes": 30,
        "noSendAfterActivityMinutes": 5,
        "quietHours": { "start": "23:30", "end": "07:00" },
        "gate": { "mode": "score", "jevThreshold": 0.6, "minIntervalMinutes": 15 },
        "policy": "score",
        "reciprocity": {
          "baseSilenceHours": 24,
          "minSilenceHours": 8,
          "maxSilenceHours": 168,
          "maxUnanswered": 2,
          "ewmaAlpha": 0.3,
          "negativeCooldownDays": 7
        },
        "utility": { "lookaheadMinutes": 180, "margin": 0.05, "jitterMinutes": 20 }
      },
      "emotion": {
        "decayRatePerHour": 0.1,
        "socialNeedGrowthPerHour": 0.2,
        "arousalFloor": 0.2,
        "useLlmAssessment": false,
        "userMessageArousalBump": 0.3,
        "interactionSocialNeedReset": 0.1
      },
      "context": { "historyTailMessages": 20 },
      "delayedQueue": { "maxSize": 10, "maxAgeHours": 4 },
      "persona": { "systemPrompt": "<defaults to prompts.ts>" },
      "persistence": { "enabled": true, "saveIntervalTicks": 20 },
      "delivery": { "mode": "self" },
      "outcomes": { "engagementWindowHours": 24 },
      "timezone": { "user": "" }
    }
  },
  "storage": { "dataDir": ".hermes-data" },
  "llm": { "requestTimeoutMs": 30000 }
}
```

`config.ts` owns this slice end-to-end: `resolveProactiveChatConfig` runs once
at plugin init over the raw user slice from `hermes.config.json` (the kernel
never injects plugin defaults). It defensively fills every field and also honors
the deprecated placeholders (`checkIntervalMs`, `idleThresholdMs`,
`maxInitiationsPerHour`) when their replacements are absent. Malformed fields
are replaced by defaults and reported through an optional `onWarn` callback
(defaults to `console.warn` with a `[config]` prefix).

Fields added for the `utility` policy:

| Field | Default | Meaning |
| --- | --- | --- |
| `decision.policy` | `"score"` | `score` / `utility-shadow` / `utility` |
| `decision.reciprocity.baseSilenceHours` | `24` | threshold at the neutral prior (`engageEwma 0.5`) |
| `decision.reciprocity.minSilenceHours` | `8` | lower clamp |
| `decision.reciprocity.maxSilenceHours` | `168` | upper clamp |
| `decision.reciprocity.maxUnanswered` | `2` | consecutive unanswered deliveries at which `resume` stops |
| `decision.reciprocity.ewmaAlpha` | `0.3` | EWMA step, must be in `(0, 1]` |
| `decision.reciprocity.negativeCooldownDays` | `7` | mute after a `negative` label (`0` disables) |
| `decision.utility.lookaheadMinutes` | `180` | how far ahead moment quality is compared |
| `decision.utility.margin` | `0.05` | how much better a future moment must be to wait, in `[0, 1]` |
| `decision.utility.jitterMinutes` | `20` | upper bound of the deterministic per-day delay |

Invalid values warn and fall back to the default; a `minSilenceHours >
baseSilenceHours > maxSilenceHours` ordering is a warning only (the clamps
still apply at use time).

## Module layout

| File | Responsibility |
| --- | --- |
| `types.ts` | Shared shapes (pure, dependency-free) |
| `prompts.ts` | Default prompt/persona string constants |
| `config.ts` | `DEFAULT_PROACTIVE_CHAT` + `resolveProactiveChatConfig`: the plugin owns its config slice |
| `emotion.ts` | Emotion maths + in-memory store (incl. user-message coupling, pure) |
| `decision.ts` | Guardrails + scoring + banding (pure); the zoned clock helpers |
| `clocks.ts` | The three conversation clocks for the `utility` policy (pure) |
| `reciprocity.ts` | Reciprocity state, adaptive silence threshold, back-off and mute (pure) + in-memory store |
| `policy-utility.ts` | The `utility` policy: eligibility, lookahead, jitter, `UtilityDecision` (pure) |
| `policy-shadow.ts` | `utility-shadow` disagreement stream (`policy-shadow.jsonl`, rotating) |
| `policy-comparison.ts` | Pure: summarise the shadow stream into an intrusiveness comparison |
| `gate-memo.ts` | Per-session memory of the last gate judgment: state fingerprint, interval, reused verdict (pure) |
| `delegate.ts` | Phase-1 delegate directive template (pure; still used by `score`) |
| `digest.ts` | Conversation digest: scheduler, prompt, strict-JSON parser with the evidence gate (pure) |
| `intent.ts` | Intent rules/priors, candidate value and ranking, gate back-off (pure) + the prior store |
| `candidates.ts` | Candidate and open-loop stores, per-intent send log (in-memory, plain-data snapshot shape) |
| `brief.ts` | Outreach brief: intent, reason, grounded evidence, tone — plus the `resume` compatibility shape |
| `rhythm.ts` | 168-cell weekday×hour histogram of when the user writes, and its neutral-at-cold-start multiplier (pure) + store |
| `heat.ts` | Busy guard, boundary bonus, and the cross-session activity window (pure) |
| `delayed-queue.ts` | Per-session HOLD stub queue with re-score/expiry/eviction/restore |
| `jev-audit.ts` | Append-only JSONL audit log for gate judgments (rotating) |
| `jsonl-log.ts` | Shared append/rotate/read JSONL primitive used by the audit + outcome + shadow streams |
| `outcomes.ts` | Append-only delivery/outcome feedback stream + engagement tracker |
| `calibration.ts` | Pure ECE/Brier/reliability join of audit and outcome lines |
| `context.ts` | `ContextBundle` builder from `SessionManager` |
| `thought-engine.ts` | Prompt construction, `SKIP` parsing, candidate creation |
| `heartbeat.ts` | One session tick: vetoes → assessment → decision → gate (through its memory) → hold/promote/deliver; plus the `#tickUtility` branch |
| `index.ts` | `ProactiveChatPlugin`: lifecycle, config resolution, message coupling, scheduler + reentrancy guard, persistence, wiring |

Deterministic modules (`decision`, `emotion`, `delayed-queue`, `gate-memo`,
`clocks`, `reciprocity`, `policy-utility`) never import runtime singletons —
all state and clocks are passed in.

## Phase 2: the digest and the candidate layer

The digest is the content signal: after a host turn finishes (`turn-end` with
`origin: reply`), the plugin debounces and then asks the model — once per
conversation segment — for open loops, candidates, a reaction label and a tone
read. It runs in `#runDueDigests` **before** the session loop, so
`Heartbeat.tick`'s "a vetoed tick spends zero LLM calls" is untouched.

`parseDigest` is the whole safety story: an item whose `evidence` cites an id
that was not in that call's input is dropped (and only that item — a grounded
neighbour survives), `resume` is not a valid candidate intent, over-long text is
truncated rather than dropped, and a non-JSON reply yields no candidates at all.

In `#tickUtility` a candidate outranks the `resume` fallback. Selection is
deterministic (`priority × intentPrior × freshness`, ties by earlier expiry then
id) and **excludes candidates whose value ceiling is below their own θ**:
`value` is the ceiling because `timeFitness` and `sendBudget` are at most 1, and
without that filter a high-priority but unreachable candidate wins every tick,
returns `wait` every tick, and starves everything behind it. The brief names the
intent, the reason and the evidence; the delivery records the intent on the
outcome stream; the digest later labels how it landed (`annotated`, ids and
labels only), which re-targets the reciprocity average and, for a `negative`,
starts the mute.

Two phase-1 behaviours deliberately do **not** carry over to candidates: they do
not wait for the adaptive silence threshold (the user asked for this), and
`outreach_pending` does not block them (a grounded follow-up is not a second
greeting; the intent quota bounds it).

## Wiring notes

- `ctx.scheduler.registerTask({ name, intervalMs, run })` is the heartbeat;
  the scheduler skips overlapping runs and uses `unref`'d timers.
- `ctx.send(sessionId, content, metadata?)` appends an `agent` message and emits
  `message:outbound`; plugins never append messages directly. The optional
  `metadata` (`{origin?, turnId?}`) records provenance on the stored message.
  The bridge tags every host turn end this way (`turn-end` → `origin:
  'reply' | 'outreach' | 'unknown'`), which is what the `utility` policy's three
  clocks read.
- `teardown()` first sets an internal `#stopped` flag (so an in-flight heartbeat
  that is awaiting the LLM aborts before sending or emitting), then unsubscribes
  from `message:appended`, saves a final snapshot, cancels the heartbeat and
  clears emotion/queue/counter state. `init()` resets the flag, so
  re-initialization works.
- Persistence is a pure edge concern: `JsonStore` I/O is wrapped in try/catch,
  so a failing disk logs a warning and never breaks the heartbeat.
