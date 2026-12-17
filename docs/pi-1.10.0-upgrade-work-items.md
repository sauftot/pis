# Pi 1.8.0 -> 1.10.0 upgrade: breaking-change work items

Merged upstream `v1.10.0` (earendil-works/pi) into pis. Source: "Breaking Changes" sections of the upstream package changelogs for 1.9.0, 1.9.1, 1.10.0. Status: `[ ]` open, `[x]` checked and nothing to do.

## coding-agent

- [x] **codemode `reachesTools` returns no tools** (1.10.0). Late-registered tools must declare their namespace with `pi.registerPendingNamespace()`. **Result:** Checked. No pis code (agents, task tool, extensions) uses `reachesTools`; no user extension under `~/.pis` or `~/.pi/agent` does either. No change needed.

## chord / durable / env (used by apps/p2, p3, p4)

- [x] chord 1.9.0-1.10.0 (plugin layout per repository folder, `installPlugin` kinds argument, link protocol v5, branded store types, `runs` -> `scripts`, `clearStaleLock` removed, host package paths), env 1.9.0 (`Transport.close`) and 1.10.0 (platform paths). **Result:** Checked. `apps/*`, `packages/chord`, `packages/durable`, `packages/env` are identical to upstream v1.10.0 (`git diff v1.10.0 -- apps packages/chord packages/durable packages/env` empty). No pis code to migrate.

## Merge notes

- Conflicts resolved by hand:
  - `agent-session.ts`: kept pis `getAgents` and took upstream's `_currentBaseSystemPromptOptions()` (model section follows model switches).
  - `keybindings.ts`: pis's base-layer merge (pi's keybindings.json under pis's) now uses upstream's `{ bindings, error }` result; an invalid file in either layer is reported, pis's own error first.
  - `codemode/execute.ts`: upstream's `NestedRows` refactor plus pis's `target` on nested calls; `target` is recomputed in `run` because a pending call's name may change case to the registered tool's.
  - `CHANGELOG.md`: pis `[Unreleased]` above upstream's 1.9.0-1.10.0 sections.
  - `.github/workflows/*` stay deleted.
- New upstream tests hardcoded `pi`/`.pi`; switched to `APP_NAME`/`CONFIG_DIR_NAME`: `package-manager.test.ts`, `settings-manager.test.ts`, `package-command-paths.test.ts` (Bun shebang, pnpm hint), `startup-ui-program-status.test.ts`.
- `schemas/settings.schema.json` was stale since before this merge (pis `agents.subagentSkills`, `subagentMcp`, `defaultRuntime`, `rpcCommand`, `chatVerbosity` missing); regenerated with `npm run generate:schemas`.

## Known failures, not caused by the merge

- `npm run check` / `packages/ai` tests: upstream tests name models (`gpt-5-mini`, `glm-5.2`, ...) that the live-hydrated catalog (`npm run hydrate:model-data`, gitignored data) no longer lists. Also `coding-agent/test/cache-warmer.test.ts` (identical to upstream). Same class as the 1.8.0 note.
- `package-command-paths.test.ts` "toggles built-in extensions ..." (2 tests) fail when `~/.agents/skills` exists in the real home; they pass with `HOME` pointing to an empty dir, as `./test.sh` sets it. Unchanged upstream tests.

## Verified

- `npm run build`, `cd apps/p2 && npm run check`, `./test.sh` (all `packages/*`): only the live-catalog failures in `packages/ai` above remain, plus the tests fixed above (run before the fixes, re-run green afterwards).
