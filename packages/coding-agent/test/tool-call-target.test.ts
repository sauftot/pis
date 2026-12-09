import { describe, expect, it } from "vitest";
import { toolCallTarget } from "../src/core/tools/tool-call-target.ts";

describe("toolCallTarget", () => {
	it("returns the path of file tools as given", () => {
		expect(toolCallTarget("read", { path: "src/a.ts", offset: 3 })).toBe("src/a.ts");
		expect(toolCallTarget("ls", { path: "/abs/dir" })).toBe("/abs/dir");
		expect(toolCallTarget("edit", { path: "b.ts", edits: [] })).toBe("b.ts");
		expect(toolCallTarget("write", { path: "c.ts", content: "x" })).toBe("c.ts");
	});

	it("returns the pattern of search tools", () => {
		expect(toolCallTarget("grep", { pattern: "foo\\(", path: "src" })).toBe("foo\\(");
		expect(toolCallTarget("find", { pattern: "*.ts" })).toBe("*.ts");
	});

	it("returns the first line of shell commands", () => {
		expect(toolCallTarget("bash", { command: "git status\ngit log -n 3" })).toBe("git status");
		expect(toolCallTarget("powershell", { command: "Get-ChildItem" })).toBe("Get-ChildItem");
	});

	it("returns task names, falling back to the agent type", () => {
		expect(
			toolCallTarget("task", {
				tasks: [{ name: "Scout", task: "look" }, { agent: "worker", task: "do" }, { task: "unnamed" }],
			}),
		).toBe("Scout, worker");
		expect(toolCallTarget("task", { tasks: [] })).toBeUndefined();
		expect(toolCallTarget("message_agent", { to: "Scout", message: "hi" })).toBe("Scout");
		expect(toolCallTarget("list_agents", { scope: "all" })).toBeUndefined();
	});

	it("returns undefined for unknown tools and malformed arguments", () => {
		expect(toolCallTarget("mcp__docs__search", { path: "x" })).toBeUndefined();
		expect(toolCallTarget("read", undefined)).toBeUndefined();
		expect(toolCallTarget("read", "src/a.ts")).toBeUndefined();
		expect(toolCallTarget("read", { path: 42 })).toBeUndefined();
		expect(toolCallTarget("task", { tasks: "Scout" })).toBeUndefined();
		expect(toolCallTarget("bash", {})).toBeUndefined();
	});
});
