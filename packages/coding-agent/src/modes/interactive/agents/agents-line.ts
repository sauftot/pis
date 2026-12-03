// The one-line agents summary above the footer: who is running, which keys control and inspect agents,
// and cell-column hit targets for mouse click-to-focus.

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type AgentStatus, type RosterRow, rowGlyph, statusGlyph } from "../../../core/agents/index.ts";
import { keyDisplayText } from "../components/keybinding-hints.ts";
import { theme } from "../theme/theme.ts";

export interface AgentsLineInput {
	rows: readonly RosterRow[];
	/** Id of the agent the view is on, or undefined for the main agent. */
	focusedId: string | undefined;
	width: number;
}

export type AgentsLineAction =
	| { type: "focus"; id: string }
	| { type: "main" }
	| { type: "hub" }
	| { type: "next" }
	| { type: "interrupt" };

export interface AgentsLineHitTarget {
	/** Inclusive start column (0-based terminal cells). */
	startX: number;
	/** Exclusive end column (0-based terminal cells). */
	endX: number;
	action: AgentsLineAction;
}

export interface AgentsLineLayout {
	line: string;
	targets: AgentsLineHitTarget[];
}

/** Up to this many agents are named one by one; more are summarised by status. */
const MAX_NAMED = 4;

/** The line to show, or undefined when there are no agents and the view is on the main agent. */
export function formatAgentsLine(input: AgentsLineInput): string | undefined {
	return formatAgentsLineWithTargets(input)?.line;
}

/** Render the agents line together with cell-column click regions clamped to `input.width`. */
export function formatAgentsLineWithTargets(input: AgentsLineInput): AgentsLineLayout | undefined {
	const { rows, focusedId, width } = input;
	if (focusedId !== undefined) return buildLayout(focusedSegments(rows, focusedId), width);
	const visible = rows.filter((row) => row.kind !== "advisor" || row.status === "running");
	if (visible.length === 0) return undefined;
	return buildLayout(overviewSegments(visible), width);
}

/** Resolve which click action lies at terminal column `x`, or undefined when clicking non-interactive space. */
export function hitTestAgentsLine(layout: AgentsLineLayout | undefined, x: number): AgentsLineAction | undefined {
	if (!layout) return undefined;
	return layout.targets.find((target) => x >= target.startX && x < target.endX)?.action;
}

interface Segment {
	text: string;
	action?: AgentsLineAction;
}

function buildLayout(segments: readonly Segment[], width: number): AgentsLineLayout {
	let raw = "";
	let col = 0;
	const targets: AgentsLineHitTarget[] = [];
	for (const segment of segments) {
		if (!segment.text) continue;
		const segWidth = visibleWidth(segment.text);
		raw += segment.text;
		if (segment.action && col < width) {
			const endX = Math.min(width, col + segWidth);
			if (endX > col) targets.push({ startX: col, endX, action: segment.action });
		}
		col += segWidth;
	}
	return { line: truncateToWidth(raw, width, "…"), targets };
}

function overviewSegments(rows: readonly RosterRow[]): Segment[] {
	const segments: Segment[] = [{ text: theme.fg("muted", "agents"), action: { type: "hub" } }, { text: " " }];
	if (rows.length <= MAX_NAMED) {
		rows.forEach((row, index) => {
			if (index > 0) segments.push({ text: "  " });
			segments.push({
				text: colored(row.status, `${rowGlyph(row)} ${row.id}`),
				action: row.kind === "advisor" ? { type: "hub" } : { type: "focus", id: row.id },
			});
		});
	} else {
		const counts = new Map<AgentStatus, number>();
		for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
		const summaryText = (["running", "idle", "parked", "aborted"] as const)
			.filter((status) => counts.has(status))
			.map((status) => colored(status, `${statusGlyph(status)} ${counts.get(status)} ${status}`))
			.join("  ");
		segments.push({ text: summaryText, action: { type: "hub" } });
	}
	const hubHint = hint("app.agents.hub", "agent hub");
	const nextHint = hint("app.agents.next", "next agent");
	segments.push({ text: `  ${theme.fg("dim", "│")}  ` });
	if (hubHint) segments.push({ text: hubHint, action: { type: "hub" } });
	if (hubHint && nextHint) segments.push({ text: "  " });
	if (nextHint) segments.push({ text: nextHint, action: { type: "next" } });
	return segments;
}

function focusedSegments(rows: readonly RosterRow[], focusedId: string): Segment[] {
	const row = rows.find((candidate) => candidate.id === focusedId);
	const state = row ? ` (${row.status})` : "";
	const banner = theme.bold(theme.fg("accent", `▶ viewing ${focusedId}${state}`));
	// Reports waiting in the main conversation matter more than the reminder of what typing does.
	const waiting = rows.filter((candidate) => (candidate.unread ?? 0) > 0);
	const total = waiting.reduce((sum, candidate) => sum + (candidate.unread ?? 0), 0);
	const segments: Segment[] = [{ text: banner, action: { type: "hub" } }, { text: " " }];
	if (total > 0) {
		segments.push({
			text: theme.fg(
				"warning",
				`✉ ${total} unread report${total === 1 ? "" : "s"} for main (${waiting.map((r) => r.id).join(", ")})`,
			),
			action: { type: "main" },
		});
	} else {
		segments.push({ text: theme.fg("muted", "— what you type steers this agent") });
	}
	segments.push({ text: `  ${theme.fg("dim", "│")}  ` });
	const allHintEntries: Array<{ text: string; action: AgentsLineAction }> = [
		{ text: hint("app.agents.main", "back to main"), action: { type: "main" } },
		{ text: hint("app.agents.hub", "agent hub"), action: { type: "hub" } },
		{ text: hint("app.interrupt", "interrupt"), action: { type: "interrupt" } },
	];
	const hintEntries = allHintEntries.filter((item) => Boolean(item.text));
	hintEntries.forEach((item, index) => {
		if (index > 0) segments.push({ text: "  " });
		segments.push(item);
	});
	return segments;
}

/** Status color shared by the line and the hub. */
export function colored(status: AgentStatus, text: string): string {
	const color = { running: "success", idle: "muted", parked: "dim", aborted: "error" } as const;
	return theme.fg(color[status], text);
}

function hint(binding: Parameters<typeof keyDisplayText>[0], label: string): string {
	const keys = keyDisplayText(binding);
	return keys ? `${theme.fg("accent", keys)} ${theme.fg("muted", label)}` : "";
}
