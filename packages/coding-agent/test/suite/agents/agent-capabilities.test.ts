import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { createAgentSessionServices } from "../../../src/core/agent-session-services.ts";
import { createChildSessionFactory } from "../../../src/core/agents/child-session-factory.ts";
import {
	type AgentDefinition,
	AgentStore,
	AgentsHost,
	createListAgentsTool,
	discoverAgentDefinitions,
} from "../../../src/core/agents/index.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { ExtensionAPI, ExtensionToolContext } from "../../../src/index.ts";
import { createFakeHandle, type FakeHandle } from "./fake-handle.ts";

const worker: AgentDefinition = {
	name: "worker",
	description: "General purpose",
	tools: undefined,
	model: undefined,
	systemPrompt: "",
	source: "builtin",
	filePath: undefined,
};

describe("subagent capabilities (phase 6b)", () => {
	const tempDirs: string[] = [];
	const hosts: AgentsHost[] = [];
	const cleanups: Array<() => void> = [];

	afterEach(async () => {
		await Promise.all(hosts.splice(0).map((host) => host.dispose()));
		for (const cleanup of cleanups.splice(0)) cleanup();
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("parses isolation, skills, and mcp from agent definition frontmatter", () => {
		const root = mkdtempSync(join(tmpdir(), "pis-defs-6b-"));
		tempDirs.push(root);
		const userAgents = join(root, "user-agents");
		mkdirSync(userAgents, { recursive: true });
		writeFileSync(
			join(userAgents, "specialist.md"),
			[
				"---",
				"name: specialist",
				"description: Specialist with skills and MCP",
				"isolation: worktree",
				"skills: alpha, beta",
				"mcp: true",
				"---",
				"Do specialist work.",
			].join("\n"),
		);
		writeFileSync(
			join(userAgents, "scoped.md"),
			[
				"---",
				"name: scoped",
				"description: Scoped MCP",
				"skills: false",
				"mcp:",
				"  - docs",
				"---",
				"Use docs only.",
			].join("\n"),
		);

		const defs = discoverAgentDefinitions({
			cwd: root,
			userDirs: [userAgents],
			configDirNames: [".pis"],
			includeProject: false,
		});
		const specialist = defs.find((d) => d.name === "specialist");
		expect(specialist).toMatchObject({
			isolation: "worktree",
			skills: ["alpha", "beta"],
			mcp: true,
		});
		const scoped = defs.find((d) => d.name === "scoped");
		expect(scoped).toMatchObject({
			skills: false,
			mcp: ["docs"],
		});
	});

	it("writes <id>.md output artifacts on completion and restores outputFile on reload", async () => {
		const storeRoot = mkdtempSync(join(tmpdir(), "pis-out-6b-"));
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
			name: "Analyst",
			task: "audit auth",
			context: undefined,
			model: undefined,
		});

		const waiter = host1.waitForRun("Analyst");
		const child = children.get("Analyst")!;
		child.messages.push(fauxAssistantMessage("# Auth Findings\n\nAll tokens validated."));
		child.emit({ type: "agent_settled", aborted: false });
		await waiter;

		const expectedPath = join(storeRoot, "Analyst.md");
		expect(existsSync(expectedPath)).toBe(true);
		expect(readFileSync(expectedPath, "utf-8")).toBe("# Auth Findings\n\nAll tokens validated.");
		expect(host1.describe("Analyst")?.outputFile).toBe(expectedPath);

		await host1.dispose();
		const host2 = buildHost();
		expect(host2.restorePersisted()).toBe(1);
		expect(host2.describe("Analyst")?.outputFile).toBe(expectedPath);
	});

	it("lets subagents discover siblings, parent, and children via list_agents", async () => {
		const host = new AgentsHost({
			store: new AgentStore(undefined),
			definitions: () => [worker, { ...worker, name: "scout" }],
			settings: () => ({ idleParkMs: 0, maxConcurrency: 4, maxDepth: 2 }),
			createChildSession: async () => createFakeHandle(),
			deliveryRetryMs: 1,
		});
		hosts.push(host);
		host.attachMain(createFakeHandle());

		await host.spawn({
			callerId: "main",
			agent: "scout",
			name: "Alpha",
			task: "scan a",
			context: undefined,
			model: undefined,
		});
		await host.spawn({
			callerId: "main",
			agent: "worker",
			name: "Beta",
			task: "scan b",
			context: undefined,
			model: undefined,
		});
		await host.spawn({
			callerId: "Alpha",
			agent: "worker",
			name: "Gamma",
			task: "child of alpha",
			context: undefined,
			model: undefined,
		});

		const listTool = createListAgentsTool(host, "Alpha");
		const dummyCtx = {} as ExtensionToolContext;

		const siblingsOnly = await listTool.execute("c1", { scope: "siblings" }, undefined, undefined, dummyCtx);
		const siblingDetails = siblingsOnly.details as { agents: Array<{ id: string; relation: string }> };
		expect(siblingDetails.agents).toEqual([expect.objectContaining({ id: "Beta", relation: "sibling" })]);

		const childrenOnly = await listTool.execute("c2", { scope: "children" }, undefined, undefined, dummyCtx);
		const childDetails = childrenOnly.details as { agents: Array<{ id: string; relation: string }> };
		expect(childDetails.agents).toEqual([expect.objectContaining({ id: "Gamma", relation: "child" })]);

		const all = await listTool.execute("c3", {}, undefined, undefined, dummyCtx);
		const allDetails = all.details as { agents: Array<{ id: string; relation: string }> };
		expect(allDetails.agents.map((a) => `${a.id}:${a.relation}`)).toEqual([
			"main:parent",
			"Beta:sibling",
			"Gamma:child",
		]);
	});

	it("loads skills and isolated MCP extension into child sessions only when enabled", async () => {
		const root = mkdtempSync(join(tmpdir(), "pis-cap-child-"));
		tempDirs.push(root);
		const skillsDir = join(root, "skills");
		mkdirSync(join(skillsDir, "alpha"), { recursive: true });
		mkdirSync(join(skillsDir, "beta"), { recursive: true });
		writeFileSync(
			join(skillsDir, "alpha", "SKILL.md"),
			"---\nname: alpha\ndescription: Alpha skill\n---\nUse alpha.\n",
		);
		writeFileSync(join(skillsDir, "beta", "SKILL.md"), "---\nname: beta\ndescription: Beta skill\n---\nUse beta.\n");

		const faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
		cleanups.push(() => faux.unregister());
		const model = faux.getModel();

		const services = await createAgentSessionServices({
			cwd: root,
			agentDir: root,
			settingsManager: SettingsManager.inMemory({ agents: { enabled: true } }),
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(model.provider, {
							baseUrl: model.baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((m) => ({
								id: m.id,
								name: m.name,
								api: m.api,
								reasoning: m.reasoning,
								input: m.input,
								cost: m.cost,
								contextWindow: m.contextWindow,
								maxTokens: m.maxTokens,
							})),
						});
					},
				],
				noPromptTemplates: true,
				noThemes: true,
			},
		});

		const factory = createChildSessionFactory(services, () => model);

		// Default: skills off, MCP off.
		const plain = (await factory({
			id: "Plain",
			definition: worker,
			sessionDir: undefined,
			sessionFile: undefined,
			customTools: [],
			model: undefined,
			restrictModelTo: undefined,
		})) as AgentSession;
		expect(plain.resourceLoader.getSkills().skills).toEqual([]);
		expect(plain.resourceLoader.getExtensions().extensions).toEqual([]);
		plain.dispose();

		// Scoped skills allowlist: only alpha loads.
		const withAlpha = (await factory({
			id: "AlphaSkill",
			definition: worker,
			sessionDir: undefined,
			sessionFile: undefined,
			customTools: [],
			model: undefined,
			restrictModelTo: undefined,
			skills: ["alpha"],
		})) as AgentSession;
		expect(withAlpha.resourceLoader.getSkills().skills.map((s) => s.name)).toEqual(["alpha"]);
		withAlpha.dispose();

		// MCP enabled: loads isolated codemode, tool-search and mcp extensions without user extensions.
		const withMcp = (await factory({
			id: "McpChild",
			definition: worker,
			sessionDir: undefined,
			sessionFile: undefined,
			customTools: [],
			model: undefined,
			restrictModelTo: undefined,
			mcp: true,
		})) as AgentSession;
		const loadedExtPaths = withMcp.resourceLoader.getExtensions().extensions.map((ext) => ext.path);
		expect(loadedExtPaths.some((p) => p.includes("mcp"))).toBe(true);
		expect(loadedExtPaths.some((p) => p.includes("codemode"))).toBe(true);
		withMcp.dispose();
	});
});
