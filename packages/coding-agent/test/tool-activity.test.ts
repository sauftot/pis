import { describe, expect, it } from "vitest";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { classifyToolCall, type ToolCallInput } from "../src/modes/interactive/components/tool-activity.ts";

const CWD = "/work/project";

function call(toolName: string, args: unknown, overrides: Partial<ToolCallInput> = {}): ToolCallInput {
	return { toolName, args, status: "ok", details: undefined, ...overrides };
}

describe("classifyToolCall", () => {
	it("classifies each built-in tool", () => {
		const cases: Array<[ToolCallInput, unknown]> = [
			[call("read", { path: "src/a.ts" }), { kind: "explore", explore: "file", target: "src/a.ts", status: "ok" }],
			[call("ls", { path: "src" }), { kind: "explore", explore: "file", target: "src", status: "ok" }],
			[call("grep", { pattern: "greet" }), { kind: "explore", explore: "search", target: "greet", status: "ok" }],
			[call("find", { pattern: "*.py" }), { kind: "explore", explore: "search", target: "*.py", status: "ok" }],
			[call("edit", { path: "demo.py", edits: [] }), { kind: "edit", target: "demo.py", status: "ok" }],
			[call("write", { path: "new.py", content: "" }), { kind: "edit", target: "new.py", status: "ok" }],
			[call("bash", { command: "git status\necho done" }), { kind: "run", target: "git status", status: "ok" }],
			[call("powershell", { command: "dir" }), { kind: "run", target: "dir", status: "ok" }],
			[
				call("task", { tasks: [{ name: "Scout", task: "look" }] }),
				{ kind: "delegate", target: "Scout", status: "ok" },
			],
			[call("message_agent", { to: "Scout", message: "hi" }), { kind: "delegate", target: "Scout", status: "ok" }],
			[call("list_agents", {}), { kind: "delegate", target: "list_agents", status: "ok" }],
		];
		for (const [input, expected] of cases) {
			expect(classifyToolCall(input, CWD), input.toolName).toEqual([expected]);
		}
	});

	it("classifies unknown tools as other, targeted by tool name", () => {
		expect(classifyToolCall(call("mcp__docs__search", { query: "x" }), CWD)).toEqual([
			{ kind: "other", target: "mcp__docs__search", status: "ok" },
		]);
	});

	it("makes file targets relative to cwd and keeps paths outside cwd absolute", () => {
		const targets = ["/work/project/src/a.ts", "/work/project", "/work/other/b.ts", "/etc/hosts", "./c.ts"].map(
			(path) => classifyToolCall(call("read", { path }), CWD)[0].target,
		);
		expect(targets).toEqual(["src/a.ts", ".", "/work/other/b.ts", "/etc/hosts", "./c.ts"]);
		expect(classifyToolCall(call("edit", { path: "/work/project/x.py" }), CWD)[0].target).toBe("x.py");
	});

	it("carries the status and keeps the error text only on failed calls", () => {
		expect(classifyToolCall(call("bash", { command: "make" }, { status: "running" }), CWD)).toEqual([
			{ kind: "run", target: "make", status: "running" },
		]);
		expect(classifyToolCall(call("bash", { command: "make" }, { status: "error", error: "exit 2" }), CWD)).toEqual([
			{ kind: "run", target: "make", status: "error", error: "exit 2" },
		]);
		expect(classifyToolCall(call("bash", { command: "make" }, { status: "ok", error: "ignored" }), CWD)).toEqual([
			{ kind: "run", target: "make", status: "ok" },
		]);
	});

	it("expands a codemode call into one activity per nested call", () => {
		const details: CodemodeToolDetails = {
			calls: [
				{ id: "c/1", name: "read", args: "{}", target: "/work/project/demo.py", status: "ok" },
				{ id: "c/2", name: "grep", args: "{}", target: "greet", status: "running" },
				{ id: "c/3", name: "bash", args: "{}", target: "npm test", status: "error", error: "1 failed" },
				{ id: "c/4", name: "edit", args: "{}", target: "demo.py", status: "cancelled" },
				{ id: "c/5", name: "models.classify", args: "openai/x", status: "ok" },
			],
		};
		expect(classifyToolCall(call("codemode", { code: "..." }, { status: "running", details }), CWD)).toEqual([
			{ kind: "explore", explore: "file", target: "demo.py", status: "ok" },
			{ kind: "explore", explore: "search", target: "greet", status: "running" },
			{ kind: "run", target: "npm test", status: "error", error: "1 failed" },
			{ kind: "edit", target: "demo.py", status: "error" },
			{ kind: "other", target: "models.classify", status: "ok" },
		]);
	});

	it("shows a codemode script without nested calls as one run of the script", () => {
		expect(classifyToolCall(call("codemode", { code: "return 1" }), CWD)).toEqual([
			{ kind: "run", target: "script", status: "ok" },
		]);
		expect(
			classifyToolCall(
				call("codemode", { code: "throw 1" }, { status: "error", error: "Script failed", details: { calls: [] } }),
				CWD,
			),
		).toEqual([{ kind: "run", target: "script", status: "error", error: "Script failed" }]);
	});

	it("adds the running script when it runs on after all its nested calls finished", () => {
		const details: CodemodeToolDetails = {
			calls: [{ id: "c/1", name: "read", args: "{}", target: "a.ts", status: "ok" }],
		};
		expect(classifyToolCall(call("codemode", { code: "..." }, { status: "running", details }), CWD)).toEqual([
			{ kind: "explore", explore: "file", target: "a.ts", status: "ok" },
			{ kind: "run", target: "script", status: "running" },
		]);
	});

	it("adds the failed script with its error when every nested call succeeded", () => {
		const details: CodemodeToolDetails = {
			calls: [{ id: "c/1", name: "read", args: "{}", target: "a.ts", status: "ok" }],
		};
		expect(
			classifyToolCall(call("codemode", { code: "..." }, { status: "error", error: "TypeError: x", details }), CWD),
		).toEqual([
			{ kind: "explore", explore: "file", target: "a.ts", status: "ok" },
			{ kind: "run", target: "script", status: "error", error: "TypeError: x" },
		]);
	});

	it("adds no script activity when a nested call already shows the script's state", () => {
		const details: CodemodeToolDetails = {
			calls: [{ id: "c/1", name: "bash", args: "{}", target: "make", status: "error", error: "boom" }],
		};
		expect(
			classifyToolCall(call("codemode", { code: "..." }, { status: "error", error: "Script failed", details }), CWD),
		).toEqual([{ kind: "run", target: "make", status: "error", error: "boom" }]);
	});
});
