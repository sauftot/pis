# pis: Agent Hub and in-chat agent steering (spec, draft 1)

pis is a fork of pi (`earendil-works/pi`, coding-agent 1.5.x). Goal: manage subagents from inside the chat the way omp (`can1357/oh-my-pi`) does: see them, read them, steer them, kill and revive them, without leaving the session.

Status: phase 0 (the pis rename, `.pis` over pi's `.pi`: 7i), phases 1–5.5, and phase 6 (6a worktree isolation, 6b skills/MCP/sibling discovery/`<id>.md` artifacts, 6c `RpcAgentSession`, 6d click-to-focus, persisted activity log and `advisor` rows: 7k) are implemented (see [status.md](./status.md)). Enable with `agents.enabled`. User guide: [agents.md](./agents.md).

## 1. Problem

Today a pi user who delegates work (the `examples/extensions/subagent` extension) gets this:

- Each subagent is a child `pi --mode json -p --no-session` process (`examples/extensions/subagent/index.ts:389`).
- The parent sees a streamed tool card, then a final result. Nothing between.
- The child cannot be messaged, redirected, inspected after it ends, or resumed. Its session is not persisted (`--no-session`).
- There is no roster of what is running.

Concrete failure: the user sees a subagent heading down the wrong path 40 seconds into a 5 minute job. Their only option is Ctrl+C, which kills the whole parent run and loses the child's work.

## 2. What gives omp its agent steering (research findings)

omp's steering is not one feature. It is five layers. Each is needed; the layers below the UI are what make the UI possible.

| # | Layer | omp source (`packages/coding-agent/src` unless noted) | What it does |
|---|-------|--------------------------------------------------|--------------|
| 1 | Agent registry | `registry/agent-registry.ts` | Process-global directory of every agent (main + subagents) by stable id. Status `running / idle / parked / aborted`. Holds a live `AgentSession` handle when alive, and `sessionFile` for revival. Emits `registered / status_changed / metadata_changed / removed`. |
| 2 | Lifecycle manager | `registry/agent-lifecycle.ts` | Finished subagents stay `idle` (session live), are `park`ed after an idle TTL (session disposed, transcript on disk), and `ensureLive(id)` revives a parked or killed agent from its JSONL transcript. This is why steering works on a "finished" agent. |
| 3 | Addressable messaging | `irc/bus.ts`, `irc/messaging.ts`, `session/irc-bridge.ts`, `internal-urls/agent-protocol.ts` | `IrcBus.send({from,to,body})` resolves the target, revives if needed, calls `session.deliverIrcMessage`. The session picks the delivery mode from its own state: streaming then non-interrupting aside at the next step boundary; idle then a wake turn. Models reach it via `write agent://<id>`; `agent://all` broadcasts (main agent only). Receipts: `injected / revived / failed`. |
| 4 | In-process child sessions | `task/executor.ts` (`createAgentSession`), `thread/*` (optional worker threads) | Subagents are real `AgentSession` objects in the same process (or mirrored from workers), not opaque subprocesses. That makes live transcript subscription and `prompt()/steer()` direct calls. |
| 5 | Focus + Hub UI | `modes/controllers/session-focus-controller.ts`, `modes/agent-hub-runtime.ts`, `packages/tui/src/overlays/agent-hub*.ts`, `docs/agent-hub.md` | `SessionFocusController.focusAgent(id)` re-points the existing transcript view, event subscription, status line and editor at a subagent's session; the main session is untouched underneath. Typing then calls the normal prompt path: steer if running, prompt if idle, revive if parked. Hub overlay (Alt+A) shows the roster, inspector, activity log, revive/kill. Pinned "Subagents" jump list above the editor; click to focus. |

Supporting pieces: `task/*` (the `task` tool, spawn policy, concurrency semaphore, output manager that allocates `agent://` ids), `async/job-manager.ts` (background jobs, result delivery back to the parent), `registry/persisted-agents.ts` (rebuild roster from artifact JSONLs on resume), `/jobs` and `history://<id>`.

Key insight: steering is "talk to a live `AgentSession` by id, and let the session decide steer vs prompt vs revive". Everything in the UI is a view over (1) and (2) plus a call into (3).

## 3. What pi already has (do not rebuild)

- `AgentSession.steer()`, `followUp()`, `prompt({streamingBehavior})`, `sendUserMessage({deliverAs})`, `abort()`, `clearQueue()`, and a `queue_update` event (`core/agent-session.ts` ~2128-2600). Equivalent to omp's low-level delivery.
- `createAgentSession` / `AgentSessionRuntime` in the SDK (`core/sdk.ts`, `core/agent-session-runtime.ts`), with `setRebindSession` hook, so the interactive mode already knows how to re-point itself at a different session (`interactive-mode.ts:645`, `renderInitialMessages`, `rebuildChatFromMessages`).
- Rich session event stream (`AgentSessionEvent`) and persisted JSONL sessions with `SessionManager`.
- Extension API: `registerTool`, `registerCommand`, `registerShortcut`, `setWidget`, `custom({overlay})`, `registerMessageRenderer`, `sendMessage`.
- RPC mode with `prompt`, `steer`, `follow_up`, `abort`, `get_state`, `get_messages`, `switch_session` (`docs/rpc-commands.md`).

## 4. Gaps (what pis adds)

1. No registry: nothing knows which subagents exist, their status, or their parent.
2. Subagents are subprocesses with `--no-session`: no persistence, no steering channel, no revive.
3. No addressing: the model and user cannot say "tell agent X ...".
4. No focus: the chat view is hard-bound to one session.
5. No roster UI, no activity log, no kill/revive.
6. No parent/child lineage or per-agent usage metrics.

## 5. Design decisions

### D1. In-process child sessions, not subprocess RPC (v1)

Options:

- A. In-process `AgentSession` via `createAgentSession` (omp's model).
- B. Keep child processes, control them over RPC (`steer`, `follow_up`, `get_messages`).

Choose A for v1. Why: focus needs live event subscription and transcript rebuild from a session object; the TUI already does exactly that for the main session. With B every view needs an RPC mirror, and crash/kill semantics get harder. B stays the right answer for isolation (separate cwd/worktree, untrusted agents), so keep a `AgentSessionHandle` interface (see 6.1) that an `RpcAgentSession` can implement later.

Cost: a child crash is an in-process error, so wrap every child run in its own try/catch and abort controller, and never let a child exception reach the main loop. Skip omp's worker-thread pool (`thread/*`, ~5k lines); it is a performance optimization, not required for steering.

### D2. Core lives in `packages/coding-agent/src`, not in an extension

The registry, focus controller and the interactive mode's session binding need core access (`InteractiveMode` internals). Extensions get the surface via a new `ctx.agents` API (6.5) so the example subagent extension and third parties can use it. The `task` tool ships built in, off by default behind a setting.

### D3. Steering semantics copy omp exactly

For `message to agent X`:

| X state | Action | Receipt |
|---------|--------|---------|
| running | `session.steer(text)` (interrupts at next step boundary, same as user steering today) or aside if `interrupt: false` | `injected` |
| idle | `session.prompt(text)` | `injected` |
| parked / aborted | `ensureLive(X)` then prompt | `revived` |
| not found / released | error | `failed` |

Messages and replies are written to the child's persisted session, so the transcript is the source of truth.

### D4. Reuse omp's vocabulary and ids

`running | idle | parked | aborted`, `main | sub | advisor` kinds (advisor deferred), AdjectiveNoun default ids, ids unique per session. Keeps docs and muscle memory transferable. License: omp and pi are both MIT (omp adds Can Bölük and Stencil Labs copyright lines). Verbatim reuse is allowed if the omp copyright notice is added to pis's LICENSE and kept on copied files. Still prefer reimplementing against pi's APIs: omp's code assumes its own `AgentSession`, settings and tui packages.

## 6. Spec

### 6.1 Agent registry (`core/agents/agent-registry.ts`)

```ts
type AgentStatus = "running" | "idle" | "parked" | "aborted";
interface AgentRef {
  id: string; displayName: string; kind: "main" | "sub";
  parentId?: string; status: AgentStatus;
  session: AgentSession | null;     // null iff parked/aborted
  sessionFile: string | null;
  createdAt: number; lastActivity: number;
  activity?: string;                // current tool/intent gist
  usage?: { cost: number; tokens: number; requests: number; toolCalls: number };
}
interface AgentRegistry {
  register(input): AgentRef; unregister(id): void;
  get(id); list(); listVisibleTo(id);
  setStatus(id, status); setActivity(id, text);
  attachSession(id, s); detachSession(id);
  onChange(listener): () => void;  // registered|status_changed|metadata_changed|removed
}
```

- One registry per process, owned by the `AgentSessionRuntime` services (not a hidden global) so SDK users with several roots stay isolated. Main session registers as `main`.
- `syncSessionStatus(id, session)` subscribes to `agent_start` / `agent_settled` events to set `running` / `idle` and to `tool_execution_*` for `activity`.
- Generation counter on each ref so stale async completions (late revive, late park) cannot clobber a newer ref. (omp relies on this heavily: `expected` argument on every mutator.)

### 6.2 Lifecycle manager (`core/agents/agent-lifecycle.ts`)

- `adopt(id, { idleTtlMs, reviver })`: take ownership of a finished child.
- Idle TTL (setting `agents.idleParkSeconds`, default 300, 0 disables): `park(id)` aborts nothing, disposes the session, sets `parked`, keeps `sessionFile`.
- `ensureLive(id)`: idle then return; parked or aborted then reopen the JSONL via `SessionManager.open`, `createAgentSession`, `attachSession`, status `idle`. Concurrent calls for one id coalesce on a single in-flight promise.
- `release(id)`: abort if running, dispose, unregister. Killed (`x` in Hub) is `aborted` with a tombstone so it does not auto-resume until explicitly revived or messaged.
- On process exit: `dispose()` with a grace deadline.

### 6.3 Messaging (`core/agents/agent-bus.ts`)

`send({ from, to, body, interrupt?, broadcast? }) -> Receipt { to, outcome: injected|revived|failed, error? }`.

- Resolve target, `ensureLive` if needed, call the free function `deliverAgentMessage(session, envelope)` (no new method on `AgentSession`, to keep upstream rebases cheap).
- `deliverAgentMessage` makes one `session.prompt(text, { source: "extension", expandPromptTemplates: false, streamingBehavior, preflightResult })` call. `streamingBehavior` is `steer`, or `followUp` when `interrupt:false`; `prompt` itself starts a run when idle and queues when streaming, so there is no isStreaming race. `preflightResult` resolves the receipt as soon as the session accepts the message, so the sender never waits for the run. `expandPromptTemplates:false` stops an agent-authored body from running as an extension command or template. Sender attribution is a text prefix (`Message from agent "<id>":`); a custom message type with a renderer is deferred to the focus phase.
- `to: "all"` only from `main`; fans out to `listVisibleTo(sender)`.
- Never block on the recipient's reply. Replies are the recipient's normal output; for model-to-model use the recipient replies by sending to the sender id.
- Model-facing surface: tool `message_agent({ to, message, interrupt? })`, plus `read`/`write` support for `agent://<id>` later (phase 5). Start with an explicit tool; URL schemes are an omp-specific indirection pi does not need.

### 6.4 `task` tool (`core/tools/task.ts`)

Minimal v1 (omp's full surface is ~18k lines; most of it is out of scope):

- Params: `{ tasks: [{ name?, agent?, task, model? }], context? }`.
- Each spawn: allocate id, `createAgentSession` with the agent definition (reuse `examples/extensions/subagent/agents.ts` discovery, move into core), persist transcript to `<session-dir>/<sessionId>/agents/<id>.jsonl`, register as child of the caller, run in background.
- Result delivery: when a child's run settles, inject its final text into the parent as a custom message (`triggerTurn` per setting) so the parent resumes. Also write `<id>.md` output artifact.
- Concurrency: session-scoped semaphore, `task.maxConcurrency` (default 4). Recursion depth: `task.maxDepth` (default 1, subagents cannot spawn).
- Abort: parent abort does not kill children by default (children are background); `/agents kill all` does.
- Out of scope v1: isolation worktrees, structured output schemas, per-call model approval, step chains, speculative launch, eval-kernel tools, workpools.

### 6.5 Focus controller (`modes/interactive/agent-focus-controller.ts`)

- `focusAgent(id)`: `ensureLive`, then re-point: chat container rebuilt from the child's messages (`rebuildChatFromMessages` generalized to take a session), event subscription moved, `footer.setSession`, editor submit routed to `target.prompt({streamingBehavior:"steer"})`.
- `unfocus()`: restore main session view. Esc on empty editor and double-Left return to main (match omp). While focused, Esc does not abort the child.
- Request sequencing: monotonic request id so a slow revive cannot replace a newer focus (omp bug class, copy the guard).
- Dedupe events replayed by rebuild vs live (omp `ShownByRebuild`): a message appended between rebuild and subscribe must not render twice. Reuse by persistence key.
- Visible indicator: footer/status line shows `agent: <name> (running)` and a distinct prompt border color so the user always knows who they are typing to.
- Hard rules: focused agent's session-only changes (model, thinking) never touch main's settings; `/model` opens the session-only picker while focused.

### 6.6 Agent Hub overlay (`modes/interactive/components/agent-hub.ts`)

Built with pi-tui overlays (`ctx.ui.custom({ overlay: true })`). Phased:

- P-A (minimal): roster list (status, name, parent, task gist, cost, age), j/k select, Enter focus, `x` kill, `r` revive, `/` filter, Esc close.
- P-B: inspector pane (current tool + args, context use, lineage), tree toggle `t`.
- P-C: activity log (responses, tool calls, messages, lifecycle) with filters.
- Keybindings added to `DEFAULT_APP_KEYBINDINGS` (repo rule: never hardcode): `app.agents.hub` default `alt+a`, `app.agents.focusNext`, `app.agents.back`. Slash command `/agents` (open Hub), `/agents kill <id|all>`, `/agents msg <id> <text>`.
- Pinned jump list widget above editor via the existing widget mechanism: collapsed default (3 rows + expander), `display.pinnedAgents: off|collapsed|full`.
- Mouse click-to-focus deferred (omp gates it behind `tui.mouse` and it interacts with selection/scroll).

### 6.7 Persistence and resume

- Child transcripts: `<sessionDir>/<sessionId>/agents/<id>.jsonl`, plus a small `<id>.meta.json` (parentId, agent type, task, created, status, tombstone). omp derives everything from the JSONL; a sidecar is simpler and cheaper for pi.
- On session resume / `/agents` open: scan `agents/` and register parked rows with lineage.
- Kill writes a tombstone; revive removes it.

### 6.8 Extension API additions (`ExtensionContext.agents`)

```ts
ctx.agents.list(); ctx.agents.get(id);
ctx.agents.spawn(spec): Promise<AgentHandle>;
ctx.agents.send(to, message, { interrupt? }): Promise<Receipt>;
ctx.agents.kill(id); ctx.agents.revive(id); ctx.agents.focus(id);
ctx.agents.onChange(cb);
```

Then port `examples/extensions/subagent` to use it (child steerable, listed in Hub) as the reference example.

### 6.9 RPC and SDK

- RPC: `agents_list`, `agent_send`, `agent_kill`, `agent_revive`, `agent_get_messages` plus `agent_event` notifications (omp parallel: `modes/rpc/rpc-subagents.ts`). Needed for IDE integrations and for testing without a TUI.
- SDK: `runtime.agents` accessor; document in `docs/sdk.md`.

### 6.10 Settings

`agents.enabled` (default false in phase 1), `agents.idleParkSeconds`, `task.maxConcurrency`, `task.maxDepth`, `display.pinnedAgents`. All through `settings-schema.ts`.

## 7. Phases

| Phase | Deliverable | Exit test |
|-------|-------------|-----------|
| 0 (done) | Fork hygiene: rename branding to pis (binary `pis`, config dir `.pis` over pi's `.pi`, decision O1), upstream remote | `npm run check` green, `pis --version` |
| 1 (done) | Registry + lifecycle + bus, headless. `AgentSession.deliverAgentMessage`. Unit tests with faux provider harness (`test/suite/harness.ts`): steer running, prompt idle, revive parked, failed unknown, broadcast rules, stale-generation guard | tests pass |
| 2 (done) | `task` tool + `message_agent` tool, persistence under `agents/`, result delivery to parent, concurrency/depth limits | model can spawn 2 agents, message one mid-run, parent gets both results |
| 3 (done) | Focus controller + `/agents` roster (no overlay yet) + footer indicator | user focuses a running child, steers it, returns to main; no duplicated messages |
| 4 (done) | Hub overlay P-A then P-B/P-C, keybindings, pinned list | manual QA script in section 9 |
| 5 (done) | Extension `ctx.agents`, RPC commands, port subagent example, docs | example extension steerable |
| 6 (done) | Optional: worktree isolation (6a), skills/MCP/siblings/artifacts (6b), RPC-backed remote agents (6c), click-to-focus, persisted activity log and advisor rows (6d) | per feature |

## 7a. Phase 1 notes (as built)

- Files: `agent-types.ts`, `agent-registry.ts`, `agent-lifecycle.ts`, `agent-bus.ts`, `index.ts`. Not yet exported from the package entry; that is phase 5.
- `AgentSessionHandle` is a narrow interface (`isStreaming`, `sessionFile`, `subscribe`, `prompt`, `abort`, `dispose`) that `AgentSession` satisfies structurally. This is the seam for a later RPC-backed agent (D1).
- The registry is an instance, not a process global; the owner (runtime services) creates it. `listVisibleTo` returns only running or idle agents so a broadcast never revives a parked one.
- `park` refuses a session that is already streaming: between a message being accepted and `agent_start` the ref still reads `idle`, and an idle-TTL park in that window would dispose a session mid-delivery.
- Revive is coalesced per agent and guarded by an epoch that `park`, `kill` and `release` bump, so a slow revive that finishes after a kill is disposed instead of resurrecting the agent.
- Known gap: the ref reads `idle` for a short window after a message is accepted and before `agent_start`. Rosters may flicker; the park guard above covers the safety issue. Revisit if the Hub shows it.
- Not in phase 1: usage metrics on `AgentRef`, persisted tombstones and the `agents/` sidecar (phase 2), the `agent-message` custom message type (phase 3).
- Test harness note: `createHarness({ sessionManager })` does not replay the transcript into the agent, unlike `createAgentSession`. Revive tests set `session.agent.state.messages` from `sessionManager.buildSessionContext()` to match the SDK.

## 7b. Phase 2 notes (as built)

Enable: `{"agents": {"enabled": true}}` in settings (default off). Other keys: `idleParkSeconds` (300), `maxConcurrency` (4), `maxDepth` (1).

Pieces added:
- `AgentsHost` (`agents-host.ts`): one per top-level session. Owns registry, lifecycle and bus; `spawn`, `restorePersisted`, `dispose`. Wired in `createAgentSessionFromServices` (the one place every mode builds sessions) and torn down through a new `AgentSession.addDisposeListener` hook, so replacing or closing the session releases its children.
- `task` and `message_agent` tools (`agent-tools.ts`), registered as `customTools`. A child at depth `d` gets `task` only while `d < maxDepth`, so with the default only main spawns.
- Agent definitions (`agent-definitions.ts`): built-in `worker`, plus markdown files in `~/.pi/agent/agents` and, only when the project is trusted, `.pi/agents`. A repository can carry prompts, so untrusted project definitions never load.
- Child sessions (`child-session-factory.ts`): real in-process `AgentSession`s sharing the parent's model runtime and settings. Each gets its own resource loader with extensions, skills, prompt templates and themes off, because extension runtimes are bound to one session and sharing the parent's loader would route extension actions to the wrong session. Consequence: children do not see MCP or extension tools. A definition's `model` that does not resolve falls back to the parent's model.
- Persistence (`agent-store.ts`): `<session dir>/<session file name>/agents/<id>/` holds the transcript and `meta.json` (parent, agent type, task, killed flag). `restorePersisted()` registers saved agents as parked (or aborted if killed) when a session resumes. A session that is not persisted (`--no-session`) keeps its agents in memory only, and they never park.
- Result delivery: the final assistant text of every run that settles without abort is sent to the agent's parent as `Agent "<id>" finished:`. That covers the first run and any later run started by a message. Delivery retries up to four times, because a parent that is compacting refuses prompts.
- Concurrency: a semaphore limits running agents. A queued agent is registered as `running` with activity `waiting for a slot` so the idle timer cannot park it before its first prompt; a kill while queued frees the slot.

Verified: unit and integration tests (faux provider, real transcript files, a simulated restart), and a manual run through `--mode rpc` with a real model: the model called `task`, the child answered, the report arrived as a message and the main agent replied.

Known limits:
- Print and JSON one-shot modes (`-p`) exited when the main run ended, losing background children and their results. Fixed after phase 5 (7g).
- The result arrives in the main transcript as a plain user message. A message renderer comes with the focus phase.
- Aborting the main agent (Esc) does not stop its children; use kill. Disposing the main session does.
- A subagent has no tool to discover its siblings. It learns ids from the spawn result, the incoming message, or its initial prompt (which names its parent).
- `agents.*` did not appear in the `/settings` menu. Added after phase 5 (7h).

## 7c. Phase 3 notes (as built)

Delivered: focus controller, `/agents`, the agent hub overlay (roster, details inspector, inline message, interrupt, kill, revive), the always-visible agents line, and the hotkeys. Phase 4's hub, inspector and pinned-list work is therefore largely done; what remains there is the activity log, tree toggle, filtering and mouse.

Hotkeys (all `app.agents.*` keybindings, rebindable, labelled on screen and in `/hotkeys`):

| Key | Action |
|---|---|
| `Alt+A` | Open the hub |
| `Alt+.` / `Alt+,` | Next / previous agent; the main agent is one stop in the cycle |
| `Alt+M` | Back to the main agent |
| `Esc` while viewing an agent | Interrupt that agent's run (never main's) |
| Hub: `Enter` `M` `I` `X` `R` `D` | View and steer, message, interrupt, kill, revive, details |

`Alt+[` was avoided on purpose: it is the CSI introducer, so terminals cannot tell it from the start of an escape sequence.

How the view retargets:
- `InteractiveMode.session` returns the focused agent's session when one is focused, so the transcript, editor submit, footer, model and thinking controls all follow with no per-call-site change. `retargetView()` is the one place that rebuilds the view: unsubscribe, clear the status indicator, re-render the transcript from the new session, resubscribe, then catch up.
- Catch-up: a transcript rebuilt mid-run lacks the message being written and the working indicator, because those only arrive as events. `catchUpWithRunningSession()` replays `agent_start`, `turn_start` and `message_start` with `agent.state.streamingMessage`, so later updates attach. Tested with a slowly streaming faux model.
- A focused agent is pinned (`lifecycle.pin`) so the idle timer cannot park it while it is on screen. It is released when the view leaves it.
- If the focused agent is killed or released the view returns to main on its own. A newer focus request wins over a slower earlier revive (monotonic request id).
- `/new`, `/resume`, `/fork`, `/clone`, `/import` and `/reload` return to the main view first, since they act on the main session. Replacing the session resets the focus and the old session's agents are released with it.
- The extension UI stays bound to the main session; focusing a subagent does not rebind extensions.

Hooks into upstream files (kept thin): `interactive-mode.ts` (session getter, `retargetView`, hub and command methods, key actions, border colour, a call in the rebind callback), `footer.ts` (an optional line above the footer), `keybindings.ts`, `slash-commands.ts`. `rebindCurrentSession` itself is untouched on purpose: upstream tests call it on a hand-built stub `this`, so new calls inside it break them.

Known limits:
- The hub has no filter, tree toggle or activity log yet (phase 4); long rosters scroll.
- No mouse support.
- Tool calls already running when an agent is focused did not get execution state until they finished; fixed in phase 5.5 (7j).
- Verified on a virtual terminal (xterm-headless), not a real one.

## 7d. Per-call subagent model (as built)

The `task` tool takes an optional `model` per item, so a stronger main model can delegate cheap work to a faster one. User-facing description: [agents.md](./agents.md#choosing-the-subagents-model).

- Order: the call's `model`, then the agent definition's `model:`, then the parent's model.
- Resolution (`child-model.ts`) reuses the CLI resolver (fuzzy names, `provider/model`, `:level` suffix) and adds rules a subagent needs:
  - Unknown, unauthenticated or disallowed models fail the spawn. Before this, an unresolvable definition `model:` silently fell back to the parent's model, which changes cost without telling anyone. The resolver also invents a "custom model" for an id the provider does not list; that is refused.
  - A bare name prefers the parent's provider. Found by a real run: with both `anthropic` and `amazon-bedrock` configured, `haiku` resolved to the Bedrock model (whose SSO token had expired), not the Anthropic one the main agent runs on. The preference only counts when that provider really lists the model, so it never makes another provider's model unreachable. `provider/model` still wins.
  - Errors list the models that would work, parent's provider first, so the model that chose can correct itself. The CLI resolver's "use `--list-models`" advice is replaced because a model cannot run it.
- `agents.allowedModels` restricts what a call may choose (unset: any authenticated model; `[]`: none). The task tool description then lists exactly those models. It applies to a fresh spawn's per-call model only, not to a definition's `model:` (operator-written) and not to a revive.
- The model pattern is saved in the agent's `meta.json` and used again on revive, including after a restart.
- A refused spawn leaves nothing behind: the model is resolved before any session directory is created, and the host passes the directory path without creating it.

Verified with the real build and real credentials over RPC: `anthropic/claude-sonnet-5-5` called `task` with `model: "haiku"`, the child ran on `anthropic/claude-haiku-5-5` and answered; an unknown model produced the error above and no child.

## 7e. Phase 4 notes (as built)

Hub additions (all `app.agents.*` keybindings, rebindable, labelled on screen, in `/hotkeys` and in `docs/keybindings.md`):

| Key | Action |
|---|---|
| `Tab` | Switch between the agent list and the activity log |
| `T` | Tree (parents and children) or flat list (running first, then idle, parked, killed; newest activity first) |
| `/` | Filter by text. `Enter` keeps it, `Esc` clears it; `Esc` clears a kept filter before it closes the hub |
| `F` | Activity log: cycle all, errors, replies, tools, messages, lifecycle. The hint names the next kind |
| `S` | Activity log: every agent, or only the agent of the selected entry |
| `Enter` in the log | View the agent of the selected entry |

The log follows the newest entry until you move up (it then shows `paused`), and resumes when you reach the bottom. The list and the log keep separate filters.

Activity log (`agent-activity.ts`): a bounded (500), in-memory ring owned by `AgentsHost`, fed by:
- registry changes (killed, parked, revived, finished its run, released), spawn and restore (with who spawned it, type, model and task);
- each subagent session's events (tool calls with their most telling argument, failed tools, replies, model errors, interrupted runs);
- the bus, through a new `onDelivery` hook: messages and reports are filed under the subagent at either end, and a failed delivery is an error entry. A message with no subagent at either end (main to an unknown id) is not logged.

The log is not persisted; the transcripts are. A restored agent starts with a single "restored" entry.

Reports and messages (`AgentMessageComponent`): the bus writes `Agent "<id>" finished:` / `Message from agent "<id>":` text (`agent-envelope.ts` now owns that format and its parser). The UI recognises it in the one `user` case of `addMessageToChat` and draws `◀ report from <id>` / `◀ message from <id>` on the custom-message background; reports longer than 12 lines collapse and expand with the tool-output key. The transcript is unchanged (still an ordinary user message), so the model sees the same text, and a person who types the same words gets the same styling and nothing more. Envelopes are kept out of the up-arrow history.

Found while testing: at a very narrow width a single long hint overflowed, because hints were wrapped between items but never cut; fixed in `wrapHints`.

Not done: mouse support and a persisted log. The unread marker came with phase 5 (7f).

## 7f. Phase 5 notes (as built)

One API, three ways in. `AgentsApi` (`agents-api.ts`) is the main agent's view of its subagents as plain data: `list`, `get`, `spawn`, `send`, `wait`, `interrupt`, `kill`, `revive`, `messages`, `activity`, `onChange`. Everything runs as `main`.
- Extensions: `ctx.agents`, plus `ctx.ui.focusAgent(id)` in the interactive UI (rejects in RPC and print modes). With agents off, `ctx.agents` is a disabled API: reads are empty, changes reject with the setting to turn on.
- RPC: `agents_list`, `agent_spawn`, `agent_send`, `agent_interrupt`, `agent_kill`, `agent_revive`, `agent_get_messages`, `agents_activity`, and `agent_event` lines on stdout (`rpc-agents.ts`, matching `RpcClient` methods).
- SDK: `getAgentsApi(session)`, exported from the package. Chosen over a `runtime.agents` field so `agent-session-runtime.ts` stays untouched.

`session-hosts.ts` holds the session-to-host map as a leaf module, so `agent-session.ts` and the extension runner can reach the API without importing the code that builds hosts.

`wait(id)` exists for tools that block on their agents. Problem: `spawn` reports asynchronously, so a tool that spawns, waits and returns the report would deliver it twice. Trace: the tool result carries the report, and the host also sends `Agent "x" finished:` to main, which, since main is still running the tool call, is steered in at the next step boundary. Solution: while anyone waits for an agent, a finished run's report goes to the waiters instead of the parent; the activity log records it as `report (to a waiting caller)`. Outcomes are tagged (`finished`, `failed`, `interrupted`, `killed`, `released`). A kill detaches the session before aborting it, so a waiter sees `killed`, not `interrupted`. A wait ended by its signal rejects and the report goes to main as before, so a report always reaches someone. Not offered over RPC: `RpcClient` times requests out after 30 s, and an open request holds off a requested shutdown.

Example port: `examples/extensions/steerable-subagent/` is the `subagent` tool (single, parallel, chain with `{previous}`) on `ctx.agents.spawn` + `wait`, plus `/steer <id>` through `ctx.ui.focusAgent`. Esc on main kills the agents still being waited for (revivable). `examples/extensions/subagent` stays as it is (O4): it works without `agents.enabled`, and replacing it would conflict with upstream. Tested end to end on the faux provider, including a message that steers a child mid-run so that the tool returns the corrected report.

Found while porting: two concurrent `spawn`s with the same name got the same id. The id was allocated before `await createChildSession` and registered after it, so the second registration replaced the first. The `task` tool spawns one at a time, which hid it. `AgentsHost` now reserves the id across the await. Also fixed a flaky ordering in `list()` for agents created in the same millisecond.

Unread reports: a report for main that arrives while the view is on a subagent counts as unread. The hub row shows `✉N` and the agents line names the senders. Returning to main clears the count.

Not done: `agents.*` in the `/settings` menu.

## 7g. Print mode waits for its agents (as built)

Problem: `pi -p "delegate this"` ended when main's first run ended. Trace: main calls `task`, the tool returns `Spawned 1 agent`, main replies "spawned it", `prompt()` resolves, print mode prints "spawned it", disposes the session, and the scout is killed mid-run. With several `-p` messages there was a second failure: a report that arrives between two messages starts a main run, and the next `prompt()` (no streaming behaviour) rejects.

Solution: after each prompt, print mode calls `waitForAgentsToSettle(session)` (`settle-agents.ts`). It loops `session.waitForIdle()` and `host.whenQuiet()` until both hold at once, because a report wakes main, and main's new run may spawn more agents. `AgentsHost.whenQuiet()` resolves when no agent (main included) is running and no report is in flight. The in-flight count covers the delivery retries. The quiet check is deferred by a microtask: a child's status turns idle in the same event dispatch that, through a later listener, starts its report, so an immediate check would see nothing in flight and resolve too early. Text mode then prints main's answer to the reports.

With agents off, print mode is unchanged: the helper returns at once (upstream's `print-mode.test.ts` drives it with a stub session that has no `waitForIdle`). Not changed: interactive and RPC modes, which stay up anyway. A subagent that never finishes keeps `-p` running, like a main run that never finishes would.

## 7h. Settings menu (as built)

`/settings` → Subagents is a submenu, built like the Warnings one, with Enabled, Park idle agents after (never, 1 min, 5 min, 15 min, 1 hour), Concurrent runs (1, 2, 4, 8) and Spawn depth (1, 2, 3). A value set in `settings.json` that is not a menu choice stays in the cycle. Changes go to the global settings through `SettingsManager.setAgentsSetting`. `allowedModels` is a list and stays in `settings.json`.

Live effect: park time, depth and `allowedModels` were already read on every use. `maxConcurrency` was read once, when the host was built, so `Semaphore` gained `setLimit` and the host re-reads the setting before each acquire and after each release. A higher limit starts queued agents at once; a lower one lets running agents finish. `enabled` decides whether a session gets an agents host at all, so it applies to the next session; the menu text says so.

## 7i. Phase 0: the pis rename and the `.pi` base layer (as built)

Branding is the upstream mechanism: `piConfig` in `packages/coding-agent/package.json` sets `name: "pis"` and `configDir: ".pis"`, so the command, title, `PIS_*` env vars and `~/.pis/agent` all follow from `APP_NAME` and `CONFIG_DIR_NAME`. The npm package name stays `@earendil-works/pi-coding-agent` to keep upstream merges cheap. The bin is `pis`.

New: `piConfig.baseConfigDir: ".pi"`, a config directory read under `configDir` and never written. `config.ts` exposes it as `BASE_CONFIG_DIR_NAME`, plus `getBaseAgentDir`, `getAgentDirLayers`, `getProjectConfigDirs`, `getBaseLayerPath` and `getBaseSessionsDir`. Each consumer then applies one of three rules, chosen by what it stores (user guide: [config.md](./config.md)):

- Merge, `.pis` winning: `settings.json` (per key, through `SettingsStorage.readBase`), `keybindings.json` (per action), `trust.json` (per folder), auto-discovered resources and agent definitions (per name).
- Copy on first use: `auth.json`, `mcp-auth.json` (seeded in `FileAuthStorageBackend.ensureFileExists`) and `mcp.json` (seeded in `editMcpServers`). Credentials are a single document with rotation and logout; a per-key merge would make a logout of a pi credential impossible.
- Read fallback: `models.json`, the global `AGENTS.md`, `SYSTEM.md`, installed npm and git packages (loading only; installs and updates target `.pis`).
- Sessions: listed from both; opening one of pi's forks it into `.pis` (`SessionManager.open`, `continueRecent`), so a pi transcript is never appended to.

Why the merge stays write-safe: `SettingsManager` saves only the keys modified in the session, merged into the file on disk, so pi's values are visible in memory but are never copied into `.pis` unless changed. Relative resource paths in pi's settings are made absolute against pi's directory when loaded, since merged into pis's scope they would otherwise resolve against `.pis`.

Isolation: only the default agent dir has a base layer. An explicit `agentDir` (SDK, tests) has none, and so does `PIS_CODING_AGENT_DIR` set alone; set `PI_CODING_AGENT_DIR` with it to pair the two. Found when a session-discovery test that set only the pis variable listed the developer's real pi sessions.

Also: the startup update notice is off for pis (pi's npm releases are not its updates), and user-facing strings that hardcoded `pi` or `.pi/` now use `APP_NAME` and `CONFIG_DIR_NAME`.

Tests: `test/suite/pis/base-layer.test.ts` covers every rule above with both env vars pointed at temp dirs. Upstream tests that hardcoded the `pi` name or a `.pi` project dir now use `APP_NAME` and `CONFIG_DIR_NAME`. Two official-only behaviours are skipped for rebrands: first-time setup and presenting pi.dev's OAuth client documents. The full coding-agent suite has no failures beyond the Windows-only ones it had before.

Not covered: the standalone SDK discovery helpers (`discoverAndLoadExtensions`, `loadSkills` and `loadPromptTemplates` with `includeDefaults`) read only pis's directories; the CLI does not use them. A pi resource cannot be removed from pis except by overriding it in pis's files.

## 7j. Phase 5.5: usage metrics, bulk kill and tool catch-up (as built)

- Per-agent usage (`AgentUsage`: `cost`, `tokens`, `requests`, `toolCalls`, plus optional `context`: `tokens`, `contextWindow`, `percent`) lives on `AgentRef`, updated incrementally in `AgentRegistry.syncSessionStatus` on assistant/toolResult `message_end` and top-level `tool_execution_start`, and seeded from `meta.json` on `restorePersisted()`. Because revive opens a transcript without re-emitting `message_end`, cumulative totals never double-count across park/revive or restart.
- `AgentsHost` persists `usage` to `meta.json` once per completed assistant request and on `idle`/`parked`/`aborted` transitions.
- Surfaced as plain data on `RosterRow`, `AgentSummary` (`ctx.agents`, `getAgentsApi`, RPC `agents_list`/`agent_event`), a compact cost/tokens column in the Hub roster (shown once any agent has spend), and `usage` + `context` lines in the Hub details inspector (`D`).
- Bulk kill: `AgentLifecycle.killAll()`, `AgentsHost.killAll()`, `ctx.agents.killAll()`, RPC `agents_kill_all` / `RpcClient.killAllAgents()`, and `/agents kill all` stop every non-aborted subagent in one call and skip already-aborted agents (never touching `main`).
- Mid-run tool-call catch-up: `catchUpWithRunningSession()` creates pending `ToolExecutionComponent`s for tool calls inside a streaming partial assistant message and marks every tool call in `agent.state.pendingToolCalls` with `setArgsComplete()` + `markExecutionStarted()` (creating its component from `session.messages` if absent), so focusing an agent mid-tool shows the active card immediately and updates it in place on completion.

## 7k. Phase 6: worktree isolation, subagent capabilities, RPC agents and UI extras (as built)

- **6a — Git worktree isolation (`agent-worktree.ts`):** `task` items, `SpawnSpec`, and agent definition frontmatter accept `isolation: "worktree"`. `createAgentWorktree` creates a dedicated `pis/agent/<id>` branch and checkout under `<agentsRoot>/<id>/worktree` (or a temp dir for `--no-session`), preserving the caller's relative subdirectory as the child `cwd`. Failed spawns roll back the created worktree and branch. Finished runs inspect commits ahead and uncommitted changes and append `[worktree <branch> at <path>: ...]` to the report. Metadata persists in `meta.json`; revive runs `ensureAgentWorktree` (re-attaching from the branch if the checkout directory was deleted). `AgentsHost.release(id)` and non-persistent `dispose()` remove clean owned worktrees without deleting dirty checkouts or branches that have commits unless explicitly forced.
- **6b — Subagent capabilities:**
  - Skills and MCP opt-in: `agents.subagentSkills` / `agents.subagentMcp` settings (also in `/settings` → Subagents), definition frontmatter `skills:` / `mcp:` (`true`, `false`, or allowlists), and `SpawnSpec` overrides. When skills are enabled, `child-session-factory.ts` sets `noSkills: false` (and filters via `skillsOverride` for allowlists). When MCP is enabled, the child gets isolated inline `codemode`, `tool-search`, and `mcp` extensions (filtering `loadMcpConfig` for server allowlists), binds them via `bindExtensions({ mode: "print" })`, and emits `session_shutdown` on dispose so stdio MCP servers do not leak.
  - Sibling discovery: `list_agents` (`createListAgentsTool` in `agent-tools.ts`) is provided to main and every subagent, listing `all`, `siblings`, or `children` with relation, status, activity, worktree branch, and output path.
  - `<id>.md` output artifacts: `AgentStore.writeOutput(id, body)` writes each finished/failed subagent's report to `<agentsRoot>/<id>.md` and records `outputFile` in `meta.json`, `AgentSummary`, `RosterRow`, and the Hub details inspector.
- **6c — RPC-backed subprocess/remote agents (`rpc-agent-session.ts`):** `RpcAgentSession` implements `AgentSessionHandle` over `RpcAgentTransport`, with `SubprocessRpcTransport` speaking JSONL RPC to a child `pis --mode rpc` process or custom command prefix (`agents.rpcCommand`, e.g. SSH). Selected per task (`runtime: "rpc"`), per definition (`runtime: rpc`), or globally via `agents.defaultRuntime`, and persisted in `meta.json` for revive. `prompt()` fires `preflightResult` on acceptance and awaits `agent_settled` when `disposition === "started"` so concurrency slots and message bus delivery match in-process sessions.
- **6d — UI extras:**
  - Mouse click-to-focus: `formatAgentsLineWithTargets` + `hitTestAgentsLine` (`agents-line.ts`) compute exact cell-column regions for agent pills, hub, next, main, unread banner, and interrupt; `FooterComponent.handleMouse` routes row-0 left clicks. `AgentHubComponent.handleMouse` supports clicking roster rows, activity entries, `[Agents]` / `[Activity]` tabs, scroll markers, and mouse wheel scrolling.
  - Persisted activity log: `AgentsHost` appends entries to `<agentsRoot>/activity.jsonl` via `AgentStore.appendActivity` and hydrates `AgentActivityLog` on `restorePersisted()` (compacting oversized logs).
  - `advisor` agent rows: `AgentKind` includes `"advisor"`. Advisors can be registered via `AgentsHost.registerAdvisor` / `ctx.agents.registerAdvisor` or discovered from `<agentsRoot>/__advisor*.jsonl`. They are excluded from broadcasts, refuse messaging/focus/kill/revive, render in the Hub with `◆` and read-only details, and have readable transcripts via `ctx.agents.messages(id)`.

## 8. Risks

- `interactive-mode.ts` is 7.3k lines with session binding spread across it (`renderInitialMessages`, `rebuildChatFromMessages`, footer, editor handlers, extension UI context). Focus must retarget all of them. Mitigation: introduce one `ViewTarget` indirection first (phase 3a), refactor with no behavior change, then add focus.
- Event dedupe between rebuild and live subscribe (see 6.5).
- Revive races: park vs message vs kill. Mitigation: generation guards and coalesced `ensureLive`, ported tests.
- Cost/context blowup from many concurrent children: concurrency cap and usage shown in the roster.
- Upstream drift: pis tracks `upstream/main`. Keep new code under `core/agents/` and `modes/interactive/agents/` with thin hook points in existing files to keep rebases cheap.
- Security: children inherit parent tools and cwd. Default child tool set honors agent definition `tools`; project-trust rules (`core/project-trust.ts`) must apply to project-level agent definitions.

## 9. Manual QA script (phase 4)

1. `pis`, ask it to spawn two scouts on a large repo. Hub shows two `running` rows.
2. Alt+A, select one, Enter. Transcript swaps; footer shows the agent name.
3. Type a redirect. It appears in the child's transcript and the child changes course.
4. Esc on empty editor returns to main with no duplicated or missing messages.
5. `x` kills one; row shows `aborted`. `r` revives; full history intact.
6. Wait past idle TTL; row becomes `parked`; message it; it revives.
7. Quit, resume the session; Hub lists the persisted agents as parked.

## 10. Open questions

- O1. Resolved: both. pis has its own `~/.pis` and `.pis`, and reads pi's `~/.pi` and `.pi` underneath without writing them (7i).
- O2. Resolved: public repo `sauftot/pis` on GitHub.
- O3. Resolved: in-process children for v1 (D1).
- O4. Resolved: `task` coexists with the example `subagent` extension; neither replaces the other.
- O5. Resolved: both MIT. Add omp's copyright line to pis's LICENSE if any code is copied verbatim.
