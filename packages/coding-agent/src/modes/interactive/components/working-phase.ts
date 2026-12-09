// Times what the agent is doing (thinking, running a tool) for the working indicator of the summary chat style.

import { CODEMODE_TOOL_NAME } from "../../../extensions/codemode/tool.ts";
import { classifyToolCall } from "./tool-activity.ts";

/** One timed phase: a thinking block being written, or one tool call executing. */
interface Phase {
	label: string;
	startedAt: number;
}

/**
 * Tracks the phases in flight and reports the latest one as `Thinking... 12s` or `Running command... 18s`.
 * A tool call wins over thinking; of several tool calls the one started last is shown.
 */
export class WorkingPhaseClock {
	private readonly onMessage: (message: string | undefined) => void;
	private thinking: Phase | undefined;
	/** Executing tool calls by id, in start order. */
	private readonly tools = new Map<string, Phase>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private shown: { phase: Phase; seconds: number } | undefined;
	private message: string | undefined;

	/** `onMessage` receives each new message, and undefined once nothing is timed any more. */
	constructor(onMessage: (message: string | undefined) => void) {
		this.onMessage = onMessage;
	}

	/** The message of the phase shown, or undefined when nothing is timed. */
	getMessage(): string | undefined {
		return this.message;
	}

	/** Note whether the streaming message ends in a thinking block; the thinking time starts when it first does. */
	setThinking(thinking: boolean): void {
		if (thinking === (this.thinking !== undefined)) return;
		this.thinking = thinking ? { label: "Thinking", startedAt: Date.now() } : undefined;
		this.update();
	}

	/** Start timing a tool call, labeled by {@link toolPhaseLabel}. */
	toolStarted(toolCallId: string, toolName: string): void {
		this.tools.set(toolCallId, { label: toolPhaseLabel(toolName), startedAt: Date.now() });
		this.update();
	}

	/** Stop timing a tool call; unknown ids are ignored. */
	toolEnded(toolCallId: string): void {
		if (this.tools.delete(toolCallId)) this.update();
	}

	/** Forget every phase and stop the timer. */
	reset(): void {
		this.thinking = undefined;
		this.tools.clear();
		this.update();
	}

	private update(): void {
		const phase = this.currentPhase();
		if (!phase) {
			if (this.timer) clearInterval(this.timer);
			this.timer = undefined;
			this.shown = undefined;
			this.setMessage(undefined);
			return;
		}
		if (!this.timer) {
			// Twice a second, so the shown seconds lag a phase's start by at most half a second.
			this.timer = setInterval(() => this.update(), 500);
			this.timer.unref();
		}
		const seconds = Math.floor((Date.now() - phase.startedAt) / 1000);
		// The message string is built only when the phase or its second changes.
		if (this.shown?.phase === phase && this.shown.seconds === seconds) return;
		this.shown = { phase, seconds };
		this.setMessage(`${phase.label}... ${formatSeconds(seconds)}`);
	}

	private currentPhase(): Phase | undefined {
		let latest: Phase | undefined;
		for (const phase of this.tools.values()) latest = phase;
		return latest ?? this.thinking;
	}

	private setMessage(message: string | undefined): void {
		if (message === this.message) return;
		this.message = message;
		this.onMessage(message);
	}
}

/** The working label of a tool call, by the kind of activity its summary line counts it as. */
export function toolPhaseLabel(toolName: string): string {
	// The kind depends on the tool name only; arguments and cwd only shape the target, which is not shown.
	const [activity] = classifyToolCall({ toolName, args: undefined, status: "running", details: undefined }, "");
	switch (activity.kind) {
		case "explore":
			return "Exploring";
		case "edit":
			return "Editing";
		case "run":
			return toolName === CODEMODE_TOOL_NAME ? "Running script" : "Running command";
		case "delegate":
			return "Delegating";
		case "other":
			return `Calling ${toolName}`;
	}
}

function formatSeconds(seconds: number): string {
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
