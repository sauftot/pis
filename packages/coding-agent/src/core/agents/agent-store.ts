// On-disk record of a session's subagents: one directory per agent holding its transcript and a meta file.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityKind } from "./agent-activity.ts";
import type { AgentCapabilitySetting } from "./agent-definitions.ts";
import type { AgentContextUsage, AgentUsage } from "./agent-types.ts";
import type { AgentWorktreeInfo } from "./agent-worktree.ts";
import type { AgentRuntimeMode } from "./rpc-agent-session.ts";

/** One persisted row in `<agentsRoot>/activity.jsonl`. */
export interface StoredActivityEntry {
	at: number;
	agentId: string;
	kind: ActivityKind;
	text: string;
}

/** Standalone advisor transcript discovered under `<agentsRoot>/__advisor*.jsonl`. */
export interface DiscoveredAdvisorTranscript {
	id: string;
	displayName: string;
	sessionFile: string;
	createdAt: number;
}

/** What the store remembers about an agent so a resumed session can list and revive it. */
export interface AgentMeta {
	id: string;
	displayName: string;
	/** `"sub"` (default) or `"advisor"` (passive read-only row). */
	kind?: "sub" | "advisor";
	/** Name of the agent definition it runs. */
	agent: string;
	parentId: string;
	/** The task it was spawned with, for rosters. */
	task: string;
	/** Model pattern it was spawned with, so a revive runs on the same model. Absent: the default. */
	model?: string;
	/** Absolute transcript path. Null until the agent's session exists. */
	sessionFile: string | null;
	/** Absolute path to the latest `<id>.md` output artifact, when written. */
	outputFile?: string | null;
	createdAt: number;
	/** Set when the user or a parent killed the agent; it stays dead until revived. */
	killed: boolean;
	/** Cumulative spend and activity counters recorded so far. */
	usage?: AgentUsage;
	/** Dedicated git worktree metadata when spawned with worktree isolation. */
	worktree?: AgentWorktreeInfo;
	/** Optional per-agent skills override persisted for revive. */
	skills?: AgentCapabilitySetting;
	/** Optional per-agent MCP override persisted for revive. */
	mcp?: AgentCapabilitySetting;
	/** Execution runtime persisted for revive (`"in-process"` or `"rpc"`). */
	runtime?: AgentRuntimeMode;
}

const META_FILE = "meta.json";
const ACTIVITY_FILE = "activity.jsonl";
const DEFAULT_ACTIVITY_LIMIT = 500;
const ACTIVITY_COMPACT_THRESHOLD = 2000;
const VALID_ACTIVITY_KINDS = new Set<ActivityKind>(["lifecycle", "tool", "response", "message", "error"]);

export class AgentStore {
	private readonly root: string | undefined;

	/** `root` is `<session dir>/<session>/agents`, or undefined for a session that is not persisted. */
	constructor(root: string | undefined) {
		this.root = root;
	}

	get persistent(): boolean {
		return this.root !== undefined;
	}

	/** Where agent `id`'s transcript and meta live. Nothing is created: a spawn that fails leaves no trace. */
	dirFor(id: string): string | undefined {
		return this.root ? join(this.root, safePathSegment(id)) : undefined;
	}

	/** {@link dirFor}, created on demand. */
	ensureDir(id: string): string | undefined {
		const dir = this.dirFor(id);
		if (dir) mkdirSync(dir, { recursive: true });
		return dir;
	}

	/** Path of agent `id`'s latest markdown output artifact (`<agentsRoot>/<id>.md`), or undefined if in-memory. */
	outputPathFor(id: string): string | undefined {
		return this.root ? join(this.root, `${safePathSegment(id)}.md`) : undefined;
	}

	/** Write agent `id`'s output artifact to `<agentsRoot>/<id>.md`. Returns the written path, or undefined if in-memory. */
	writeOutput(id: string, content: string): string | undefined {
		const file = this.outputPathFor(id);
		if (!file || !this.root) return undefined;
		mkdirSync(this.root, { recursive: true });
		writeFileSync(file, content, "utf-8");
		return file;
	}

	/** Read agent `id`'s latest markdown output artifact, or undefined when none was written. */
	readOutput(id: string): string | undefined {
		const file = this.outputPathFor(id);
		if (!file || !existsSync(file)) return undefined;
		return readFileSync(file, "utf-8");
	}

	/** Path of the persisted activity log (`<agentsRoot>/activity.jsonl`), or undefined if in-memory. */
	activityPath(): string | undefined {
		return this.root ? join(this.root, ACTIVITY_FILE) : undefined;
	}

	/** Append one activity entry to `<agentsRoot>/activity.jsonl`. No-op for in-memory stores. */
	appendActivity(entry: StoredActivityEntry): void {
		const file = this.activityPath();
		if (!file || !this.root) return;
		mkdirSync(this.root, { recursive: true });
		const line = JSON.stringify({
			at: entry.at,
			agentId: entry.agentId,
			kind: entry.kind,
			text: entry.text,
		});
		appendFileSync(file, `${line}\n`, "utf-8");
	}

	/**
	 * Read up to the newest `limit` valid activity entries from `<agentsRoot>/activity.jsonl`.
	 * Corrupt lines are skipped; oversized files are compacted down to `limit` entries.
	 */
	readActivity(limit = DEFAULT_ACTIVITY_LIMIT): StoredActivityEntry[] {
		const file = this.activityPath();
		if (!file || !existsSync(file)) return [];
		const rawLines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
		const parsed: StoredActivityEntry[] = [];
		for (const line of rawLines) {
			const entry = parseActivityLine(line);
			if (entry) parsed.push(entry);
		}
		const trimmed = parsed.length > limit ? parsed.slice(parsed.length - limit) : parsed;
		if (rawLines.length > ACTIVITY_COMPACT_THRESHOLD) {
			try {
				writeFileSync(file, `${trimmed.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
			} catch {
				// Best-effort compaction; reading still succeeded.
			}
		}
		return trimmed;
	}

	/** Discover standalone advisor transcripts (`__advisor.jsonl`, `__advisor-<slug>.jsonl`) in `<agentsRoot>`. */
	listAdvisorTranscripts(): DiscoveredAdvisorTranscript[] {
		if (!this.root || !existsSync(this.root)) return [];
		const found: DiscoveredAdvisorTranscript[] = [];
		for (const name of readdirSync(this.root)) {
			if (!name.endsWith(".jsonl")) continue;
			if (name !== "__advisor.jsonl" && !name.startsWith("__advisor-")) continue;
			const sessionFile = join(this.root, name);
			let createdAt = 0;
			try {
				const stats = statSync(sessionFile);
				if (!stats.isFile()) continue;
				createdAt = Math.floor(stats.birthtimeMs || stats.mtimeMs);
			} catch {
				continue;
			}
			const slug = name === "__advisor.jsonl" ? "" : name.slice("__advisor-".length, -".jsonl".length);
			const id = slug ? `advisor:${slug}` : "advisor";
			found.push({ id, displayName: id, sessionFile, createdAt });
		}
		return found;
	}

	write(meta: AgentMeta): void {
		const dir = this.ensureDir(meta.id);
		if (dir) writeFileSync(join(dir, META_FILE), JSON.stringify(meta, null, 2));
	}

	/** Merge `patch` into the stored meta of `id`. A missing meta is left missing. */
	update(id: string, patch: Partial<Omit<AgentMeta, "id">>): void {
		const current = this.read(id);
		if (current) this.write({ ...current, ...patch });
	}

	read(id: string): AgentMeta | undefined {
		if (!this.root) return undefined;
		const file = join(this.root, safePathSegment(id), META_FILE);
		if (!existsSync(file)) return undefined;
		return parseMeta(readFileSync(file, "utf-8"));
	}

	/** Every agent with a readable meta file. A corrupt entry is skipped so one bad file cannot hide the rest. */
	list(): AgentMeta[] {
		if (!this.root || !existsSync(this.root)) return [];
		const metas: AgentMeta[] = [];
		for (const entry of readdirSync(this.root)) {
			const file = join(this.root, entry, META_FILE);
			if (!existsSync(file)) continue;
			const meta = parseMeta(readFileSync(file, "utf-8"));
			if (meta) metas.push(meta);
		}
		return metas;
	}
}

function parseMeta(text: string): AgentMeta | undefined {
	try {
		const value = JSON.parse(text) as Partial<AgentMeta>;
		if (typeof value.id !== "string" || typeof value.parentId !== "string") return undefined;
		const usage = parseUsage(value.usage);
		const worktree = parseWorktree(value.worktree);
		const skills = parseStoredCapability(value.skills);
		const mcp = parseStoredCapability(value.mcp);
		const runtime = value.runtime === "in-process" || value.runtime === "rpc" ? value.runtime : undefined;
		const kind = value.kind === "advisor" ? "advisor" : value.kind === "sub" ? "sub" : undefined;
		return {
			id: value.id,
			displayName: value.displayName ?? value.id,
			...(kind ? { kind } : {}),
			agent: value.agent ?? "worker",
			parentId: value.parentId,
			task: value.task ?? "",
			model: typeof value.model === "string" ? value.model : undefined,
			sessionFile: value.sessionFile ?? null,
			...(typeof value.outputFile === "string" || value.outputFile === null ? { outputFile: value.outputFile } : {}),
			createdAt: value.createdAt ?? 0,
			killed: value.killed ?? false,
			...(usage ? { usage } : {}),
			...(worktree ? { worktree } : {}),
			...(skills !== undefined ? { skills } : {}),
			...(mcp !== undefined ? { mcp } : {}),
			...(runtime ? { runtime } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Validate persisted usage from disk (trust boundary: external JSON file). */
function parseUsage(raw: unknown): AgentUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Partial<AgentUsage>;
	if (
		!isFiniteNumber(value.cost) ||
		!isFiniteNumber(value.tokens) ||
		!isFiniteNumber(value.requests) ||
		!isFiniteNumber(value.toolCalls)
	) {
		return undefined;
	}
	const context = parseContextUsage(value.context);
	return {
		cost: value.cost,
		tokens: value.tokens,
		requests: value.requests,
		toolCalls: value.toolCalls,
		...(context ? { context } : {}),
	};
}

function parseContextUsage(raw: unknown): AgentContextUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Partial<AgentContextUsage>;
	if (!isFiniteNumber(value.contextWindow)) return undefined;
	const tokens = value.tokens === null || isFiniteNumber(value.tokens) ? value.tokens : undefined;
	const percent = value.percent === null || isFiniteNumber(value.percent) ? value.percent : undefined;
	if (tokens === undefined || percent === undefined) return undefined;
	return { tokens, contextWindow: value.contextWindow, percent };
}

/** Validate persisted worktree metadata from disk (trust boundary: external JSON file). */
function parseWorktree(raw: unknown): AgentWorktreeInfo | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Partial<AgentWorktreeInfo>;
	if (
		typeof value.path !== "string" ||
		typeof value.branch !== "string" ||
		typeof value.repoRoot !== "string" ||
		typeof value.baseCommit !== "string"
	) {
		return undefined;
	}
	return {
		path: value.path,
		cwd: typeof value.cwd === "string" ? value.cwd : value.path,
		branch: value.branch,
		repoRoot: value.repoRoot,
		baseCommit: value.baseCommit,
		owned: typeof value.owned === "boolean" ? value.owned : true,
	};
}

function parseActivityLine(line: string): StoredActivityEntry | undefined {
	try {
		const value = JSON.parse(line) as Partial<StoredActivityEntry>;
		if (
			!isFiniteNumber(value.at) ||
			typeof value.agentId !== "string" ||
			typeof value.text !== "string" ||
			typeof value.kind !== "string" ||
			!VALID_ACTIVITY_KINDS.has(value.kind as ActivityKind)
		) {
			return undefined;
		}
		return { at: value.at, agentId: value.agentId, kind: value.kind as ActivityKind, text: value.text };
	} catch {
		return undefined;
	}
}

function parseStoredCapability(raw: unknown): AgentCapabilitySetting | undefined {
	if (typeof raw === "boolean") return raw;
	if (Array.isArray(raw) && raw.every((entry): entry is string => typeof entry === "string")) {
		return [...raw];
	}
	return undefined;
}

/** Map an agent id (such as `advisor:review`) to a single path segment safe across POSIX and Windows. */
function safePathSegment(id: string): string {
	return id.replace(/[<>:"/\\|?*]/g, "_");
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
