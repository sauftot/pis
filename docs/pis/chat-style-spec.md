# pis: summary chat style for the main chat (spec)

Goal: the main chat reads like Antigravity CLI's default view. Consecutive tool calls of the same kind aggregate into one summary line (`Ran 8 commands`, `Edited 2 files`, `Ran 2 commands`), thinking blocks are never output in the chat (only messages to the user appear between tool summaries), and the assistant's prose stays fully visible. Subagent chats keep today's explicit tool rows.

Status: implemented (steps 1 to 7), updated per spec change (thinking omitted in `medium`, consecutive-kind run aggregation). Not covered here: Antigravity's approval prompts and diff panels (pis keeps its auto mode and asks for no confirmation).

## 1. Problem

Today every tool call is its own boxed row. A turn that reads three files, edits one and runs two commands puts about 40 lines between the user's question and the answer, most of it output the user does not act on. The codemode tool is worse: its row shows the whole script, the nested-call list and the output.

Concrete trace of one pis turn today (`ToolExecutionComponent`, `components/tool-execution.ts`):

```
> Rename greet to welcome in demo.py

 Planning to review the file...                  <- thinking block, italic markdown
 read demo.py                                    <- boxed row, background color
 edit demo.py                                    <- boxed row, diff
   - def greet(name):  + def welcome(name):
 $ git status                                    <- boxed row
   On branch main ... (5 lines of output, "ctrl+o to expand")
 Done. I renamed ...                             <- the part the user wants
```

## 2. Research: what Antigravity CLI does

Sources, all fetched from antigravity.google (screenshots are the docs' own; not copied into this repo):

- Execution modes: https://antigravity.google/docs/cli/modes/ (screenshots `/assets/image/docs/cli/modes-accept-edits-status.png`, `modes-auto-status.png`, `modes-edit-file-preview.png`)
- Settings reference (`verbosity`): https://antigravity.google/docs/cli/reference/
- Tips and keybindings: https://antigravity.google/docs/cli/using/
- Changelog (medium verbosity, Thought headers, timers): https://antigravity.google/docs/changelog/
- Subagents in the CLI: https://antigravity.google/docs/cli/commands/agents/

What the screenshots and docs show (observed):

1. **A `verbosity` setting with three levels.** `high`: every tool call, command and thought in full. `medium`: groups related tool calls and thoughts into summaries, keeps commands and responses visible. `low`: only responses, tool activity collapsed into a token usage summary. `medium` has been the default since v1.3.0. The style you like is `medium`.
2. **Grouped summary lines.** From `modes-auto-status.png`, one turn renders as:

   ```
   ● Explored 1 file (demo.py)
   ● Edited 1 file (demo.py)
   ● Ran 2 commands (git status · git log -n 3) (ctrl+o to expand)

     Updated greet in demo.py to return 'Welcome, ' + name + '!'.
     ### Verification ...
   ```

   A colored `●` bullet, a bold verb in the accent color, the targets in parentheses (file names, command text), muted. One line per category. The `(ctrl+o to expand)` hint is on the last line only. In flight, a call shows as `● Edit(path)` with an orange bullet; finished is green.
3. **Expanding.** Ctrl+O expands or collapses tool detail. The expanded group keeps the header colors, shows failed runs with red status markers, and indents the calls behind a `│` gutter (changelog 1.5.x). In alt-screen mode a click expands one item (a group, a thought, multi-line command output) and hover highlights it.
4. **Thoughts.** A collapsed block with the header `Thought for <duration>`. When the response starts, only the header remains, followed by a blank line, then the response. The duration counts thinking time only. While running, the status line above the prompt shows `Thinking... 12s` and `Running command... 18s`, timed per phase and per tool.
5. **Prompt echo.** The user's prompt is a bold accent line `> text` with a rule above it. pis keeps its own user message block; this is not in scope.
6. **Subagents.** Listed in a separate `/agents` panel as `▸ Subagents (1 running, 2 done)`. Consecutive parallel launches collapse into one row. The detail view shows the subagent's full thoughts and tool calls.

Inferred, not shown in a screenshot: the exact wording of in-flight verbs, how a group is split when prose appears between calls, and what an error looks like in the collapsed view. Section 5 decides these for pis.

## 3. What pis has today (checked in the code)

- Tool rows are `ToolExecutionComponent` instances, siblings of `AssistantMessageComponent` in `chatContainer`. They are created at four sites in `interactive-mode.ts`: `message_update` (~3822), `tool_execution_start` (~3901), `renderSessionItems` (~4375), `addPendingToolComponent` (~5636). Each repeats the same constructor arguments.
- `AssistantMessageComponent` renders text and thinking only; it renders zero lines for a message that only has tool calls.
- Nested codemode calls (`parentToolCallId`) never get their own row (`tool_execution_start` returns early). The codemode row lists them from `details.calls` (`extensions/codemode/renderer.ts`).
- `app.tools.expand` (Ctrl+O) toggles `toolOutputExpanded` and calls `setExpanded` on every expandable chat child (`setToolsExpanded`, ~4945).
- Thinking: `hideThinkingBlock` setting plus `hiddenThinkingLabel`. A hidden run renders one italic label line and a click toggles it (`thinkingVisibilityOverrides`). No duration is stored.
- The same chat container shows the main agent or a focused subagent. `AgentFocusController` calls `retargetView()`, which runs `renderCurrentSessionState()`, resubscribes and calls `catchUpWithRunningSession()`.

## 4. Decisions

**D1. A `chatVerbosity` setting with `high | medium`, default `medium`.** `high` is today's rendering, unchanged. `medium` is the new style. Antigravity's `low` is left out: it is a third renderer for a style nobody asked for; it can be added later without changing the design.

**D2. The main chat uses the setting; a focused subagent always uses `high`.** The effective level is computed from `agentFocus.focusedId`: `undefined` gives the setting, anything else gives `high`. `retargetView()` already rebuilds the transcript, so components pick up the right level when they are created. Why: you asked for subagent chats to stay explicit, and a subagent view exists to inspect what it did.

**D3. Grouping lives in one new component, not in `ToolExecutionComponent`.** Problem: a summary line spans several tool calls, and the tool rows are separate siblings. Solution: a `ToolGroupComponent` owns the member `ToolExecutionComponent`s. Members still receive args, partial results, timers and errors exactly as today, so renderers, extensions' `renderCall`/`renderResult` and tests do not change. The group decides what to draw: a summary, or the members behind a gutter. Collapsed members are not rendered, so they cost no layout work.

**D4. One factory for tool components.** The four creation sites collapse into `createToolComponent(toolName, toolCallId, args)`. In `high` it adds the component to `chatContainer` as today. In `medium` it adds it to the open group (D5). This is required, not optional: without it the grouping rule would be written four times.

**D5. Group boundary is stateless.** A new tool component joins the last visible child of `chatContainer` if that child is a `ToolGroupComponent`; otherwise it starts a new group. "Visible" skips an `AssistantMessageComponent` with no visible user-facing content (new method `hasVisibleContent()`), including thinking-only turns because thinking is omitted in `medium`. Example, three turns:

```
A1 text "Let me look"        -> shown
  read, grep                 -> group G1
A2 thinking + only tool calls -> invisible, skipped
  edit                       -> joins G1
A3 text "Now test"           -> shown, closes G1
  bash                       -> group G2
```

No `openGroup` field means no state to reset on rebuild, compaction or retarget.

## 5. Spec

### 5.1 Classification (`modes/interactive/components/tool-activity.ts`, pure functions)

A tagged union `ToolActivity = { kind: "explore"|"edit"|"run"|"delegate"|"other"; target: string; status: "running"|"ok"|"error"; error?: string }`, produced from one call's name, args and status.

| Tool | kind | target |
|---|---|---|
| `read`, `ls` | explore (file) | path relative to cwd |
| `grep`, `find` | explore (search) | pattern |
| `edit`, `write` | edit | path relative to cwd |
| `bash`, `powershell` | run | first line of the command |
| `task`, `message_agent`, `list_agents` | delegate | agent or task name |
| anything else (MCP, extension tools) | other | tool name |
| `codemode` | expands to the activities of its nested calls | see below |

**Codemode.** The group does not show the script. It reads `details.calls` and classifies each nested call by name, so `read` inside a script counts as Explored. A script with no nested calls is one `run` activity with target `script`. The script's own state is added as a `run` activity `script` when no nested call carries it: running after all its nested calls finished, or failed (with the script's error) while every nested call succeeded. Required change: `CodemodeNestedCall` (`extensions/codemode/tool.ts`) gets a `target?: string` computed from the full arguments when the call is recorded. The existing `args` field is compact JSON truncated for display and cannot be parsed reliably.

### 5.2 Summary lines (`ToolGroupComponent`, collapsed)

One line per **consecutive run of the same kind**, in chronological order. Consecutive calls of the same kind aggregate into one line, even across thinking-only turns; switching to another kind starts a new line (so 8 commands, then 2 edits, then 2 commands render as `Ran 8 commands`, `Edited 2 files`, `Ran 2 commands`). Within a run, files (explore-file and edit) count once per distinct path: a file read twice consecutively is `1 file`, running while any of its calls runs, failed if any of its calls failed. Searches, commands, tasks and tools count calls.

| kind | running | done | detail in parentheses |
|---|---|---|---|
| explore | Exploring | Explored | `N files`, `M searches` (joined with `, `), then up to 3 targets joined with ` · `, then `+K` |
| edit | Editing | Edited | `N files`, up to 3 file names |
| run | Running | Ran | `N commands`, up to 3 command first lines |
| delegate | Delegating | Delegated | `N tasks`, up to 3 names |
| other | Calling | Called | `N tools`, up to 3 tool names |

- Line layout: `● ` + bold verb in `toolTitle` + ` ` + detail in `muted`. Target text is truncated first; the verb and counts always survive (`truncateToWidth`).
- Bullet color: `warning` while any activity of that kind runs, `error` if any failed, otherwise `success`. These are existing theme tokens; no new tokens.
- The `(ctrl+o to expand)` hint (`keyHint("app.tools.expand", ...)`, never a hardcoded key) goes on the last summary line only.
- **Errors stay visible.** Problem: a failed command hidden in a summary is easy to miss. Solution: the kind's line gets `, N failed` and the first line of the first error is printed under the summary in `error`, one line, truncated. This is a pis decision; Antigravity's collapsed view only turns the marker red.
- No blank line between summary lines. One blank line before the group and one after (the same `Spacer(1)` rule the rows use).

### 5.3 Expanded group

Same summary lines, then every member in call order behind a `│ ` gutter (dim) placed under the summary bullets (after `outputPad` columns), rendered by its own `ToolExecutionComponent` at `width - outputPad - 2`. Members are set `expanded` too, so Ctrl+O in `medium` shows what Ctrl+O shows in `high`. One level, no second keypress. Header hint becomes `(ctrl+o to collapse)` on the same line, so the layout does not jump (the same bug Antigravity fixed in 1.5.x).

`ToolGroupComponent.setExpanded()` makes it work with the existing global toggle through `isExpandable`. A `MouseRegion` on the summary lines toggles that group alone, like the thinking click in `AssistantMessageComponent`.

### 5.4 Thinking

In `medium`, thinking blocks are **never** output in the chat transcript — no thinking text, no `Thinking...` hidden label, and no `Thought for Ns` header, regardless of `hideThinkingBlock` or Ctrl+O. Only user-facing assistant messages (text and truncation/abort/error notices) render, so thinking-only tool turns never break consecutive tool call aggregation. Implementation: `AssistantMessageComponent` gets a `thinkingStyle: "full" | "omit"` option; `"medium"` passes `"omit"`, while `"high"` and focused subagent chats pass `"full"` (preserving `hideThinkingBlock` and click-to-toggle).

### 5.5 What stays fully visible in `medium`

Assistant prose, user messages, errors from the model (`Operation aborted`, truncation notices), compaction and branch summaries, agent report cards, extension custom messages and `!` user bash output (`BashExecutionComponent`, the user's own command). Only model-issued tool calls and thinking are summarized.

Known edge: a tool result with an image (a screenshot tool) is hidden inside the group until expanded. Accepted for v1.

### 5.6 Working indicator (small, optional last step)

Antigravity times phases separately. pis shows `Working` plus a spinner. In `medium`, set the message to `Thinking... 12s` while the streaming message ends in a thinking block and to `Running <verb>... 18s` while a tool runs, through the existing `activeStatusIndicator.setMessage`. Extension `setWorkingMessage` overrides keep priority.

As built (`components/working-phase.ts`): the label follows the call's activity kind, `Exploring`, `Editing`, `Running command`, `Running script` (codemode), `Delegating`, `Calling <tool>`. A running tool call wins over thinking, the call started last wins over earlier ones, and nested codemode calls are timed too, so a script reading files shows `Exploring... 2s`. One 500 ms timer runs only while a phase is timed; the message string is rebuilt only when the phase or its second changes.

### 5.7 Settings, keys, docs

- `chatVerbosity` in `core/settings-schema.ts` and `settings-defaults.ts`; getter and setter in `SettingsManager`; an item in the `/settings` selector (`"high"`, `"medium"`), described the way Antigravity describes its levels; row in `docs/settings.md`.
- Changing it at runtime rebuilds the transcript with `renderCurrentSessionState()` followed by `catchUpWithRunningSession()`, exactly as `retargetView()` does, so a tool call in flight keeps updating (the cases in regression tests 4167 and 8611).
- No new keybinding. `app.tools.expand` stays the only key.
- `--verbose` is about startup output (`getStartupExpansionState`) and is unchanged.
- Print, JSON and RPC modes do not use these components and are unchanged.

## 6. Out of scope

- Approval prompts, diff review panels, execution modes (pis runs in auto mode and asks for nothing).
- Antigravity's `low` level, prompt-box chrome (rules, `? for shortcuts`), the `> text` prompt echo, `/diff`.
- Diff stat (`+3 -1`) on the Edited line; add later from the edit tool's details.

## 7. Tests

Follow `test/tool-execution-component.test.ts` and `test/codemode-renderer.test.ts`; the interactive suite uses `test/suite/harness.ts` with the faux provider.

- `tool-activity.test.ts`: classification table, codemode expansion, script with no nested calls, unknown tool, error status.
- `tool-group.test.ts`: summary text for each kind and tense, consecutive-kind run aggregation (e.g. `Ran 8 commands` / `Edited 2 files` / `Ran 2 commands`), truncation at narrow widths keeps verb and count, hint on the last line only, red bullet and error line, expanded gutter layout, `setExpanded`, click toggle.
- Grouping rule: the three-turn example in D5, group closed by visible text, not closed by an invisible or thinking-only assistant message (regardless of `hideThinkingBlock`), rebuild from a session file gives the same groups as live streaming.
- Focus: focusing a subagent renders `high` rows; returning to main renders groups again.
- `AssistantMessageComponent`: `omit` thinking style never outputs thinking (with `hideThinkingBlock` true or false), keeps user-facing text and error notices, and `hasVisibleContent()` returns `false` for thinking-only messages.
- Regression: toggling `chatVerbosity` with a pending tool call keeps that call updating.
- Existing `high` tests must pass unchanged. That is the check that D3 left `ToolExecutionComponent` alone.

## 8. Build order

1. `tool-activity.ts` and its tests (pure, no UI).
2. `CodemodeNestedCall.target`.
3. `ToolGroupComponent` and tests; `hasVisibleContent()` on `AssistantMessageComponent`.
4. `createToolComponent` factory replacing the four sites, with the effective-level rule (D2, D4, D5).
5. `chatVerbosity` setting, `/settings` item, runtime rebuild, docs, `CHANGELOG.md` entry under `## [Unreleased]`.
6. Thinking summary line (5.4).
7. Working indicator phases (5.6).

Steps 1 to 5 are the feature. 6 and 7 can ship separately.
