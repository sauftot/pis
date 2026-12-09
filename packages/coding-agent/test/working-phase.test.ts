import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolPhaseLabel, WorkingPhaseClock } from "../src/modes/interactive/components/working-phase.ts";

describe("WorkingPhaseClock", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function clock() {
		const messages: Array<string | undefined> = [];
		const phases = new WorkingPhaseClock((message) => messages.push(message));
		return { phases, messages };
	}

	it("times thinking and reports once per second", () => {
		const { phases, messages } = clock();
		phases.setThinking(true);
		expect(phases.getMessage()).toBe("Thinking... 0s");
		vi.advanceTimersByTime(400);
		expect(messages).toEqual(["Thinking... 0s"]);
		vi.advanceTimersByTime(12_000);
		expect(phases.getMessage()).toBe("Thinking... 12s");
		expect(new Set(messages).size).toBe(messages.length);
		phases.setThinking(false);
		expect(phases.getMessage()).toBeUndefined();
		expect(messages.at(-1)).toBeUndefined();
	});

	it("shows the tool started last over thinking, and falls back when it ends", () => {
		const { phases } = clock();
		phases.setThinking(true);
		vi.advanceTimersByTime(3000);
		phases.toolStarted("t1", "bash");
		expect(phases.getMessage()).toBe("Running command... 0s");
		vi.advanceTimersByTime(2000);
		phases.toolStarted("t2", "read");
		expect(phases.getMessage()).toBe("Exploring... 0s");
		phases.toolEnded("t2");
		expect(phases.getMessage()).toBe("Running command... 2s");
		phases.toolEnded("t1");
		expect(phases.getMessage()).toBe("Thinking... 5s");
	});

	it("formats minutes", () => {
		const { phases } = clock();
		phases.toolStarted("t1", "bash");
		vi.advanceTimersByTime(65_000);
		expect(phases.getMessage()).toBe("Running command... 1m 5s");
	});

	it("stops its timer on reset and when nothing is timed", () => {
		const { phases } = clock();
		phases.toolStarted("t1", "bash");
		expect(vi.getTimerCount()).toBe(1);
		phases.toolStarted("t2", "read");
		expect(vi.getTimerCount()).toBe(1);
		phases.reset();
		expect(vi.getTimerCount()).toBe(0);
		expect(phases.getMessage()).toBeUndefined();
		phases.toolStarted("t3", "bash");
		phases.toolEnded("t3");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ignores ends of calls it does not time", () => {
		const { phases, messages } = clock();
		phases.toolEnded("unknown");
		expect(messages).toEqual([]);
	});
});

describe("toolPhaseLabel", () => {
	it("labels each activity kind like the group's running verbs", () => {
		expect(toolPhaseLabel("read")).toBe("Exploring");
		expect(toolPhaseLabel("grep")).toBe("Exploring");
		expect(toolPhaseLabel("edit")).toBe("Editing");
		expect(toolPhaseLabel("bash")).toBe("Running command");
		expect(toolPhaseLabel("codemode")).toBe("Running script");
		expect(toolPhaseLabel("task")).toBe("Delegating");
		expect(toolPhaseLabel("mcp__docs__search")).toBe("Calling mcp__docs__search");
	});
});
