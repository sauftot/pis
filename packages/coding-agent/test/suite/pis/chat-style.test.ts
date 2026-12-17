// The summary chat style in the real InteractiveMode: grouping rule, rebuilds, agent focus and runtime toggling.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { Container } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { ToolGroupComponent } from "../../../src/modes/interactive/components/tool-group.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { bootAgentsRuntime } from "../agents/agents-runtime.ts";
import { getMessageText } from "../harness.ts";

const ALT_M = "\x1bm";
const ALT_NEXT = "\x1b.";
const ENTER = "\r";

type Respond = (context: {
	messages: Array<{ role: string; content: unknown }>;
}) => ReturnType<typeof fauxAssistantMessage>;

/** The chat's tool rows, groups and assistant messages, as short labels. */
function chatShape(mode: InteractiveMode): string[] {
	return chatContainer(mode).children.flatMap((child) => {
		if (child instanceof ToolGroupComponent) {
			return [`group(${child.getMembers().map((member) => member.getToolName())})`];
		}
		if (child instanceof ToolExecutionComponent) return [`row(${child.getToolName()})`];
		if (child instanceof AssistantMessageComponent) return [child.hasVisibleContent() ? "text" : "empty"];
		return [];
	});
}

function chatContainer(mode: InteractiveMode): Container {
	return Reflect.get(mode, "chatContainer") as Container;
}

function callPrivate(mode: InteractiveMode, name: string): void {
	(Reflect.get(mode, name) as (this: InteractiveMode) => void).call(mode);
}

describe("summary chat style", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	beforeAll(() => initTheme("dark"));
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function start(options: { agentsEnabled: boolean; responses: Respond[] }) {
		const booted = await bootAgentsRuntime({ agentsEnabled: options.agentsEnabled });
		const cwd = booted.runtime.session.sessionManager.getCwd();
		writeFileSync(join(cwd, "a.txt"), "alpha\n");
		writeFileSync(join(cwd, "b.txt"), "beta\n");
		const terminal = new VirtualTerminal(130, 40);
		const mode = new InteractiveMode(booted.runtime, { terminal });
		cleanups.push(async () => {
			mode.stop("transcript");
			await booted.cleanup();
		});
		booted.faux.setResponses(options.responses);
		void mode.run();
		const screen = async () => stripAnsi((await terminal.flushAndGetViewport()).join("\n"));
		const waitForScreen = (text: string | RegExp) =>
			vi.waitFor(
				async () => {
					const out = await screen();
					if (typeof text === "string") expect(out).toContain(text);
					else expect(out).toMatch(text);
				},
				{ timeout: 8000 },
			);
		const type = (text: string) => {
			for (const ch of text) terminal.sendInput(ch);
			terminal.sendInput(ENTER);
		};
		const waitIdle = () =>
			vi.waitFor(() => expect(booted.runtime.session.isStreaming).toBe(false), { timeout: 8000 });
		await waitForScreen("/ commands");
		return { booted, mode, terminal, screen, waitForScreen, type, waitIdle };
	}

	/** Gate the read tool: it reports its start, then waits until released, then returns `slow-result`. */
	function gateReadTool(booted: Awaited<ReturnType<typeof bootAgentsRuntime>>) {
		let markStarted: () => void = () => {};
		let release: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tool = booted.runtime.session.agent.state.tools.find((candidate) => candidate.name === "read");
		if (!tool) throw new Error("no read tool");
		vi.spyOn(tool, "execute").mockImplementation(async () => {
			markStarted();
			await done;
			return { content: [{ type: "text", text: "slow-result" }], details: undefined };
		});
		return { started, release };
	}

	describe("grouping rule (D5)", () => {
		// A1 text + read, read; A2 only a write; A3 text + bash; A4 the answer.
		const threeTurns: Respond[] = [
			() =>
				fauxAssistantMessage(
					[
						fauxText("Let me look"),
						fauxToolCall("read", { path: "a.txt" }),
						fauxToolCall("read", { path: "b.txt" }),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage(fauxToolCall("write", { path: "c.txt", content: "c" }), { stopReason: "toolUse" }),
			() =>
				fauxAssistantMessage([fauxText("Now test"), fauxToolCall("bash", { command: "echo hi" })], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("All done"),
		];

		async function runThreeTurns() {
			const ui = await start({ agentsEnabled: false, responses: threeTurns });
			ui.type("rename it");
			await ui.waitForScreen("All done");
			await ui.waitIdle();
			return ui;
		}

		it("joins calls across an invisible assistant message and starts a new group after visible text", async () => {
			const { mode, screen } = await runThreeTurns();
			expect(chatShape(mode)).toEqual(["text", "group(read,read,write)", "empty", "text", "group(bash)", "text"]);
			const out = await screen();
			expect(out).toContain("● Explored 2 files (a.txt · b.txt)");
			expect(out).toContain("● Edited 1 file (c.txt)");
			expect(out).toContain("● Ran 1 command (echo hi)");
			expect(out).not.toContain("alpha");
		});

		it("rebuilds the same groups from the session as live streaming built", async () => {
			const { mode } = await runThreeTurns();
			const liveShape = chatShape(mode);
			const liveLines = chatContainer(mode).render(120).map(stripAnsi);
			callPrivate(mode, "renderCurrentSessionState");
			expect(chatShape(mode)).toEqual(liveShape);
			expect(chatContainer(mode).render(120).map(stripAnsi)).toEqual(liveLines);
		});

		it("renders every call as its own row in the explicit style", async () => {
			const ui = await start({ agentsEnabled: false, responses: threeTurns });
			ui.booted.runtime.session.settingsManager.setChatVerbosity("high");
			ui.type("rename it");
			await ui.waitForScreen("All done");
			await ui.waitIdle();
			expect(chatShape(ui.mode)).toEqual([
				"text",
				"row(read)",
				"row(read)",
				"empty",
				"row(write)",
				"text",
				"row(bash)",
				"text",
			]);
		});

		it("omits thinking across turns and aggregates consecutive runs of the same kind", async () => {
			const thinkingTurns: Respond[] = [
				() =>
					fauxAssistantMessage(
						[
							fauxThinking("first thought"),
							fauxToolCall("bash", { command: "echo 1" }),
							fauxToolCall("bash", { command: "echo 2" }),
						],
						{ stopReason: "toolUse" },
					),
				() =>
					fauxAssistantMessage([fauxThinking("second thought"), fauxToolCall("bash", { command: "echo 3" })], {
						stopReason: "toolUse",
					}),
				() =>
					fauxAssistantMessage(
						[
							fauxThinking("edit thought"),
							fauxToolCall("write", { path: "c.txt", content: "c" }),
							fauxToolCall("write", { path: "d.txt", content: "d" }),
						],
						{ stopReason: "toolUse" },
					),
				() =>
					fauxAssistantMessage([fauxThinking("verify thought"), fauxToolCall("bash", { command: "echo 4" })], {
						stopReason: "toolUse",
					}),
				() =>
					fauxAssistantMessage(
						[
							fauxThinking("comment thought"),
							fauxText("Halfway there"),
							fauxToolCall("bash", { command: "echo 5" }),
						],
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage([fauxThinking("final thought"), fauxText("Finished cleanly")]),
			];

			for (const hideThinkingBlock of [false, true]) {
				const ui = await start({ agentsEnabled: false, responses: thinkingTurns });
				if (hideThinkingBlock) {
					ui.booted.runtime.session.settingsManager.setHideThinkingBlock(true);
					Reflect.set(ui.mode, "hideThinkingBlock", true);
				}
				ui.type("run everything");
				await ui.waitForScreen("Finished cleanly");
				await ui.waitIdle();

				expect(chatShape(ui.mode)).toEqual([
					"empty",
					"group(bash,bash,bash,write,write,bash)",
					"empty",
					"empty",
					"empty",
					"text",
					"group(bash)",
					"text",
				]);

				const transcript = chatContainer(ui.mode).render(120).map(stripAnsi).join("\n");
				expect(transcript).not.toContain("Thinking...");
				expect(transcript).not.toContain("Thought");
				expect(transcript).not.toContain("first thought");
				expect(transcript).not.toContain("final thought");
				expect(transcript).toContain("● Ran 3 commands (echo 1 · echo 2 · echo 3)");
				expect(transcript).toContain("● Edited 2 files (c.txt · d.txt)");
				expect(transcript).toContain("● Ran 1 command (echo 4)");
				expect(transcript).toContain("Halfway there");
				expect(transcript).toContain("● Ran 1 command (echo 5)");
				expect(transcript).toContain("Finished cleanly");
			}
		});
	});

	describe("agent focus (D2)", () => {
		it("shows a focused subagent's calls as rows and main's as groups again on return", async () => {
			const respond: Respond = (context) => {
				const last = context.messages.at(-1);
				const lastText = last ? getMessageText(last) : "";
				const firstUser = getMessageText(context.messages.find((m) => m.role === "user") ?? { content: "" });
				if (firstUser.includes('You are agent "Scout"')) {
					if (last?.role === "toolResult") return fauxAssistantMessage("scout ready");
					return fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" });
				}
				if (last?.role === "user" && lastText.includes('Agent "Scout" finished')) {
					return fauxAssistantMessage("main noted scout");
				}
				if (last?.role === "toolResult") return fauxAssistantMessage("main spawned it");
				return fauxAssistantMessage(fauxToolCall("task", { tasks: [{ name: "Scout", task: "scout the repo" }] }), {
					stopReason: "toolUse",
				});
			};
			const { mode, terminal, type, waitForScreen, screen } = await start({
				agentsEnabled: true,
				responses: Array.from({ length: 10 }, () => respond),
			});
			type("delegate to a scout");
			await waitForScreen("main noted scout");
			expect(chatShape(mode)).toContain("group(task)");
			expect(chatShape(mode).some((label) => label.startsWith("row("))).toBe(false);

			terminal.sendInput(ALT_NEXT);
			await waitForScreen("▶ viewing Scout");
			await waitForScreen("scout ready");
			expect(chatShape(mode)).toContain("row(read)");
			expect(chatShape(mode).some((label) => label.startsWith("group("))).toBe(false);

			terminal.sendInput(ALT_M);
			await vi.waitFor(async () => expect(await screen()).not.toContain("▶ viewing Scout"), { timeout: 8000 });
			expect(chatShape(mode)).toContain("group(task)");
			expect(chatShape(mode).some((label) => label.startsWith("row("))).toBe(false);
		});
	});

	describe("toggling chatVerbosity during a tool call", () => {
		const slowRead: Respond[] = [
			() => fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage("finished reading"),
		];

		function setVerbosity(ui: Awaited<ReturnType<typeof start>>, verbosity: "high" | "medium"): void {
			// What the /settings item does on change.
			ui.booted.runtime.session.settingsManager.setChatVerbosity(verbosity);
			callPrivate(ui.mode, "rebuildTranscript");
		}

		it("keeps the pending call updating as a row after switching to high", async () => {
			const ui = await start({ agentsEnabled: false, responses: slowRead });
			const gate = gateReadTool(ui.booted);
			ui.type("read it");
			await gate.started;
			await ui.waitForScreen("● Exploring 1 file (a.txt)");

			setVerbosity(ui, "high");
			expect(chatShape(ui.mode)).toEqual(["empty", "row(read)"]);
			gate.release();
			await ui.waitForScreen("finished reading");
			const row = chatContainer(ui.mode).children.find((child) => child instanceof ToolExecutionComponent);
			expect(row?.getStatus()).toBe("ok");
			row?.setExpanded(true);
			expect(stripAnsi(row?.render(120).join("\n") ?? "")).toContain("slow-result");
		});

		it("keeps the pending call updating in a group after switching to medium", async () => {
			const ui = await start({ agentsEnabled: false, responses: slowRead });
			ui.booted.runtime.session.settingsManager.setChatVerbosity("high");
			const gate = gateReadTool(ui.booted);
			ui.type("read it");
			await gate.started;
			await ui.waitForScreen("read");
			expect(chatShape(ui.mode)).toEqual(["empty", "row(read)"]);

			setVerbosity(ui, "medium");
			expect(chatShape(ui.mode)).toEqual(["empty", "group(read)"]);
			await ui.waitForScreen("● Exploring 1 file (a.txt)");
			gate.release();
			await ui.waitForScreen("finished reading");
			await ui.waitForScreen("● Explored 1 file (a.txt)");
			const group = chatContainer(ui.mode).children.find((child) => child instanceof ToolGroupComponent);
			expect(group?.getMembers()[0]?.getStatus()).toBe("ok");
		});
	});

	describe("working indicator (5.6)", () => {
		it("names the running tool and its time in the summary style", async () => {
			const ui = await start({
				agentsEnabled: false,
				responses: [
					() => fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" }),
					() => fauxAssistantMessage("finished reading"),
				],
			});
			const gate = gateReadTool(ui.booted);
			ui.type("read it");
			await gate.started;
			await ui.waitForScreen(/Exploring\.\.\. \d+s/);
			gate.release();
			await ui.waitForScreen("finished reading");
			await ui.waitIdle();
			expect(await ui.screen()).not.toMatch(/Exploring\.\.\. \d+s/);
		});

		it("keeps the plain working message in the explicit style", async () => {
			const ui = await start({
				agentsEnabled: false,
				responses: [
					() => fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" }),
					() => fauxAssistantMessage("finished reading"),
				],
			});
			ui.booted.runtime.session.settingsManager.setChatVerbosity("high");
			const gate = gateReadTool(ui.booted);
			ui.type("read it");
			await gate.started;
			await ui.waitForScreen("Working");
			expect(await ui.screen()).not.toMatch(/Exploring\.\.\./);
			gate.release();
			await ui.waitForScreen("finished reading");
		});
	});
});
