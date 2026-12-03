// Optional git worktree isolation for subagents: each isolated subagent works on its own branch and checkout so
// parallel editing subagents do not collide, with metadata persisted for revive and safe cleanup on release/dispose.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Isolation mode a subagent may request. */
export type AgentIsolationMode = "worktree";

/** Persisted git worktree metadata for an isolated subagent. */
export interface AgentWorktreeInfo {
	/** Absolute path of the git worktree checkout root. */
	path: string;
	/** Effective working directory inside the worktree (matches the caller's subdir when it exists). */
	cwd: string;
	/** Git branch checked out in this worktree. */
	branch: string;
	/** Main repository root where `git worktree` commands run. */
	repoRoot: string;
	/** Commit SHA the branch started from, used to detect whether the subagent made new commits. */
	baseCommit: string;
	/** True when pis created this worktree and may remove it on cleanup. */
	owned: boolean;
}

export interface WorktreeChangeSummary {
	hasUncommitted: boolean;
	commitsAhead: number;
	changedFiles: number;
}

export interface CreateWorktreeOptions {
	/** Caller's working directory; must be inside a git repository. */
	cwd: string;
	/** Agent id used to derive the branch name. */
	agentId: string;
	/** Optional parent directory for the worktree (e.g. `<agentsRoot>/<id>`). Uses a temp dir when omitted. */
	baseDir?: string;
}

export interface RemoveWorktreeOptions {
	/** Remove even if the worktree has uncommitted changes. Default false. */
	force?: boolean;
	/** Delete the branch even if it has commits ahead of `baseCommit`. Default false (deletes only empty branches). */
	deleteBranch?: boolean;
}

export interface RemoveWorktreeResult {
	removedWorktree: boolean;
	deletedBranch: boolean;
	keptReason?: string;
}

/** Resolve the top-level git repository root for `cwd`, or undefined when not inside a git work tree. */
export async function findGitRepoRoot(cwd: string): Promise<string | undefined> {
	try {
		const out = await git(["rev-parse", "--show-toplevel"], cwd);
		return out ? resolve(out) : undefined;
	} catch {
		return undefined;
	}
}

/** Create a dedicated git worktree and branch for a subagent. */
export async function createAgentWorktree(options: CreateWorktreeOptions): Promise<AgentWorktreeInfo> {
	const resolvedCwd = resolve(options.cwd);
	const repoRoot = await findGitRepoRoot(resolvedCwd);
	if (!repoRoot) {
		throw new Error(`Worktree isolation requires a git repository ("${resolvedCwd}" is not inside a git work tree).`);
	}

	const baseCommit = await git(["rev-parse", "HEAD"], repoRoot);
	if (!baseCommit) {
		throw new Error("Worktree isolation requires at least one commit in the repository (HEAD is unborn).");
	}

	const branch = await allocateWorktreeBranch(repoRoot, options.agentId);
	const worktreePath = allocateWorktreePath(options.agentId, options.baseDir);
	mkdirSync(dirname(worktreePath), { recursive: true });

	await git(["worktree", "add", "-b", branch, worktreePath, baseCommit], repoRoot);

	const relSubdir = relative(repoRoot, resolvedCwd);
	const candidateCwd = relSubdir && !relSubdir.startsWith("..") ? join(worktreePath, relSubdir) : worktreePath;
	const cwd = existsSync(candidateCwd) ? candidateCwd : worktreePath;

	return {
		path: worktreePath,
		cwd,
		branch,
		repoRoot,
		baseCommit,
		owned: true,
	};
}

/**
 * Ensure a persisted worktree exists before reviving its subagent. If the directory was removed externally while its
 * branch still exists, re-attach the worktree to that branch.
 */
export async function ensureAgentWorktree(worktree: AgentWorktreeInfo): Promise<AgentWorktreeInfo> {
	if (existsSync(worktree.path)) {
		const cwd = existsSync(worktree.cwd) ? worktree.cwd : worktree.path;
		return cwd === worktree.cwd ? worktree : { ...worktree, cwd };
	}
	if (!existsSync(worktree.repoRoot)) {
		throw new Error(`Worktree repository "${worktree.repoRoot}" no longer exists.`);
	}
	await git(["worktree", "prune"], worktree.repoRoot).catch(() => undefined);
	const branchExists = await refExists(worktree.repoRoot, `refs/heads/${worktree.branch}`);
	if (!branchExists) {
		throw new Error(`Worktree branch "${worktree.branch}" no longer exists and cannot be revived.`);
	}
	mkdirSync(dirname(worktree.path), { recursive: true });
	await git(["worktree", "add", worktree.path, worktree.branch], worktree.repoRoot);
	const cwd = existsSync(worktree.cwd) ? worktree.cwd : worktree.path;
	return { ...worktree, cwd };
}

/** Inspect uncommitted changes and commits ahead of `baseCommit` inside a subagent's worktree. */
export async function inspectWorktreeChanges(worktree: AgentWorktreeInfo): Promise<WorktreeChangeSummary> {
	if (!existsSync(worktree.path)) {
		return { hasUncommitted: false, commitsAhead: 0, changedFiles: 0 };
	}
	const [statusOut, countOut] = await Promise.all([
		git(["status", "--porcelain"], worktree.path).catch(() => ""),
		git(["rev-list", "--count", `${worktree.baseCommit}..HEAD`], worktree.path).catch(() => "0"),
	]);
	const changedLines = statusOut
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const commitsAhead = Number.parseInt(countOut, 10);
	return {
		hasUncommitted: changedLines.length > 0,
		commitsAhead: Number.isFinite(commitsAhead) ? commitsAhead : 0,
		changedFiles: changedLines.length,
	};
}

/** Format a concise one-line note describing changes left in a worktree, or undefined when nothing changed. */
export function formatWorktreeReportNote(
	worktree: AgentWorktreeInfo,
	changes: WorktreeChangeSummary,
): string | undefined {
	if (!changes.hasUncommitted && changes.commitsAhead === 0) return undefined;
	const parts: string[] = [];
	if (changes.commitsAhead > 0) {
		parts.push(`${changes.commitsAhead} commit${changes.commitsAhead === 1 ? "" : "s"}`);
	}
	if (changes.hasUncommitted) {
		parts.push(`${changes.changedFiles} uncommitted change${changes.changedFiles === 1 ? "" : "s"}`);
	}
	return `[worktree ${worktree.branch} at ${worktree.path}: ${parts.join(", ")}]`;
}

/**
 * Safely clean up a pis-owned worktree. Never removes a dirty worktree or deletes a branch with new commits unless
 * `force` / `deleteBranch` is explicitly set.
 */
export async function removeAgentWorktree(
	worktree: AgentWorktreeInfo,
	options: RemoveWorktreeOptions = {},
): Promise<RemoveWorktreeResult> {
	if (!worktree.owned) {
		return { removedWorktree: false, deletedBranch: false, keptReason: "not owned" };
	}
	if (!existsSync(worktree.repoRoot)) {
		return { removedWorktree: false, deletedBranch: false, keptReason: "repository missing" };
	}

	const changes = await inspectWorktreeChanges(worktree);
	if (changes.hasUncommitted && !options.force) {
		return {
			removedWorktree: false,
			deletedBranch: false,
			keptReason: "uncommitted changes present",
		};
	}

	let removedWorktree = false;
	if (existsSync(worktree.path)) {
		const args = ["worktree", "remove"];
		if (options.force) args.push("--force");
		args.push(worktree.path);
		try {
			await git(args, worktree.repoRoot);
			removedWorktree = true;
		} catch {
			if (options.force) {
				rmSync(worktree.path, { recursive: true, force: true });
				await git(["worktree", "prune"], worktree.repoRoot).catch(() => undefined);
				removedWorktree = true;
			}
		}
	} else {
		await git(["worktree", "prune"], worktree.repoRoot).catch(() => undefined);
		removedWorktree = true;
	}

	let deletedBranch = false;
	const canDeleteBranch = options.deleteBranch || changes.commitsAhead === 0;
	if (removedWorktree && canDeleteBranch && (await refExists(worktree.repoRoot, `refs/heads/${worktree.branch}`))) {
		try {
			await git(["branch", options.deleteBranch ? "-D" : "-d", worktree.branch], worktree.repoRoot);
			deletedBranch = true;
		} catch {
			deletedBranch = false;
		}
	}

	return {
		removedWorktree,
		deletedBranch,
		...(changes.commitsAhead > 0 && !deletedBranch ? { keptReason: "branch has commits" } : {}),
	};
}

async function allocateWorktreeBranch(repoRoot: string, agentId: string): Promise<string> {
	const slug = sanitizeBranchSegment(agentId);
	const base = `pis/agent/${slug}`;
	if (!(await refExists(repoRoot, `refs/heads/${base}`))) return base;
	for (let suffix = 2; suffix < 1000; suffix++) {
		const candidate = `${base}-${suffix}`;
		if (!(await refExists(repoRoot, `refs/heads/${candidate}`))) return candidate;
	}
	return `${base}-${Date.now()}`;
}

function allocateWorktreePath(agentId: string, baseDir: string | undefined): string {
	const slug = sanitizeBranchSegment(agentId);
	if (baseDir) return join(baseDir, "worktree");
	const root = mkdtempSync(join(tmpdir(), `pis-wt-${slug}-`));
	return join(root, "worktree");
}

function sanitizeBranchSegment(id: string): string {
	const cleaned = id
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || "agent";
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
	try {
		await git(["show-ref", "--verify", "--quiet", ref], repoRoot);
		return true;
	} catch {
		return false;
	}
}

async function git(args: string[], cwd: string): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		windowsHide: true,
		maxBuffer: 10 * 1024 * 1024,
	});
	return stdout.trim();
}
