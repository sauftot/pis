import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgentDefinition,
	AgentStore,
	AgentsHost,
	buildRoster,
	createAgentsApi,
	rowGlyph,
} from "../../../src/core/agents/index.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { AgentFocusController } from "../../../src/modes/interactive/agents/agent-focus-controller.ts";
import { AgentHubComponent } from "../../../src/modes/interactive/agents/agent-hub.ts";
import { formatAgentsLine } from "../../../src/modes/interactive/agents/agents-line.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createFakeHandle, type FakeHandle } from "./fake-handle.ts";

initTheme("dark");
setKeybindings(KeybindingsManager.create());

const worker: AgentDefinition = {
	name: "worker",
	description: "General purpose",
	tools: undefined,
	model: undefined,
	systemPrompt: "",
	source: "builtin",
	filePath: undefined,
};

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("persisted activity log and advisor rows (phase 6d)", () => {
	const tempDirs: string[] = [];
	const hosts: AgentsHost[] = [];

	afterEach(async () => {
		await Promise.all(hosts.splice(0).map((host) => host.dispose()));
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("persists activity log to activity.jsonl and hydrates it across session restarts without duplicating", async () => {
		const storeRoot = mkdtempSync(join(tmpdir(), "pis-act-log-"));
		tempDirs.push(storeRoot);
		const children = new Map<string, FakeHandle>();

		const buildHost = () => {
			const host = new AgentsHost({
				store: new AgentStore(storeRoot),
				definitions: () => [worker],
				settings: () => ({ idleParkMs: 0, maxConcurrency: 4, maxDepth: 1 }),
				createChildSession: async (request) => {
					const sessionFile = join(request.sessionDir!, `${request.id}.jsonl`);
					mkdirSync(request.sessionDir!, { recursive: true });
					if (!existsSync(sessionFile)) writeFileSync(sessionFile, "");
					const child = createFakeHandle(sessionFile);
					children.set(request.id, child);
					return child;
				},
				deliveryRetryMs: 1,
			});
			hosts.push(host);
			host.attachMain(createFakeHandle());
			return host;
		};

		const host1 = buildHost();
		await host1.spawn({
			callerId: "main",
			agent: "worker",
			name: "Scout",
			task: "check auth",
			context: undefined,
			model: undefined,
		});
		const child = children.get("Scout")!;
		child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "grep", args: { pattern: "token" } });
		child.emit({ type: "message_end", message: fauxAssistantMessage("found token check") });
		const beforeCount = host1.activity.entries().length;
		expect(beforeCount).toBeGreaterThanOrEqual(3);
		expect(existsSync(join(storeRoot, "activity.jsonl"))).toBe(true);
		await host1.dispose();

		// Restart: restored host hydrates persisted activity entries plus the new "restored" lifecycle entry.
		const host2 = buildHost();
		expect(host2.restorePersisted()).toBe(1);
		const texts = host2.activity.entries().map((e) => e.text);
		expect(texts.some((t) => t.includes("spawned by main"))).toBe(true);
		expect(texts.some((t) => t === "grep token")).toBe(true);
		expect(texts.some((t) => t === "found token check")).toBe(true);
		expect(texts.some((t) => t.includes("restored from the saved session"))).toBe(true);

		// Hydrated entries were not re-written to disk (count grows only by newly recorded events).
		const diskEntries = new AgentStore(storeRoot).readActivity();
		expect(diskEntries.filter((e) => e.text === "grep token")).toHaveLength(1);
	});

	it("registers, persists, discovers, and protects read-only advisor rows across registry, bus, focus, API and Hub", async () => {
		const storeRoot = mkdtempSync(join(tmpdir(), "pis-advisor-"));
		tempDirs.push(storeRoot);
		// Seed a standalone advisor transcript on disk.
		const standaloneFile = join(storeRoot, "__advisor-security.jsonl");
		writeFileSync(standaloneFile, "");

		const buildHost = () => {
			const host = new AgentsHost({
				store: new AgentStore(storeRoot),
				definitions: () => [worker],
				settings: () => ({ idleParkMs: 0, maxConcurrency: 4, maxDepth: 1 }),
				createChildSession: async () => createFakeHandle(),
				deliveryRetryMs: 1,
			});
			hosts.push(host);
			host.attachMain(createFakeHandle());
			return host;
		};

		const host1 = buildHost();
		const api = createAgentsApi(host1);
		const summary = api.registerAdvisor({
			id: "advisor:review",
			description: "Architecture review notes",
			sessionFile: join(storeRoot, "review.jsonl"),
			usage: { cost: 0.02, tokens: 1200, requests: 2, toolCalls: 0 },
		});
		expect(summary).toMatchObject({
			id: "advisor:review",
			kind: "advisor",
			agent: "advisor",
			status: "parked",
		});

		// Excluded from broadcasts and refuses messaging, kill, revive, interrupt, focus.
		expect(host1.registry.listVisibleTo("main").map((r) => r.id)).toEqual([]);
		const receipt = await host1.bus.send({ from: "main", to: "advisor:review", body: "hello" });
		expect(receipt).toMatchObject({ outcome: "failed", to: "advisor:review" });
		expect(await api.kill("advisor:review")).toBe(false);
		expect(await api.killAll()).toEqual([]);
		await expect(api.revive("advisor:review")).rejects.toThrow(/read-only advisor/);
		await expect(api.interrupt("advisor:review")).rejects.toThrow(/read-only advisor/);

		const focus = new AgentFocusController({
			getHost: () => host1,
			retargetView: vi.fn(),
			notify: vi.fn(),
			asViewSession: () => undefined,
		});
		await expect(focus.focus("advisor:review")).rejects.toThrow(/read-only advisor/);

		// Persisted advisor + standalone `__advisor-security.jsonl` both restore on reload.
		await host1.dispose();
		const host2 = buildHost();
		expect(host2.restorePersisted()).toBe(2);
		const rows = buildRoster(host2.registry, (id) => host2.describe(id));
		expect(rows.map((r) => `${r.id}:${r.kind}`).sort()).toEqual([
			"advisor:review:advisor",
			"advisor:security:advisor",
		]);
		expect(rowGlyph({ status: "parked", kind: "advisor" })).toBe("◆");

		// Passive parked advisors do not clutter the bottom agents strip.
		expect(formatAgentsLine({ rows, focusedId: undefined, width: 100 })).toBeUndefined();

		// Hub renders advisor rows with the diamond glyph and shows read-only feedback on mutating actions.
		const hub = new AgentHubComponent({
			getRows: () => rows,
			getActivity: () => [],
			getMainStatus: () => "idle",
			getFocusedId: () => undefined,
			now: () => Date.now(),
			requestRender: vi.fn(),
			actions: {
				focus: vi.fn().mockResolvedValue(undefined),
				message: vi.fn().mockResolvedValue("ok"),
				interrupt: vi.fn().mockResolvedValue("ok"),
				kill: vi.fn().mockResolvedValue("ok"),
				revive: vi.fn().mockResolvedValue("ok"),
				close: vi.fn(),
			},
		});
		const rendered = stripAnsi(hub.render(100).join("\n"));
		expect(rendered).toContain("◆");
		expect(rendered).toContain("advisor:review");
		expect(rendered).not.toContain("view & steer");
		expect(rendered).toContain("details");

		// Pressing 'd' opens details showing `advisor (read-only)`.
		hub.handleInput("d");
		const withDetails = stripAnsi(hub.render(100).join("\n"));
		expect(withDetails).toContain("advisor (read-only)");

		// Unregister removes the advisor cleanly.
		expect(host2.unregisterAdvisor("advisor:review")).toBe(true);
		expect(host2.registry.get("advisor:review")).toBeUndefined();
	});
});
