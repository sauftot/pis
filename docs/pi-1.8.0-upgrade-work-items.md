# Pi 1.5.2 -> 1.8.0 upgrade: breaking-change work items

Merged upstream `v1.8.0` (earendil-works/pi) into pis. Source: "Breaking Changes" sections of the upstream package changelogs for 1.6.0, 1.6.1, 1.7.0, 1.8.0. Status: `[ ]` open, `[x]` checked and nothing to do.

## coding-agent

- [ ] **SessionManager.open(path) without sessionDir** (1.8.0). New sessions (`/new`, `/fork`, `/clone`) now go to the default dir of the session's cwd, not the opened file's folder. `usesDefaultSessionDir()` now means "no custom dir given". Pis-specific: review `src/core/agents/child-session-factory.ts:92` (`SessionManager.open(sessionFile)` for child agents) and `src/core/agents/agents-api.ts:244`; pass the file's folder as `sessionDir` if children must stay in their folder. Also check the pis base/layered sessions logic (`getBaseSessionDirPath`, `forkFrom` in `continueRecent`) against upstream's new `sessionDir` handling in `session-manager.ts`.
- [ ] **getShellConfig() commandTransport "env"** (1.8.0). On Windows Git Bash the command goes in env var `SHELL_COMMAND_ENV_VAR`, not in `args`. Callers in pis: `core/tools/bash.ts`, `core/resolve-config-value.ts` (merged from upstream, should already handle it). Check pis-specific shell spawns in apps/ and extensions.
- [ ] **OpenRouter image API rename** (1.8.0, also ai). `openrouter-images` is now `openrouter-chat-images`; `openrouter-images` means `POST /images`. Check `src/core/remote-catalog-provider.ts` and any `models.json` in pis config using `"api": "openrouter-images"`.
- [ ] **Install telemetry removed** (1.7.0). `enableInstallTelemetry`, `get/setEnableInstallTelemetry()`, `PI_TELEMETRY` are gone. No pis usage found; check user settings.json files.
- [ ] **showCacheMissNotices replaced by `notices.*`** (1.6.1). `getShowCacheMissNotices()`/`setShowCacheMissNotices()` removed. Settings selector merge: pis `agents` menu now sits beside upstream `notices`. Verify `/settings` shows both and that `settings-schema.ts`/`settings-manager.ts` have no leftover `showCacheMissNotices` use.
- [ ] **Component.render() returns readonly string[]** (1.6.0, also tui). Components must not mutate render output (including `super.render()` in `Container` subclasses). `tsc` passes, but in-place mutation of a returned array is not always a type error. Audit `super.render(` callers: `apps/p2/src/tui/components/{messages,tool-execution,status}.ts`, and in coding-agent `status-indicator.ts`, `oauth-selector.ts`, `radius-login-selector.ts`, `tool-execution.ts`, `assistant-message.ts` (pis-added components in particular).

## durable / chord (used by apps/p3, apps/p4)

- [ ] **FileSystem.flushDir(path, context)** required (durable 1.8.0). Implement on every custom `FileSystem`. Check `apps/p3/src/files.ts`, `apps/p4/src/files.ts`, `apps/p3/plugins/backup/*`.
- [ ] **Indexed strings stored as plain text** (durable 1.8.0). Hand-written queries use `kind = 'pi.tool'`; storage migrates on open; kinds/keys/request IDs with lone surrogates or NUL are now refused.
- [ ] **Tagged tool parks** (durable 1.6.1): `{ kind: "sleep", ... }` / `{ kind: "wait", ... }` instead of `{ sleep: {...} }`. Check `apps/p3/plugins/terminals/worker.ts`, `apps/p4/plugins/**` (codemode, runner, things, cmbench), `apps/p4/docs`.
- [ ] **Tagged Wrap, onYield, beforeCompact results, SignalState, CommitResult**; `Conversation.submit(tx, draft)` renamed `admit` (durable 1.6.1). Check `apps/p2/docs/plugin-hooks.md` and p3/p4 plugins using these hooks.
- [ ] Review the remaining Breaking Changes of durable 1.6.0 and of chord 1.6.0-1.8.0 (large, see `packages/chord/CHANGELOG.md`, `packages/durable/CHANGELOG.md`) against p3/p4 usage.

## Merge notes

- Conflicts resolved by hand in: `package-manager.ts`, `session-manager.ts`, `settings-selector.ts`, `interactive-mode.ts`, `rpc-mode.ts` (agents subscription moved before `bindExtensions`, to match upstream's new ordering), and three tests. `.github/workflows/env-daemons.yml` stays deleted (pis removed workflows).
- `npm run check`: one remaining error, `packages/ai/test/context-overflow.test.ts:578` (`mistralai/mistral-large` not in the live-hydrated OpenRouter catalog). Upstream test vs generated, gitignored data; not a merge issue.
- Verified: `apps/p2` check, `npm run build`, coding-agent `test/suite/agents` (332 pass), plus tests for the conflicted files. The full suite was not run.
