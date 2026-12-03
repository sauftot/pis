// Display model of the agent roster: the subagent tree, flattened into ordered rows.

import { type AgentRegistry, cloneAgentUsage } from "./agent-registry.ts";
import type { AgentStatus, AgentUsage } from "./agent-types.ts";
import type { AgentRuntimeMode } from "./rpc-agent-session.ts";

export interface RosterRow {
	id: string;
	/** `"sub"` for normal subagents, `"advisor"` for passive read-only advisor rows. */
	kind?: "sub" | "advisor";
	/** Nesting depth below the main agent; 0 for the main agent's direct children. */
	depth: number;
	parentId: string | undefined;
	status: AgentStatus;
	/** Name of the agent definition it runs, when known. */
	agent: string | undefined;
	/** The task it was spawned with, when known. */
	task: string | undefined;
	/** Current tool, or why it is waiting. */
	activity: string | undefined;
	createdAt: number;
	lastActivity: number;
	sessionFile: string | null;
	/** Cumulative token, cost and tool counters, when recorded. */
	usage?: AgentUsage;
	/** Dedicated git worktree, when spawned with worktree isolation. */
	worktree?: { path: string; branch: string };
	/** Latest `<id>.md` output artifact path, when written. */
	outputFile?: string | null;
	/** Execution runtime (`"in-process"` or `"rpc"`), when explicitly recorded. */
	runtime?: AgentRuntimeMode;
	/** Reports from this agent that reached main while the view was elsewhere. Filled in by the UI. */
	unread?: number;
}

/**
 * Every subagent as rows in tree order: each agent is followed by its own subagents, siblings by creation
 * time. The main agent is not a row. An agent whose parent is gone is shown as a root.
 */
export function buildRoster(
	registry: AgentRegistry,
	describe: (id: string) =>
		| {
				agent: string;
				task: string;
				worktree?: { path: string; branch: string };
				outputFile?: string | null;
				runtime?: AgentRuntimeMode;
		  }
		| undefined,
): RosterRow[] {
	const subs = registry.list().filter((ref) => ref.kind === "sub" || ref.kind === "advisor");
	const ids = new Set(subs.map((ref) => ref.id));
	const childrenOf = new Map<string | undefined, typeof subs>();
	for (const ref of subs) {
		const key = ref.parentId !== undefined && ids.has(ref.parentId) ? ref.parentId : undefined;
		childrenOf.set(key, [...(childrenOf.get(key) ?? []), ref]);
	}

	const rows: RosterRow[] = [];
	const visit = (parent: string | undefined, depth: number) => {
		const children = (childrenOf.get(parent) ?? []).toSorted(
			(a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
		);
		for (const ref of children) {
			const info = describe(ref.id);
			rows.push({
				id: ref.id,
				kind: ref.kind === "advisor" ? "advisor" : "sub",
				depth,
				parentId: ref.parentId,
				status: ref.status,
				agent: info?.agent,
				task: info?.task,
				activity: ref.activity,
				createdAt: ref.createdAt,
				lastActivity: ref.lastActivity,
				sessionFile: ref.sessionFile,
				usage: cloneAgentUsage(ref.usage),
				...(info?.worktree ? { worktree: { path: info.worktree.path, branch: info.worktree.branch } } : {}),
				...(info?.outputFile !== undefined ? { outputFile: info.outputFile } : {}),
				...(info?.runtime ? { runtime: info.runtime } : {}),
			});
			visit(ref.id, depth + 1);
		}
	};
	visit(undefined, 0);
	return rows;
}

/** One glyph per status, so a roster reads at a glance. */
export function statusGlyph(status: AgentStatus): string {
	return { running: "●", idle: "○", parked: "◌", aborted: "✕" }[status];
}

/** Status glyph for a roster row, using a diamond for read-only advisor rows. */
export function rowGlyph(row: Pick<RosterRow, "status" | "kind">): string {
	return row.kind === "advisor" ? "◆" : statusGlyph(row.status);
}

/** Compact age: `now`, `42s`, `7m`, `3h`, `2d`. */
export function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 5) return "now";
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export type RosterLayout = "tree" | "flat";

/**
 * Arrange rows for display. `tree` keeps the parent/child order of {@link buildRoster}. `flat` ignores lineage and
 * puts what needs attention first: running agents, then idle, parked and killed, most recently active first.
 */
export function layoutRoster(rows: readonly RosterRow[], layout: RosterLayout): RosterRow[] {
	if (layout === "tree") return [...rows];
	const rank: Record<AgentStatus, number> = { running: 0, idle: 1, parked: 2, aborted: 3 };
	return rows
		.map((row) => ({ ...row, depth: 0 }))
		.sort((a, b) => rank[a.status] - rank[b.status] || b.lastActivity - a.lastActivity || (a.id < b.id ? -1 : 1));
}

/** Rows matching every word of `query` in their id, type, task, status or current activity. A blank query matches all. */
export function filterRoster(rows: readonly RosterRow[], query: string): RosterRow[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...rows];
	return rows.filter((row) => {
		const haystack = [row.id, row.agent, row.task, row.status, row.activity].join(" ").toLowerCase();
		return words.every((word) => haystack.includes(word));
	});
}
