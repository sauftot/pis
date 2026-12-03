// Builds the in-process AgentSession for a subagent, from the same services as its parent.

import { mkdirSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR } from "../../config.ts";
import codemodeExtension from "../../extensions/codemode/index.ts";
import { loadMcpConfig } from "../../extensions/mcp/config.ts";
import { createMcpExtension } from "../../extensions/mcp/index.ts";
import toolSearchExtension from "../../extensions/tool-search/index.ts";
import type { AgentSessionServices } from "../agent-session-services.ts";
import type { InlineExtension } from "../extensions/types.ts";
import { DefaultResourceLoader } from "../resource-loader.ts";
import { createAgentSession } from "../sdk.ts";
import { SessionManager } from "../session-manager.ts";
import type { AgentCapabilitySetting } from "./agent-definitions.ts";
import type { ChildSessionFactory } from "./agents-host.ts";
import { resolveChildModel } from "./child-model.ts";
import { RpcAgentSession } from "./rpc-agent-session.ts";

/**
 * A child shares the parent's model runtime (credentials, catalogue) and settings, but gets its own resource
 * loader: extension runtimes are bound to one session, so sharing the parent's loader would route extension
 * actions to the wrong session. By default children run without user extensions, skills or prompt templates;
 * `skills` and `mcp` can be opted into per agent definition, per spawn, or through settings.
 */
export function createChildSessionFactory(
	services: AgentSessionServices,
	getParentModel: () => Model<any> | undefined,
): ChildSessionFactory {
	return async ({
		definition,
		cwd,
		sessionDir,
		sessionFile,
		customTools,
		model,
		restrictModelTo,
		skills,
		mcp,
		runtime,
		rpcCommand,
	}) => {
		// Resolved before anything is created, so a refused model leaves no session directory behind. The call's
		// model wins over the definition's. A pattern that does not resolve fails the spawn: running on a different
		// model than asked would silently change what the work costs.
		const requested = model ?? definition.model;
		const chosen = requested
			? resolveChildModel(services.modelRuntime, requested, {
					allowed: model ? restrictModelTo : undefined,
					preferProvider: getParentModel()?.provider,
				})
			: undefined;

		const effectiveCwd = cwd ?? services.cwd;
		const skillsEnabled = isCapabilityEnabled(skills);
		const mcpEnabled = isCapabilityEnabled(mcp);

		if (runtime === "rpc") {
			const targetModel = chosen?.model ?? getParentModel();
			const args: string[] = ["--no-extensions", "--no-prompt-templates", "--no-themes"];
			if (!skillsEnabled) args.push("--no-skills");
			if (!mcpEnabled) args.push("--no-mcp");
			if (sessionFile) {
				args.push("--session", sessionFile);
			} else if (sessionDir) {
				mkdirSync(sessionDir, { recursive: true });
				args.push("--session-dir", sessionDir);
			} else {
				args.push("--no-session");
			}
			if (targetModel) {
				args.push("--provider", targetModel.provider, "--model", targetModel.id);
			}
			if (chosen?.thinkingLevel) {
				args.push("--thinking", chosen.thinkingLevel);
			}
			if (definition.tools && definition.tools.length > 0) {
				args.push("--tools", definition.tools.join(","));
			}
			if (definition.systemPrompt.trim()) {
				args.push("--append-system-prompt", definition.systemPrompt);
			}
			return RpcAgentSession.spawn({
				command: rpcCommand,
				args,
				cwd: effectiveCwd,
				env: { [ENV_AGENT_DIR]: services.agentDir },
			});
		}

		const sessionManager = sessionFile
			? SessionManager.open(sessionFile)
			: sessionDir
				? SessionManager.create(effectiveCwd, sessionDir)
				: SessionManager.inMemory(effectiveCwd);

		const skillAllowlist = Array.isArray(skills) ? new Set(skills) : undefined;
		const mcpFactories = mcpEnabled ? createChildMcpExtensions(services, effectiveCwd, mcp) : undefined;

		const resourceLoader = new DefaultResourceLoader({
			cwd: effectiveCwd,
			agentDir: services.agentDir,
			settingsManager: services.settingsManager,
			noExtensions: true,
			noSkills: !skillsEnabled,
			noPromptTemplates: true,
			noThemes: true,
			...(mcpFactories ? { extensionFactories: mcpFactories } : {}),
			...(skillAllowlist
				? {
						skillsOverride: (base) => ({
							skills: base.skills.filter((skill) => skillAllowlist.has(skill.name)),
							diagnostics: base.diagnostics,
						}),
					}
				: {}),
			appendSystemPrompt: definition.systemPrompt.trim() ? [definition.systemPrompt] : undefined,
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: effectiveCwd,
			agentDir: services.agentDir,
			modelRuntime: services.modelRuntime,
			settingsManager: services.settingsManager,
			resourceLoader,
			sessionManager,
			model: chosen?.model ?? getParentModel(),
			thinkingLevel: chosen?.thinkingLevel,
			// An allowlist would otherwise disable the agent tools, so name them explicitly.
			tools: definition.tools ? [...definition.tools, ...customTools.map((tool) => tool.name)] : undefined,
			customTools,
		});

		if (mcpEnabled) {
			await session.bindExtensions({ mode: "print" });
			session.addDisposeListener(() => {
				void session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			});
		}

		return session;
	};
}

function isCapabilityEnabled(setting: AgentCapabilitySetting | undefined): boolean {
	if (setting === true) return true;
	if (Array.isArray(setting)) return setting.length > 0;
	return false;
}

/**
 * Isolated built-in MCP extension stack for a single subagent session. When `mcp` is a server name allowlist,
 * only those configured servers are exposed to the child.
 */
function createChildMcpExtensions(
	services: AgentSessionServices,
	cwd: string,
	mcp: AgentCapabilitySetting | undefined,
): InlineExtension[] {
	const allowedServers = Array.isArray(mcp) ? new Set(mcp) : undefined;
	const mcpExtension = createMcpExtension(
		allowedServers
			? {
					loadConfig: () => {
						const loaded = loadMcpConfig({
							agentDir: services.agentDir,
							cwd,
							projectTrusted: services.settingsManager.isProjectTrusted(),
						});
						return {
							...loaded,
							servers: loaded.servers.filter((server) => allowedServers.has(server.name)),
						};
					},
				}
			: {},
	);
	return [
		{ name: "codemode", factory: codemodeExtension },
		{ name: "tool-search", factory: toolSearchExtension },
		{ name: "mcp", factory: mcpExtension },
	];
}
