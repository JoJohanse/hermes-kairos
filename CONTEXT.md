# CONTEXT.md — domain glossary

The vocabulary this repo uses for its domain. Architecture reviews and designs
should use these names for modules and seams, not invented synonyms.

## Runtime & hosting

- **Runtime** — the kernel process: owns the event bus, session store,
  scheduler, LLM provider, plugin JSON storage, and the plugin registry.
  Constructed by a composition root (`src/index.ts`, or the bridge entry).
- **Speak path** — the one owner of "speak as the agent": append the agent
  message, then emit `message:outbound` (`runtime.send`; plugins receive the
  same module as `ctx.send`). The Bridge's inbound `agent-message` events speak
  through it too — never append agent messages via `sessions.appendMessage`.
- **Plugin** — a unit of behavior registered with the runtime; receives
  `PluginContext` services at init and is failure-isolated.
- **Bridge** (hermes-bridge) — an HTTP sidecar that hosts the runtime for the
  hermes-agent process: forwards inbound messages, delivers proactive
  outreach to a callback URL, and owns the pidfile. Its lifecycle (delivery
  mode mapping, config surgery, bind + stale-pid recovery, pidfile write,
  signal shutdown) lives behind the **Bridge boot** module (`bootBridge`).
- **Pidfile contract** — `<dataDir>/sidecar.pid`; canonical body is JSON
  `{"pid": <positive int>, "nonce": <string>}`, written by the sidecar after a
  successful bind; bare `<pid>` / `<pid> <nonce>` bodies from older writers are
  still honored by both lanes' recovery readers. The wire/pidfile contract is
  the `contract.json` fixture, byte-identical between
  `src/hermes-bridge/contract.json` and
  `hermes-plugin/kairos/tests/contract.json` (identity enforced by tests on
  both lanes).
- **Delivery mode** — who composes a proactive message: `self` (the plugin's
  thought engine writes and sends it) or `delegate` (the plugin emits a
  directive and an external agent composes/speaks it). The mapping from the
  bridge's `turn`/`verbatim` argv/config values onto these is owned by the
  Bridge boot module.
- **Echo** — the turn an injected directive triggers, arriving back through the
  host's `pre_llm_call` as a `user-message`. It is never user activity: both
  lanes drop it by the directive's **marker** (`[kairos-proactive:<id>]`),
  which the bridge stamps on every `inject` directive it sends.
- **Turn end** — the host's signal that one turn finished (`turn-end`, contract
  v3), carrying the assistant's text and its `origin` (`reply` / `outreach` /
  `unknown`). The Python lane classifies `origin`; the sidecar appends the text
  through the speak path with `{origin, turnId}` metadata, and blank text is
  still appended (it is the old activity marker). Supersedes the deprecated
  content-less `agent-message`.

## proactive-chat

- **Heartbeat** — one scheduled tick. The plugin iterates candidate sessions;
  each session goes through the per-session **pipeline** (module:
  `heartbeat.ts`, interface: `tick(session, now)`).
- **Guardrail veto** — a hard precondition that ends the tick for a session
  before any LLM spend: quiet hours, recent activity, cooldown, hourly cap,
  daily cap.
- **Decision** — the deterministic gate that bands a session into `generate`
  / `hold` / `skip` from an arithmetic score over emotion, time-of-day
  fitness, silence, and frequency.
- **Gate memory** — per-session record of the last judgment gate's verdict and
  the state fingerprint it was made on. While the fingerprint is unchanged the
  verdict is reused and no call is made; a user message or a delivery retires
  it.
- **Emotion state** — per-session `valence`/`arousal`/`socialNeed` in `[0,1]`,
  evolved by wall-clock dynamics and coupled by user messages (arousal bumps,
  social need resets). Calibration is load-bearing; see AGENTS.md.
- **HOLD band** — scores between hold and send thresholds. Queues a
  **held stub**: a contentless placeholder that costs zero LLM calls.
- **Send log** — per-session proactive send timestamps (`SendLog`); the
  one-day send window is owned here and pruned in place on every read, so
  guardrail counts, the snapshot, and observability never re-filter raw stamps.
- **Promotion** — a later tick re-scores held stubs; one whose fresh score
  reaches the send threshold is promoted, and only then is content generated.
  At most one delivery per tick; extra promoted stubs re-enqueue.
- **Thought** — LLM-generated proactive content (or an LLM veto via `SKIP`).
- **Snapshot** — the plugin's persisted state (`proactive-chat.json`):
  emotion states, send timestamps, held stubs, reciprocity state and
  `lastSeenAt` (v2), plus phase 2's optional `openLoops`, `candidates`,
  `intentPriors`, `intentSends` and `lastOutreachText`/`lastOutreachAt` in the
  same v2 envelope (no v3; a phase-1 file loads). Restores prune and evolve to
  the reload clock, and expired candidates/loops are pruned before saving.
  Dormant-session retention is not implemented — a session not live at save time
  is dropped.
- **Policy** — which engine owns the send decision: `score` (the arithmetic
  score and its HOLD band, the default and byte-identical to the pre-policy
  plugin), `utility-shadow` (runs the utility policy and records what it would
  have sent, ships nothing — it *replaces* the tick's outcome, so `score` does
  not run either), or `utility` (the utility policy decides; no HOLD band).
  Switched by `decision.policy`; the utility branch is only entered when it is
  not `score`.
- **Utility policy** — the "is now the best moment I can see?" policy
  (`policy-utility.ts`): eligibility, then `U(t) = value × timeFitness ×
  rhythm × heat × sendBudget`, then a lookahead comparison that makes **wait** a
  first-class answer. The `resume` fallback keeps phase 1's shape (`value` /
  `rhythm` / `heat` are 1, θ is `sendThreshold`); a candidate uses
  `value = priority × intentPrior × freshness` and its own intent's θ. A
  `resume` send is additionally jittered by a deterministic `[0, jitterMinutes]`
  delay so it does not land on a window edge.
- **Three clocks** — `lastUserMessageAt` (user absence), `lastAgentReplyAt`
  (last non-outreach agent message: turn end) and `lastOutreachAt` (send log:
  fatigue), read by `readClocks` in `clocks.ts`. Only the `utility` policy
  distinguishes them; `score` keeps reading `session.lastActivityAt`.
- **Reciprocity** — per-session record of how the user answered our outreach
  (`engageEwma`, `unansweredStreak`, `resolvedCount`, `mutedUntil`), the sole
  driver of the adaptive threshold. Its single source of truth is the outcome
  stream: it is written only where a `resolved` line is written
  (`applyResolution`), and a user message clears the streak
  (`applyUserPresence`).
- **Adaptive silence threshold** — `clamp(baseSilenceHours ×
  clamp(2(1−engageEwma), 0.25, 2) × 2^unansweredStreak, minSilenceHours,
  maxSilenceHours)`: a user who answers fast converges toward the ~6h floor, one
  who is ignored doubles up to the 168h ceiling. `resume` also stops entirely
  while a delivery is unresolved (`outreach_pending`) or once the streak reaches
  `maxUnanswered`.
- **Shadow policy** — `utility-shadow`: the utility policy runs in place of the
  shipping decision and appends a **disagreement** line to `policy-shadow.jsonl`
  (ids and numbers only), never delivering, never recording a send slot and
  never calling an LLM. Two shapes: `would-send` (`utility` wanted to speak;
  `actualOutcome` is what `score`'s arithmetic would have banded at the same
  moment) and `score-only` (`score` would have generated and `utility` declined,
  with the reason). A quiet tick both policies agree on is not a line. A dry run
  of `utility`, not "production plus logging".
- **Shadow comparison / paired acceptance** — phase 4's two tools.
  `npm run shadow` summarises a real deployment's shadow stream into
  **intrusiveness only** (a shadow run sends nothing, so a response rate would be
  invented). The stream is fed by a **shadow ledger** (`shadow-ledger.ts`), not
  the real stores: a shadow run never writes the send log or a `delivered` line,
  so reading them would count ticks instead of sends. `npm run acceptance`
  supplies the other half by running the same scripted user through both
  policies; its model answers only inside active hours and only when the last
  *answer* is at least 8 h old — a spacing rule, not a per-day quota, so neither
  policy wins by construction. The result is not a pass: `utility` is quieter but
  answers less, because its reciprocity loop shortens the threshold past the
  spacing floor. The default policy stays `score` for that reason and because
  flipping it would break `plugin.test.ts`, the frozen oracle; a switch is a
  config change (`decision.policy: "utility"`), not a default change.
- **Candidate** — a proposed outreach with intent, evidence and a validity
  window (`candidates.ts`). Phase 2. Ranked deterministically by
  `priority × intentPrior × freshness` (ties by earlier expiry, then id), and
  filtered so a candidate whose value ceiling is under its own θ can never hold
  the session. Lifecycle: `proposed → eligible → deferred → sent → resolved`,
  with `dropped` for expiry or three gate `silent`s; the `resolved` **line**
  retires it, not the reaction label.
- **Digest** — one LLM call per finished conversation segment (`digest.ts`),
  debounced after a `turn-end` with `origin: reply` and run before the session
  loop, never inside `tick`. It proposes open loops and candidates, labels the
  previous outreach and reads the tone. `parseDigest` drops any item whose
  evidence cites an id that was not in that call's input.
- **Open loop** — an unfinished matter the digest found (a promise, an
  unanswered question, a plan, something pending on the user). It is *why* a
  `followup` candidate exists and carries a trigger and a deadline.
- **Intent** — what an outreach is for: `followup`, `fulfillment`, `event`,
  `care`, `share`, or the `resume` fallback. Each has its own θ, daily/weekly
  cap, lifetime, muteability and response prior (`decision.intents`).
- **Intent prior** — per session per intent, how often this user answers *this
  kind* of outreach. It multiplies into the candidate's value, so an intent the
  user keeps ignoring sinks without silencing the others.
- **Brief** — the delegate directive for one outreach: intent, reason, at most
  two grounded evidence quotes, constraints, a tone line, and "do not repeat
  your last outreach". The `resume` shape is a compatibility surface (the frozen
  `plugin.test.ts` asserts it), reproduced verbatim.
- **Reaction label** — the digest's read on how the last outreach landed
  (`positive` / `neutral` / `dismissive` / `negative`), written as an
  `annotated` outcome line carrying only ids, the label and a timestamp. It
  re-targets the reciprocity average; `negative` starts the mute and lowers that
  intent's prior.
- **Rhythm** — a 168-cell (weekday × hour) histogram of *when* the user writes
  (`rhythm.ts`), decayed with `rhythm.halfLifeDays`. It scales an already-open
  time window; it never opens one. With no data its multiplier is exactly 1.
- **Heat** — cross-session receptivity (`heat.ts`). `0` when the user wrote ≥2
  messages in *another* session within 10 minutes (a hard silence, not a
  penalty), `1.2` within 20 minutes of another session's turn ending, `1`
  otherwise. Only `heat` is read at "now"; rhythm is read at the moment being
  judged, including future ones in the lookahead.
- **Moment quality** — `timeFitness × rhythm × heat × sendBudget`. `sendBudget`
  is the frequency limit, the other three are what make one open window better
  than another.
- **External event** — contract v4 `external-event`: something outside the
  conversation that a session might want to hear about. Relayed on the kernel
  bus as `external:event`, never written into the transcript, and turned into an
  `event`-intent candidate. Its candidate carries no transcript evidence (the
  event itself is the grounding), which is why `source: 'event'` exists.
- **Per-intent quota** — a hard ceiling on sends of one intent per day/week,
  layered *under* `maxPerHour`/`maxPerDay`. Its sent timestamps persist
  (`intentSends`), because an in-memory-only log would reset every quota on
  restart.
