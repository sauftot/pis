import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AgentDefinition,
	AgentStore,
	AgentsHost,
	createAgentWorktree,
	ensureAgentWorktree,
	inspectWorktreeChanges,
	removeAgentWorktree,
} from "../../../src/core/agents/index.ts";
import { createFakeHandle, type FakeHandle } from "./fake-handle.ts";

const worker: AgentDefinition = {
	name: "worker",
	description: "General purpose",
	tools: undefined,
	model: undefined,
	systemPrompt: "",
	source: "builtin",
	filePath: undefined,
};

function git(args: string[], cwd: string): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", windowsHide: true }).trim();
}

function makeTempRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pis-wt-repo-")));
	git(["init"], dir);
	git(["config", "user.email", "test@example.com"], dir);
	git(["config", "user.name", "Test User"], dir);
	writeFileSync(join(dir, "README.md"), "initial\n");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "sub", "file.txt"), "hello\n");
	git(["add", "."], dir);
	git(["commit", "-m", "init"], dir);
	return dir;
}

describe("git worktree isolation (phase 6a)", () => {
	const tempDirs: string[] = [];
	const hosts: AgentsHost[] = [];

	afterEach(async () => {
		await Promise.all(hosts.splice(0).map((host) => host.dispose()));
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("creates an isolated worktree, preserves subdirectory cwd, and deduplicates branch names", async () => {
		const repo = makeTempRepo();
		const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "pis-wt-store-")));
		tempDirs.push(repo, workRoot);

		const wt1 = await createAgentWorktree({
			cwd: join(repo, "sub"),
			agentId: "Scout",
			baseDir: join(workRoot, "Scout"),
		});
		expect(wt1.branch).toBe("pis/agent/Scout");
		expect(wt1.repoRoot).toBe(repo);
		expect(wt1.cwd).toBe(join(wt1.path, "sub"));
		expect(existsSync(join(wt1.cwd, "file.txt"))).toBe(true);

		const wt2 = await createAgentWorktree({
			cwd: repo,
			agentId: "Scout",
			baseDir: join(workRoot, "Scout-2"),
		});
		expect(wt2.branch).toBe("pis/agent/Scout-2");

		const removed1 = await removeAgentWorktree(wt1);
		const removed2 = await removeAgentWorktree(wt2);
		expect(removed1).toEqual({ removedWorktree: true, deletedBranch: true });
		expect(removed2).toEqual({ removedWorktree: true, deletedBranch: true });
		expect(existsSync(wt1.path)).toBe(false);
		expect(existsSync(wt2.path)).toBe(false);
	});

	it("refuses worktree isolation outside a git repository", async () => {
		const nonRepo = realpathSync(mkdtempSync(join(tmpdir(), "pis-non-git-")));
		tempDirs.push(nonRepo);
		await expect(createAgentWorktree({ cwd: nonRepo, agentId: "Scout" })).rejects.toThrow(
			/Worktree isolation requires a git repository/,
		);
	});

	it("protects uncommitted changes and committed branches unless forced", async () => {
		const repo = makeTempRepo();
		const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "pis-wt-protect-")));
		tempDirs.push(repo, workRoot);

		const wt = await createAgentWorktree({ cwd: repo, agentId: "Editor", baseDir: join(workRoot, "Editor") });
		writeFileSync(join(wt.path, "draft.txt"), "wip\n");

		const dirtyChanges = await inspectWorktreeChanges(wt);
		expect(dirtyChanges).toEqual({ hasUncommitted: true, commitsAhead: 0, changedFiles: 1 });

		// Uncommitted edits are not deleted without force.
		const kept = await removeAgentWorktree(wt);
		expect(kept.removedWorktree).toBe(false);
		expect(kept.keptReason).toBe("uncommitted changes present");
		expect(existsSync(join(wt.path, "draft.txt"))).toBe(true);

		// Commit the change: removing worktree now succeeds, but branch is preserved.
		git(["add", "draft.txt"], wt.path);
		git(["commit", "-m", "subagent work"], wt.path);
		const committedChanges = await inspectWorktreeChanges(wt);
		expect(committedChanges).toEqual({ hasUncommitted: false, commitsAhead: 1, changedFiles: 0 });

		const cleaned = await removeAgentWorktree(wt);
		expect(cleaned.removedWorktree).toBe(true);
		expect(cleaned.deletedBranch).toBe(false);
		expect(cleaned.keptReason).toBe("branch has commits");
		expect(git(["branch", "--list", wt.branch], repo)).toContain(wt.branch);

		// Re-attach on revive from the preserved branch.
		const reattached = await ensureAgentWorktree(wt);
		expect(existsSync(join(reattached.path, "draft.txt"))).toBe(true);

		// Explicit force + deleteBranch cleans up everything.
		const forced = await removeAgentWorktree(reattached, { force: true, deleteBranch: true });
		expect(forced).toEqual({ removedWorktree: true, deletedBranch: true });
	});

	it("wires worktree isolation through AgentsHost: spawn, report note, persistence/revive, rollback and release", async () => {
		const repo = makeTempRepo();
		const storeRoot = realpathSync(mkdtempSync(join(tmpdir(), "pis-wt-agents-")));
		tempDirs.push(repo, storeRoot);

		const seenCwds = new Map<string, string | undefined>();
		const children = new Map<string, FakeHandle>();
		let failNextCreate = false;

		const buildHost = () => {
			const store = new AgentStore(storeRoot);
			const host = new AgentsHost({
				cwd: repo,
				store,
				definitions: () => [worker],
				settings: () => ({ idleParkMs: 0, maxConcurrency: 4, maxDepth: 1 }),
				createChildSession: async (request) => {
					if (failNextCreate) {
						failNextCreate = false;
						throw new Error("boom during session create");
					}
					seenCwds.set(request.id, request.cwd);
					const sessionFile = join(request.sessionDir!, `${request.id}.jsonl`);
					mkdirSync(request.sessionDir!, { recursive: true });
					if (!existsSync(sessionFile)) writeFileSync(sessionFile, "");
					const child = createFakeHandle(sessionFile);
					children.set(request.id, child);
					return child;
				},
				deliveryRetryMs: 1,
			});
			hosts.push(host);
			host.attachMain(createFakeHandle());
			return host;
		};

		const host1 = buildHost();

		// Failed session creation rolls back the created worktree and branch.
		failNextCreate = true;
		await expect(
			host1.spawn({
				callerId: "main",
				agent: "worker",
				name: "Doomed",
				task: "fail",
				context: undefined,
				model: undefined,
				isolation: "worktree",
			}),
		).rejects.toThrow("boom during session create");
		expect(existsSync(join(storeRoot, "Doomed", "worktree"))).toBe(false);
		expect(git(["branch", "--list", "pis/agent/Doomed"], repo)).toBe("");

		// Successful isolated spawn writes metadata, runs inside worktree cwd, and appends worktree note to report.
		const spawned = await host1.spawn({
			callerId: "main",
			agent: "worker",
			name: "Builder",
			task: "edit readme",
			context: undefined,
			model: undefined,
			isolation: "worktree",
		});
		expect(spawned.worktree?.branch).toBe("pis/agent/Builder");
		expect(seenCwds.get("Builder")).toBe(spawned.worktree?.path);

		// Simulate the subagent editing and committing inside its worktree.
		writeFileSync(join(spawned.worktree!.path, "feature.ts"), "export const x = 1;\n");
		git(["add", "feature.ts"], spawned.worktree!.path);
		git(["commit", "-m", "add feature"], spawned.worktree!.path);
		// Main repo stays untouched.
		expect(existsSync(join(repo, "feature.ts"))).toBe(false);

		const waiter = host1.waitForRun("Builder");
		const child = children.get("Builder")!;
		child.messages.push(fauxAssistantMessage("Implemented feature.ts"));
		child.emit({ type: "agent_settled", aborted: false });
		const outcome = await waiter;
		expect(outcome.status).toBe("finished");
		if (outcome.status === "finished") {
			expect(outcome.report).toContain("Implemented feature.ts");
			expect(outcome.report).toContain("[worktree pis/agent/Builder at");
			expect(outcome.report).toContain("1 commit]");
		}

		// Persistent host dispose keeps the worktree so a resumed session can revive into it.
		await host1.dispose();
		expect(existsSync(spawned.worktree!.path)).toBe(true);

		const host2 = buildHost();
		expect(host2.restorePersisted()).toBe(1);
		expect(host2.describe("Builder")?.worktree?.branch).toBe("pis/agent/Builder");
		seenCwds.clear();
		await host2.lifecycle.ensureLive("Builder");
		expect(seenCwds.get("Builder")).toBe(spawned.worktree!.path);

		// Explicit release cleans up the worktree checkout while preserving the committed branch.
		expect(await host2.release("Builder")).toBe(true);
		expect(existsSync(spawned.worktree!.path)).toBe(false);
		expect(git(["branch", "--list", "pis/agent/Builder"], repo)).toContain("pis/agent/Builder");
	});
});
