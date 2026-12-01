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
  `lastSeenAt` (v2; a v1 file is read as v2). Restores prune and evolve to the
  reload clock. Dormant-session retention is not implemented — a session not
  live at save time is dropped.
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
  first-class answer. Phase 1 has only the `resume` intent, so `value` / `rhythm`
  / `heat` are 1 and θ is `sendThreshold`; a send is additionally jittered by a
  deterministic `[0, jitterMinutes]` delay so it does not land on a window edge.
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
  shipping decision and appends a `would-send` line to `policy-shadow.jsonl`
  (ids and numbers only), never delivering, never recording a send slot and
  never calling an LLM. The line's `actualOutcome` is what `score`'s arithmetic
  would have banded at the same moment, so one file shows where the two
  policies disagree. A dry run of `utility`, not "production plus logging".
- **Candidate** — a proposed outreach with intent, evidence and a validity
  window. **Phase 2 only**: phase 1's `utility` policy has just the `resume`
  intent and no candidate selection, ranking, rhythm or heat.
