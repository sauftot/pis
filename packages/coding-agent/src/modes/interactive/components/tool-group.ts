// Groups consecutive tool rows of the main chat into summary lines ("Explored 3 files"), expandable to the rows.

import {
	type Component,
	type Container,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
import { classifyToolCall, type ToolActivity, type ToolActivityStatus } from "./tool-activity.ts";
import type { ToolExecutionComponent } from "./tool-execution.ts";

type ActivityKind = ToolActivity["kind"];

/**
 * Counts of one kind across the group, in the order its activities appeared. Files (explore and edit) count
 * once per distinct path; searches, commands, tasks and tools count once per call.
 */
interface KindSummary {
	kind: ActivityKind;
	/** Merged status per distinct file path. */
	files: Map<string, ToolActivityStatus>;
	calls: number;
	failedCalls: number;
	/** Distinct file paths and every call target, in order of first appearance. */
	targets: string[];
	running: boolean;
}

/** A member's lines of the last expanded render behind the gutter; reused while the member's lines are unchanged. */
interface GutterSlot {
	source: readonly string[];
	gutter: string;
	lines: string[];
}

/** The lines of the last render and where each part starts, for reuse and mouse routing. */
interface GroupLayout {
	width: number;
	expanded: boolean;
	header: string[];
	/** Height of each member's lines in an expanded render; empty when collapsed. */
	memberHeights: number[];
	memberSources: Array<readonly string[]>;
	lines: string[];
}

/** Owns consecutive tool rows: draws one summary line per activity kind, or, expanded, the rows behind a gutter. */
export class ToolGroupComponent implements Component {
	private readonly cwd: string;
	private readonly ui: TUI;
	private outputPad: number;
	private readonly members: ToolExecutionComponent[] = [];
	private expanded = false;
	/** Indexed like members. */
	private gutterSlots: GutterSlot[] = [];
	private layout?: GroupLayout;

	constructor(cwd: string, ui: TUI, outputPad: number) {
		this.cwd = cwd;
		this.ui = ui;
		this.outputPad = outputPad;
	}

	/** Add a tool row; it takes the group's expanded state and keeps receiving its updates as before. */
	addMember(component: ToolExecutionComponent): void {
		component.setExpanded(this.expanded);
		this.members.push(component);
	}

	/** The tool rows of this group, in call order. */
	getMembers(): readonly ToolExecutionComponent[] {
		return this.members;
	}

	/** Expand or collapse the group and all its rows, so expanded shows what the rows show in the explicit style. */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const member of this.members) member.setExpanded(expanded);
	}

	/** True when the group draws its rows below the summary. */
	isExpanded(): boolean {
		return this.expanded;
	}

	/** Left padding of the summary lines and of the rows, like the other chat components. */
	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		for (const member of this.members) member.setOutputPad(outputPad);
	}

	invalidate(): void {
		this.layout = undefined;
		this.gutterSlots = [];
		for (const member of this.members) member.invalidate();
	}

	render(width: number): readonly string[] {
		const header = this.renderHeader(width);
		if (header.length === 0) {
			this.layout = undefined;
			return [];
		}
		const gutterWidth = this.outputPad + 2;
		const memberSources = this.expanded
			? this.members.map((member) => member.render(Math.max(1, width - gutterWidth)))
			: [];
		const previous = this.layout;
		if (
			previous?.width === width &&
			previous.expanded === this.expanded &&
			sameItems(previous.header, header) &&
			sameItems(previous.memberSources, memberSources)
		) {
			return previous.lines;
		}

		// The blank first line matches the Spacer(1) each tool row starts with.
		const lines = [""];
		for (const line of header) lines.push(line);
		const memberHeights: number[] = [];
		if (this.expanded) {
			// The gutter sits under the summary bullets.
			const gutter = " ".repeat(this.outputPad) + theme.fg("dim", "│ ");
			for (let index = 0; index < this.members.length; index++) {
				const gutterLines = this.gutterLines(index, memberSources[index], gutter);
				memberHeights.push(gutterLines.length);
				for (const line of gutterLines) lines.push(line);
			}
		}
		this.layout = { width, expanded: this.expanded, header, memberHeights, memberSources, lines };
		return lines;
	}

	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> | TuiMouseEventResult | undefined {
		if (this.layout?.width !== event.width) this.render(event.width);
		const layout = this.layout;
		if (!layout) return undefined;
		const headerEnd = 1 + layout.header.length;
		if (event.y >= 1 && event.y < headerEnd) {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			this.ui.requestRender();
			return { handled: true };
		}
		const gutterWidth = this.outputPad + 2;
		if (event.x < gutterWidth) return undefined;
		let memberY = headerEnd;
		for (let index = 0; index < layout.memberHeights.length; index++) {
			const height = layout.memberHeights[index];
			if (event.y >= memberY && event.y < memberY + height) {
				return this.members[index].handleMouse({
					...event,
					x: event.x - gutterWidth,
					y: event.y - memberY,
					width: Math.max(1, event.width - gutterWidth),
					height,
				});
			}
			memberY += height;
		}
		return undefined;
	}

	private gutterLines(index: number, source: readonly string[], gutter: string): string[] {
		const slot = this.gutterSlots[index];
		if (slot?.source === source && slot.gutter === gutter) return slot.lines;
		const lines = source.map((line) => gutter + line);
		this.gutterSlots[index] = { source, gutter, lines };
		return lines;
	}

	/** Summary lines from the members' current state, then the first error line; empty for a group without calls. */
	private renderHeader(width: number): string[] {
		const activities = this.activities();
		if (activities.length === 0) return [];
		const summaries = summarize(activities);
		const pad = " ".repeat(this.outputPad);
		const contentWidth = Math.max(1, width - this.outputPad * 2);
		const hint = ` ${theme.fg("muted", "(")}${keyHint("app.tools.expand", this.expanded ? "to collapse" : "to expand")}${theme.fg("muted", ")")}`;
		const header = summaries.map((summary, index) =>
			summaryLine(summary, index === summaries.length - 1 ? hint : "", pad, contentWidth),
		);
		const error = firstError(activities);
		if (error !== undefined) {
			header.push(pad + theme.fg("error", truncateToWidth(`  ${error}`, contentWidth)));
		}
		return header;
	}

	private activities(): ToolActivity[] {
		return this.members.flatMap((member) =>
			classifyToolCall(
				{
					toolName: member.getToolName(),
					args: member.getArgs(),
					status: member.getStatus(),
					details: member.getResultDetails(),
					error: member.getErrorText(),
				},
				this.cwd,
			),
		);
	}
}

function summarize(activities: readonly ToolActivity[]): KindSummary[] {
	const byKind = new Map<ActivityKind, KindSummary>();
	for (const activity of activities) {
		let summary = byKind.get(activity.kind);
		if (!summary) {
			summary = { kind: activity.kind, files: new Map(), calls: 0, failedCalls: 0, targets: [], running: false };
			byKind.set(activity.kind, summary);
		}
		if (activity.status === "running") summary.running = true;
		if (activity.kind === "edit" || (activity.kind === "explore" && activity.explore === "file")) {
			const previous = summary.files.get(activity.target);
			if (previous === undefined) summary.targets.push(activity.target);
			summary.files.set(activity.target, mergeStatus(previous, activity.status));
		} else {
			summary.calls++;
			summary.targets.push(activity.target);
			if (activity.status === "error") summary.failedCalls++;
		}
	}
	return [...byKind.values()];
}

/** A path counts as running while any of its calls runs, else as failed if any of its calls failed. */
function mergeStatus(previous: ToolActivityStatus | undefined, status: ToolActivityStatus): ToolActivityStatus {
	if (previous === undefined || previous === status) return status;
	if (previous === "running" || status === "running") return "running";
	return "error";
}

function failedCount(summary: KindSummary): number {
	let failed = summary.failedCalls;
	for (const status of summary.files.values()) {
		if (status === "error") failed++;
	}
	return failed;
}

function firstError(activities: readonly ToolActivity[]): string | undefined {
	for (const activity of activities) {
		if (activity.status === "error" && activity.error) return activity.error.split("\n")[0];
	}
	return undefined;
}

const VERBS: Record<ActivityKind, { running: string; done: string }> = {
	explore: { running: "Exploring", done: "Explored" },
	edit: { running: "Editing", done: "Edited" },
	run: { running: "Running", done: "Ran" },
	delegate: { running: "Delegating", done: "Delegated" },
	other: { running: "Calling", done: "Called" },
};

const MAX_TARGETS = 3;

/** Space the target list needs at least to be worth showing; below it only verb and counts remain. */
const MIN_TARGET_WIDTH = 4;

/** `● Verb counts (a · b · c +K)`; targets shrink first so the verb and counts survive narrow widths. */
function summaryLine(summary: KindSummary, hint: string, pad: string, contentWidth: number): string {
	const failed = failedCount(summary);
	const bulletColor = summary.running ? "warning" : failed > 0 ? "error" : "success";
	const verb = summary.running ? VERBS[summary.kind].running : VERBS[summary.kind].done;
	const counts = failed > 0 ? `${countText(summary)}, ${failed} failed` : countText(summary);
	const head = `${theme.fg(bulletColor, "●")} ${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("muted", counts)}`;

	const overflow = summary.targets.length > MAX_TARGETS ? ` +${summary.targets.length - MAX_TARGETS}` : "";
	// " (" and ")" around the targets.
	const targetWidth = contentWidth - visibleWidth(head) - visibleWidth(hint) - 3 - visibleWidth(overflow);
	const targets =
		targetWidth >= MIN_TARGET_WIDTH
			? theme.fg(
					"muted",
					` (${truncateToWidth(summary.targets.slice(0, MAX_TARGETS).join(" · "), targetWidth, "…")}${overflow})`,
				)
			: "";
	return pad + truncateToWidth(head + targets + hint, contentWidth, "…");
}

function countText(summary: KindSummary): string {
	switch (summary.kind) {
		case "explore": {
			const parts: string[] = [];
			if (summary.files.size > 0) parts.push(plural(summary.files.size, "file", "files"));
			if (summary.calls > 0) parts.push(plural(summary.calls, "search", "searches"));
			return parts.join(", ");
		}
		case "edit":
			return plural(summary.files.size, "file", "files");
		case "run":
			return plural(summary.calls, "command", "commands");
		case "delegate":
			return plural(summary.calls, "task", "tasks");
		case "other":
			return plural(summary.calls, "tool", "tools");
	}
}

function plural(count: number, singular: string, pluralForm: string): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}
