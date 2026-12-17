import { setKeybindings, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { ToolGroupComponent } from "../src/modes/interactive/components/tool-group.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const CWD = "/work/project";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

function member(toolName: string, args: unknown, tui = createFakeTui()): ToolExecutionComponent {
	return new ToolExecutionComponent(toolName, `${toolName}-${Math.random()}`, args, {}, undefined, tui, CWD);
}

function finish(component: ToolExecutionComponent, text = "ok", isError = false, details?: unknown): void {
	component.updateResult({ content: [{ type: "text", text }], details, isError });
}

function group(...members: ToolExecutionComponent[]): ToolGroupComponent {
	const result = new ToolGroupComponent(CWD, createFakeTui(), 1);
	for (const m of members) result.addMember(m);
	return result;
}

function plain(component: ToolGroupComponent, width = 120): string[] {
	return component.render(width).map((line) => stripAnsi(line));
}

function click(y: number, x = 2, width = 120): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: 100,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

describe("ToolGroupComponent", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	describe("summary lines", () => {
		test("renders one line per consecutive kind run with done verbs, counts and targets", () => {
			const calls = [
				member("read", { path: "/work/project/a.ts" }),
				member("read", { path: "b.ts" }),
				member("bash", { command: "git status\necho" }),
				member("bash", { command: "git log -n 3" }),
				member("edit", { path: "demo.py", edits: [] }),
				member("task", { tasks: [{ name: "Scout", task: "look" }] }),
				member("mcp__docs__search", { query: "x" }),
			];
			for (const call of calls) finish(call);
			expect(plain(group(...calls))).toEqual([
				"",
				" ● Explored 2 files (a.ts · b.ts)",
				" ● Ran 2 commands (git status · git log -n 3)",
				" ● Edited 1 file (demo.py)",
				" ● Delegated 1 task (Scout)",
				" ● Called 1 tool (mcp__docs__search) (ctrl+o to expand)",
			]);
		});

		test("starts a new summary line when a kind repeats after another kind", () => {
			const calls = [
				member("bash", { command: "cmd1" }),
				member("bash", { command: "cmd2" }),
				member("bash", { command: "cmd3" }),
				member("bash", { command: "cmd4" }),
				member("bash", { command: "cmd5" }),
				member("bash", { command: "cmd6" }),
				member("bash", { command: "cmd7" }),
				member("bash", { command: "cmd8" }),
				member("edit", { path: "a.ts", edits: [] }),
				member("edit", { path: "b.ts", edits: [] }),
				member("bash", { command: "cmd9" }),
				member("bash", { command: "cmd10" }),
			];
			for (const call of calls) finish(call);
			expect(plain(group(...calls))).toEqual([
				"",
				" ● Ran 8 commands (cmd1 · cmd2 · cmd3 +5)",
				" ● Edited 2 files (a.ts · b.ts)",
				" ● Ran 2 commands (cmd9 · cmd10) (ctrl+o to expand)",
			]);
		});

		test("uses running verbs and a warning bullet while a call of that kind runs", () => {
			const done = member("read", { path: "a.ts" });
			finish(done);
			const calls = [
				done,
				member("grep", { pattern: "greet" }),
				member("edit", { path: "x.py" }),
				member("bash", { command: "make" }),
				member("task", { tasks: [{ name: "Scout", task: "t" }] }),
				member("other_tool", {}),
			];
			const component = group(...calls);
			const lines = plain(component);
			expect(lines.slice(1).map((line) => line.split(" (")[0])).toEqual([
				" ● Exploring 1 file, 1 search",
				" ● Editing 1 file",
				" ● Running 1 command",
				" ● Delegating 1 task",
				" ● Calling 1 tool",
			]);
			expect(component.render(120)[1]).toContain(theme.fg("warning", "●"));
		});

		test("counts files and searches separately and shows +K beyond three targets", () => {
			const calls = [
				member("read", { path: "a.ts" }),
				member("grep", { pattern: "foo" }),
				member("ls", { path: "src" }),
				member("find", { pattern: "*.py" }),
				member("read", { path: "c.ts" }),
			];
			for (const call of calls) finish(call);
			expect(plain(group(...calls))[1]).toMatch(/^ ● Explored 3 files, 2 searches \(a\.ts · foo · src \+2\) \(/);
		});

		test("counts a file read or edited twice once, and searches and commands per call", () => {
			const calls = [
				member("read", { path: "a.ts" }),
				member("read", { path: "/work/project/a.ts" }),
				member("grep", { pattern: "foo" }),
				member("grep", { pattern: "foo" }),
				member("edit", { path: "a.ts" }),
				member("write", { path: "a.ts" }),
				member("bash", { command: "make" }),
				member("bash", { command: "make" }),
			];
			for (const call of calls) finish(call);
			const lines = plain(group(...calls));
			expect(lines[1]).toBe(" ● Explored 1 file, 2 searches (a.ts · foo · foo)");
			expect(lines[2]).toBe(" ● Edited 1 file (a.ts)");
			expect(lines[3]).toMatch(/^ ● Ran 2 commands \(make · make\) \(/);
		});

		test("a repeated file is running while any of its calls runs and failed if any failed", () => {
			const first = member("edit", { path: "a.ts" });
			const second = member("edit", { path: "a.ts" });
			finish(first, "no match", true);
			const component = group(first, second);
			expect(plain(component)[1]).toMatch(/^ ● Editing 1 file \(a\.ts\)/);
			finish(second);
			expect(plain(component)[1]).toMatch(/^ ● Edited 1 file, 1 failed \(a\.ts\)/);
		});

		test("truncates targets first so verb and counts survive a narrow width", () => {
			const calls = [
				member("bash", { command: "npm run check -- --very-long-flag-name" }),
				member("bash", { command: "git log --oneline --graph --all" }),
			];
			for (const call of calls) finish(call);
			const component = group(...calls);
			for (const width of [60, 40, 30]) {
				const line = plain(component, width)[1];
				expect(line.startsWith(" ● Ran 2 commands"), `${width}: ${line}`).toBe(true);
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			expect(plain(component, 60)[1]).toContain("…");
		});

		test("puts the expand hint on the last summary line only", () => {
			const read = member("read", { path: "a.ts" });
			const bash = member("bash", { command: "ls" });
			finish(read);
			finish(bash);
			const lines = plain(group(read, bash));
			expect(lines[1]).not.toContain("to expand");
			expect(lines[2]).toContain("to expand");
		});

		test("marks failures with a red bullet, a failed count and the first error line", () => {
			const ok = member("bash", { command: "git status" });
			const failed = member("bash", { command: "make" });
			finish(ok);
			finish(failed, "exit code 2\nmore output", true);
			const component = group(ok, failed);
			const lines = plain(component);
			expect(lines[1]).toMatch(/^ ● Ran 2 commands, 1 failed \(git status · make\)/);
			expect(lines[2]).toBe("   exit code 2");
			expect(lines).toHaveLength(3);
			const raw = component.render(120);
			expect(raw[1]).toContain(theme.fg("error", "●"));
			expect(raw[2]).toContain(theme.fg("error", "  exit code 2"));
		});

		test("summarizes a codemode call by its nested calls", () => {
			const script = member("codemode", { code: "..." });
			const details: CodemodeToolDetails = {
				calls: [
					{ id: "c/1", name: "read", args: "{}", target: "/work/project/src/a.ts", status: "ok" },
					{ id: "c/2", name: "read", args: "{}", target: "b.ts", status: "ok" },
					{ id: "c/3", name: "bash", args: "{}", target: "npm test", status: "error", error: "boom" },
				],
			};
			finish(script, "done", false, details);
			const lines = plain(group(script));
			expect(lines[1]).toBe(" ● Explored 2 files (src/a.ts · b.ts)");
			expect(lines[2]).toMatch(/^ ● Ran 1 command, 1 failed \(npm test\) \(/);
			expect(lines[3]).toBe("   boom");
		});

		test("follows member updates after rendering", () => {
			const bash = member("bash", { command: "make" });
			const component = group(bash);
			expect(plain(component)[1]).toMatch(/^ ● Running 1 command/);
			finish(bash);
			expect(plain(component)[1]).toMatch(/^ ● Ran 1 command/);
		});
	});

	describe("expanded", () => {
		test("renders the summary, then each member behind a gutter at reduced width", () => {
			const read = member("read", { path: "a.ts" });
			const bash = member("bash", { command: "ls" });
			finish(read, "alpha");
			finish(bash, "beta");
			const component = group(read, bash);
			component.setExpanded(true);
			const lines = plain(component, 80);
			expect(lines[0]).toBe("");
			expect(lines[2]).toContain("to collapse");
			const memberLines = [...read.render(77), ...bash.render(77)].map((line) => stripAnsi(line));
			expect(lines.slice(3)).toEqual(memberLines.map((line) => ` │ ${line}`));
			expect(lines.join("\n")).toContain("alpha");
			expect(lines.join("\n")).toContain("beta");
		});

		test("does not render members while collapsed", () => {
			const read = member("read", { path: "a.ts" });
			finish(read);
			const render = vi.spyOn(read, "render");
			const component = group(read);
			component.render(80);
			expect(render).not.toHaveBeenCalled();
			component.setExpanded(true);
			component.render(80);
			expect(render).toHaveBeenCalled();
		});

		test("setExpanded propagates to members, also to members added later", () => {
			const first = member("read", { path: "a.ts" });
			const spy = vi.spyOn(first, "setExpanded");
			const component = group(first);
			component.setExpanded(true);
			expect(component.isExpanded()).toBe(true);
			expect(spy).toHaveBeenLastCalledWith(true);
			const second = member("read", { path: "b.ts" });
			const secondSpy = vi.spyOn(second, "setExpanded");
			component.addMember(second);
			expect(secondSpy).toHaveBeenLastCalledWith(true);
			component.setExpanded(false);
			expect(spy).toHaveBeenLastCalledWith(false);
			expect(secondSpy).toHaveBeenLastCalledWith(false);
		});

		test("reuses its lines while nothing changed", () => {
			const read = member("read", { path: "a.ts" });
			finish(read);
			const component = group(read);
			component.setExpanded(true);
			expect(component.render(80)).toBe(component.render(80));
		});
	});

	describe("mouse", () => {
		test("a click on the summary toggles the group", () => {
			const read = member("read", { path: "a.ts" });
			finish(read);
			const component = group(read);
			component.render(120);
			expect(component.handleMouse(click(0))).toBeUndefined();
			expect(component.handleMouse(click(1))).toEqual({ handled: true });
			expect(component.isExpanded()).toBe(true);
			expect(plain(component)[1]).toContain("to collapse");
			component.handleMouse(click(1));
			expect(component.isExpanded()).toBe(false);
		});

		test("forwards clicks in the expanded member area to that member", () => {
			const tui = createFakeTui();
			const first = new ToolExecutionComponent(
				"read",
				"r1",
				{ path: "a.ts" },
				{},
				createReadToolDefinition(CWD),
				tui,
				CWD,
			);
			const second = new ToolExecutionComponent(
				"read",
				"r2",
				{ path: "b.ts" },
				{},
				createReadToolDefinition(CWD),
				tui,
				CWD,
			);
			finish(first, "one");
			finish(second, "two");
			const component = group(first, second);
			component.setExpanded(true);
			const lines = plain(component, 80);
			const secondStart = 2 + first.render(77).length;
			const secondContent = lines.findIndex((line, index) => index > secondStart && line.includes("two"));
			const spy = vi.spyOn(second, "setExpanded");
			const result = component.handleMouse(click(secondContent, 6, 80));
			expect(result).toMatchObject({ handled: true });
			expect(spy).toHaveBeenCalledWith(false);
			expect(component.isExpanded()).toBe(true);
			// The gutter itself is not clickable.
			expect(component.handleMouse(click(secondContent, 1, 80))).toBeUndefined();
		});
	});
});
