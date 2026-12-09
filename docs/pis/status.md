# pis status

Branch `pis/main` (fork of `earendil-works/pi`). Core agent hub, steering, Phase 5.5 hardening, and all of Phase 6 (6a–6d) are implemented. Full spec and as-built notes: [agent-hub-spec.md](./agent-hub-spec.md).

## Done

- **Phase 0:** `pis` rename, `pis` binary, `.pis` config layered read-only over `.pi` ([config.md](./config.md)).
- **Phase 1:** Agent registry, lifecycle manager (park/revive/kill/tombstone), message bus.
- **Phase 2:** `AgentsHost`, `task` and `message_agent` tools, per-call model selection (`agents.allowedModels`), trust-gated agent definitions, session persistence, concurrency and depth limits.
- **Phase 3:** Focus controller, live view retargeting in `InteractiveMode`, hotkeys, footer agents line, `/agents` commands.
- **Phase 4:** Agent Hub overlay (tree/flat, filter, details inspector, inline actions, bounded activity log), styled report/message cards, unread report indicators.
- **Phase 5 + follow-ups:** `AgentsApi` (`ctx.agents`, `ctx.ui.focusAgent`), `wait()` single-delivery semantics, RPC `agent_*` commands and `agent_event`, SDK `getAgentsApi(session)`, `steerable-subagent` example, print-mode settle wait, `/settings` -> Subagents submenu.
- **Phase 5.5:** Per-agent usage/cost/context tracking persisted in `meta.json` and shown in Hub roster/details, `AgentsApi` and RPC; `/agents kill all` (`killAll` / `agents_kill_all`); mid-run tool-call catch-up on agent focus.
- **Phase 6a — Git worktree isolation:** Optional `isolation: "worktree"` per task, per agent definition, or via `ctx.agents.spawn`, creating dedicated `pis/agent/<id>` branches and worktree checkouts, appending worktree change summaries to reports, persisting metadata for revive (re-attaching from the branch if needed), rolling back on failed spawn, and safely cleaning up on `release` / non-persistent `dispose`.
- **Phase 6b — Subagent capabilities:** Optional skills and isolated built-in MCP access (`agents.subagentSkills`, `agents.subagentMcp`, frontmatter `skills:` / `mcp:` booleans or allowlists, and `/settings` toggles), `list_agents` sibling/peer discovery tool, and `<id>.md` markdown output artifacts written on run completion.
- **Phase 6c — RPC-backed subprocess/remote agents:** `RpcAgentSession` + `SubprocessRpcTransport` / `RpcAgentTransport` implementing `AgentSessionHandle` for `runtime: "rpc"` (per task, per definition, or `agents.defaultRuntime` / `agents.rpcCommand`).
- **Phase 6d — UI extras:** Mouse click-to-focus on the footer agents line and inside the Agent Hub (rows, tabs, activity entries, wheel scroll), persisted activity log (`activity.jsonl`), and read-only `advisor` agent rows (registered via `AgentsApi`/`AgentsHost` or discovered from `__advisor*.jsonl`).
- **Summary chat style:** `chatVerbosity` setting (default `medium`): consecutive tool calls of the main chat collapse into grouped summary lines (`ToolGroupComponent`, expandable with Ctrl+O or a click), thinking into one `Thought for 4s` line, and the working indicator names the phase (`Thinking... 12s`, `Running command... 18s`); focused subagent chats stay explicit (`high`). Spec: [chat-style-spec.md](./chat-style-spec.md).

## Outstanding

- **Summary chat style carry-over:** Persist the thinking duration, so a transcript loaded from disk shows `Thought for 4s` instead of `Thought` (needs a pi-ai type change).
- **Manual QA:** Real-terminal run of the QA script in [agent-hub-spec.md](./agent-hub-spec.md#9-manual-qa-script-phase-4) (automated UI suite verifies on `xterm-headless`).
- **Fork hygiene:** Root `README.md` still describes upstream `pi` rather than `pis`.
