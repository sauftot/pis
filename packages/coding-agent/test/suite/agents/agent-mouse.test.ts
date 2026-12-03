import { setKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ActivityEntry, RosterRow } from "../../../src/core/agents/index.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { AgentHubComponent } from "../../../src/modes/interactive/agents/agent-hub.ts";
import { formatAgentsLineWithTargets, hitTestAgentsLine } from "../../../src/modes/interactive/agents/agents-line.ts";
import { FooterComponent } from "../../../src/modes/interactive/components/footer.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

initTheme("dark");
setKeybindings(KeybindingsManager.create());

function mouse(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: overrides.x ?? 0,
		screenY: overrides.y ?? 0,
		width: 100,
		height: 20,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

function makeRow(id: string, overrides: Partial<RosterRow> = {}): RosterRow {
	return {
		id,
		kind: "sub",
		depth: 0,
		parentId: "main",
		status: "running",
		agent: "worker",
		task: `task for ${id}`,
		activity: undefined,
		createdAt: 1000,
		lastActivity: 1000,
		sessionFile: null,
		...overrides,
	};
}

describe("mouse click-to-focus on agents line and Hub (phase 6d)", () => {
	it("maps cell columns on the overview agents line to focus, hub, and next actions", () => {
		const rows = [makeRow("Scout"), makeRow("Wren", { status: "idle" })];
		const layout = formatAgentsLineWithTargets({ rows, focusedId: undefined, width: 120 });
		expect(layout).toBeDefined();

		const scoutTarget = layout!.targets.find((t) => t.action.type === "focus" && t.action.id === "Scout");
		const wrenTarget = layout!.targets.find((t) => t.action.type === "focus" && t.action.id === "Wren");
		const hubTarget = layout!.targets.find((t) => t.action.type === "hub");
		const nextTarget = layout!.targets.find((t) => t.action.type === "next");

		expect(scoutTarget).toBeDefined();
		expect(wrenTarget).toBeDefined();
		expect(hubTarget).toBeDefined();
		expect(nextTarget).toBeDefined();

		expect(hitTestAgentsLine(layout, scoutTarget!.startX)).toEqual({ type: "focus", id: "Scout" });
		expect(hitTestAgentsLine(layout, wrenTarget!.startX + 1)).toEqual({ type: "focus", id: "Wren" });
		expect(hitTestAgentsLine(layout, hubTarget!.startX)).toEqual({ type: "hub" });
		expect(hitTestAgentsLine(layout, nextTarget!.startX)).toEqual({ type: "next" });
	});

	it("maps clicks on the focused agents line to main, unread notice, hub, and interrupt", () => {
		const rows = [makeRow("Scout"), makeRow("Wren", { unread: 1 })];
		const layout = formatAgentsLineWithTargets({ rows, focusedId: "Scout", width: 140 });
		expect(layout).toBeDefined();

		const mainTargets = layout!.targets.filter((t) => t.action.type === "main");
		const interruptTarget = layout!.targets.find((t) => t.action.type === "interrupt");
		// Both the unread reports banner and the "back to main" hint return to main.
		expect(mainTargets.length).toBeGreaterThanOrEqual(2);
		expect(interruptTarget).toBeDefined();
		expect(hitTestAgentsLine(layout, mainTargets[0]!.startX)).toEqual({ type: "main" });
		expect(hitTestAgentsLine(layout, interruptTarget!.startX)).toEqual({ type: "interrupt" });
	});

	it("dispatches row-0 clicks on FooterComponent to the agents line click handler", () => {
		const fakeSession = {
			state: { model: undefined, thinkingLevel: "off" },
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionName: () => undefined,
				getEntryCount: () => 0,
				getSessionId: () => "s1",
				getLeafId: () => null,
				getEntries: () => [],
			},
			getContextUsage: () => undefined,
			modelRuntime: { isUsingSubscription: () => false },
		};
		const fakeFooterData = {
			getGitBranch: () => null,
			getAvailableProviderCount: () => 1,
			getExtensionStatuses: () => new Map<string, string>(),
			onBranchChange: () => () => {},
		};
		const footer = new FooterComponent(fakeSession as never, fakeFooterData as never);
		const onClick = vi.fn().mockReturnValue(true);
		footer.setAgentsLine(() => "agents ● Scout");
		footer.setAgentsLineClick(onClick);
		footer.render(80);

		expect(footer.handleMouse(mouse({ type: "press", x: 9, y: 0 }))).toEqual({ handled: true, render: false });
		expect(footer.handleMouse(mouse({ type: "click", x: 9, y: 0 }))).toEqual({ handled: true });
		expect(onClick).toHaveBeenCalledWith(9);

		// Clicks on lines below the agents line are ignored.
		expect(footer.handleMouse(mouse({ type: "click", x: 9, y: 1 }))).toBeUndefined();
	});

	it("handles click-to-focus, tab switching, activity click-to-focus, advisor clicks, and wheel scroll in AgentHubComponent", async () => {
		const rows = [
			makeRow("Scout"),
			makeRow("Wren", { status: "idle" }),
			makeRow("advisor:notes", { kind: "advisor", agent: "advisor", status: "parked" }),
		];
		const activity: ActivityEntry[] = [
			{ seq: 1, at: 1000, agentId: "Scout", kind: "tool", text: "grep auth" },
			{ seq: 2, at: 2000, agentId: "Wren", kind: "response", text: "finished billing" },
		];
		const focus = vi.fn().mockResolvedValue(undefined);
		const close = vi.fn();
		const hub = new AgentHubComponent({
			getRows: () => rows,
			getActivity: () => activity,
			getMainStatus: () => "idle",
			getFocusedId: () => undefined,
			now: () => 5000,
			requestRender: vi.fn(),
			actions: {
				focus,
				message: vi.fn().mockResolvedValue("ok"),
				interrupt: vi.fn().mockResolvedValue("ok"),
				kill: vi.fn().mockResolvedValue("ok"),
				revive: vi.fn().mockResolvedValue("ok"),
				close,
			},
		});

		hub.render(100);

		// Rows start at y=4: y=4 is Scout, y=5 is Wren, y=6 is advisor:notes.
		hub.handleMouse(mouse({ type: "press", x: 10, y: 5 }));
		hub.handleMouse(mouse({ type: "click", x: 10, y: 5 }));
		await Promise.resolve();
		expect(focus).toHaveBeenCalledWith("Wren");
		expect(close).toHaveBeenCalledTimes(1);

		// Clicking an advisor row selects it without focusing or closing.
		focus.mockClear();
		close.mockClear();
		hub.handleMouse(mouse({ type: "press", x: 10, y: 6 }));
		hub.handleMouse(mouse({ type: "click", x: 10, y: 6 }));
		await Promise.resolve();
		expect(focus).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();

		// Clicking the Activity tab (row 2, after `[Agents] `) switches views.
		// ` [Agents]  Activity 2 ` -> `[Agents]` is cols 1..9, ` Activity 2 ` starts at col 10.
		hub.handleMouse(mouse({ type: "click", x: 12, y: 2 }));
		hub.render(100);

		// Row 4 is first activity entry (Scout), row 5 is second (Wren).
		hub.handleMouse(mouse({ type: "press", x: 10, y: 4 }));
		hub.handleMouse(mouse({ type: "click", x: 10, y: 4 }));
		await Promise.resolve();
		expect(focus).toHaveBeenCalledWith("Scout");

		// Mouse wheel moves selection.
		const wheelResult = hub.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 1, x: 10, y: 4 }));
		expect(wheelResult).toEqual({ handled: true });
	});
});
