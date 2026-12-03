// Model-facing tools of the agent layer: `task` spawns background subagents, `message_agent` talks to one.

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../extensions/types.ts";
import type { AgentBus } from "./agent-bus.ts";
import type { AgentCapabilitySetting, AgentDefinition } from "./agent-definitions.ts";
import type { AgentRegistry } from "./agent-registry.ts";
import type { AgentRef, DeliveryReceipt } from "./agent-types.ts";
import type { AgentIsolationMode } from "./agent-worktree.ts";
import type { AgentRuntimeMode } from "./rpc-agent-session.ts";

export interface SpawnRequest {
	callerId: string;
	agent: string | undefined;
	name: string | undefined;
	task: string;
	context: string | undefined;
	model: string | undefined;
	/** Optional filesystem isolation mode (`"worktree"` creates a dedicated git worktree and branch). */
	isolation?: AgentIsolationMode;
	/** Optional skills access override (`true`, `false`, or allowlist of skill names). */
	skills?: AgentCapabilitySetting;
	/** Optional MCP server access override (`true`, `false`, or allowlist of server names). */
	mcp?: AgentCapabilitySetting;
	/** Optional execution runtime (`"in-process"` or `"rpc"`). */
	runtime?: AgentRuntimeMode;
}

export interface SpawnResult {
	id: string;
	agent: string;
	model: string | undefined;
	/** Present when the subagent was spawned in an isolated git worktree. */
	worktree?: { path: string; branch: string };
}

/** What the tools need from the agents host. */
export interface AgentToolsHost {
	readonly bus: AgentBus;
	readonly registry: Pick<AgentRegistry, "get" | "list">;
	describe?(
		id: string,
	):
		| { agent: string; task: string; worktree?: { path: string; branch: string }; outputFile?: string | null }
		| undefined;
	availableAgents(): AgentDefinition[];
	allowedModels(): string[] | undefined;
	spawn(request: SpawnRequest): Promise<SpawnResult>;
}

type SpawnOutcome = { ok: true; spawned: SpawnResult } | { ok: false; error: string };

const taskSchema = Type.Object({
	tasks: Type.Array(
		Type.Object({
			name: Type.Optional(
				Type.String({ description: "Short CamelCase name. It becomes the agent's id and message address." }),
			),
			agent: Type.Optional(Type.String({ description: "Agent type to run. Defaults to `worker`." })),
			model: Type.Optional(
				Type.String({
					description:
						"Model for this agent, such as `haiku`, `anthropic/claude-haiku-4-5` or `haiku:low`. " +
						"Defaults to the agent type's model, else yours.",
				}),
			),
			task: Type.String({
				description: "Complete, self-contained instructions. The agent has not seen this conversation.",
			}),
			isolation: Type.Optional(
				Type.Literal("worktree", {
					description:
						"Set to `worktree` to run this subagent in its own git worktree and branch so parallel editing subagents do not collide.",
				}),
			),
			runtime: Type.Optional(
				Type.Union([Type.Literal("in-process"), Type.Literal("rpc")], {
					description:
						'Execution runtime: "in-process" (default) or "rpc" for subprocess/remote process isolation.',
				}),
			),
		}),
		{ minItems: 1, description: "One subagent is spawned per item." },
	),
	context: Type.Optional(Type.String({ description: "Background shared with every spawned agent." })),
});

const messageSchema = Type.Object({
	to: Type.String({ description: "Agent id, or `all` to message every running or idle agent (main agent only)." }),
	message: Type.String({ description: "The message. Be specific; the recipient has no other context from you." }),
	interrupt: Type.Optional(
		Type.Boolean({
			description:
				"When the recipient is busy: true (default) delivers at its next step; false waits until it finishes.",
		}),
	),
});

/** The `task` tool, bound to the agent that calls it. */
export function createTaskTool(host: AgentToolsHost, callerId: string): ToolDefinition {
	const agents = host
		.availableAgents()
		.map((agent) => `${agent.name}: ${agent.description}`)
		.join("; ");
	const allowed = host.allowedModels();
	const modelGuidance = allowed
		? ` The model field accepts only: ${allowed.join(", ")}.`
		: " Set a task's model field to run it on a cheaper or faster model.";
	return defineTool({
		name: "task",
		label: "task",
		description:
			"Spawn background subagents, each with its own context window and a fresh conversation. They run in " +
			"parallel while you continue. Each reports back to you automatically as a new message when it finishes—" +
			`do not poll or check in on them. Available agents: ${agents}.${modelGuidance}`,
		promptSnippet: "Spawn background subagents for independent subtasks",
		promptGuidelines: [
			"Use task for independent subtasks that would bloat your context or can run in parallel; do small tasks yourself.",
			"Write each task as complete instructions: a subagent has not seen this conversation.",
			"Give simple work (searching, recon, summarising, mechanical edits) a cheaper, faster model through the task's model field; keep hard reasoning on your own model.",
			"After spawning subagents, if you have no independent work left to do, stop calling tools and end your turn to wait; each subagent's report will wake you up automatically.",
		],
		parameters: taskSchema,
		async execute(_toolCallId, params) {
			const outcomes = await Promise.all(
				params.tasks.map(async (item): Promise<SpawnOutcome> => {
					try {
						const spawned = await host.spawn({
							callerId,
							agent: item.agent,
							name: item.name,
							task: item.task,
							context: params.context,
							model: item.model,
							isolation: item.isolation,
							runtime: item.runtime,
						});
						return { ok: true, spawned };
					} catch (error) {
						return { ok: false, error: error instanceof Error ? error.message : String(error) };
					}
				}),
			);
			const spawned = outcomes.flatMap((outcome) => (outcome.ok ? [outcome.spawned] : []));
			const errors = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error]));
			if (spawned.length === 0) throw new Error(errors.join("\n"));

			const lines = [
				`Spawned ${spawned.length} agent${spawned.length === 1 ? "" : "s"}:`,
				...spawned.map(
					(agent) =>
						`- ${agent.id} (${agent.agent}${agent.model ? `, model ${agent.model}` : ""}${agent.worktree ? `, worktree ${agent.worktree.branch}` : ""})`,
				),
				...errors.map((error) => `- failed: ${error}`),
				"They run in the background and each sends you a message when it finishes. " +
					"If you have no other work to do, end your turn to wait—do not message them to check progress.",
			];
			return { content: [{ type: "text", text: lines.join("\n") }], details: { spawned, failed: errors.length } };
		},
	});
}

/** The `message_agent` tool, bound to the agent that calls it. */
export function createMessageAgentTool(host: AgentToolsHost, callerId: string): ToolDefinition {
	return defineTool({
		name: "message_agent",
		label: "message_agent",
		description:
			"Send a message to another agent by id to redirect it, correct its course, supply missing context, or " +
			"answer a question. Never use this to check progress or ask for status—subagents report automatically when " +
			"they finish. A running agent receives it at its next step (interrupting its current direction when " +
			"interrupt is true), an idle agent starts working on it, and a parked agent is revived first. Returns once " +
			"accepted, not when the recipient answers; the answer arrives later as a message.",
		promptSnippet: "Message another agent by id to redirect or follow up",
		promptGuidelines: [
			"Never call message_agent to check progress, ask for a status update, or remind a running subagent to finish; end your turn and wait for its automatic report instead.",
			"Use message_agent only to redirect an active task, give new requirements, answer a subagent's question, or follow up with a finished agent. Do not send repeated messages to a running agent.",
		],
		parameters: messageSchema,
		async execute(_toolCallId, params) {
			const receipts =
				params.to === "all"
					? await host.bus.broadcast(callerId, params.message)
					: [
							await host.bus.send({
								from: callerId,
								to: params.to,
								body: params.message,
								interrupt: params.interrupt,
							}),
						];
			const format = (receipt: DeliveryReceipt) => describeReceipt(receipt, host.registry.get(receipt.to));
			const failures = receipts.filter((receipt) => receipt.outcome === "failed");
			if (receipts.length > 0 && failures.length === receipts.length) {
				throw new Error(failures.map(format).join("\n"));
			}
			const text = receipts.length === 0 ? "No agents to message." : receipts.map(format).join("\n");
			return { content: [{ type: "text", text }], details: { receipts } };
		},
	});
}

const listAgentsSchema = Type.Object({
	scope: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Literal("siblings"), Type.Literal("children")], {
			description:
				"Which agents to list: `all` (default) shows the session roster, `siblings` shows peers sharing your parent, `children` shows agents you spawned.",
		}),
	),
	includeStopped: Type.Optional(
		Type.Boolean({
			description: "Include parked and killed agents. Defaults to false (running and idle agents only).",
		}),
	),
});

/** The `list_agents` tool, bound to the agent that calls it so subagents can discover siblings and peers. */
export function createListAgentsTool(host: AgentToolsHost, callerId: string): ToolDefinition {
	return defineTool({
		name: "list_agents",
		label: "list_agents",
		description:
			"List agents in this session so you can discover siblings, children, or peers to coordinate with via message_agent.",
		promptSnippet: "List sibling, child, or peer agents in this session",
		parameters: listAgentsSchema,
		async execute(_toolCallId, params) {
			const caller = host.registry.get(callerId);
			const scope = params.scope ?? "all";
			const includeStopped = params.includeStopped ?? false;
			const entries = host.registry
				.list()
				.filter((ref) => {
					if (ref.id === callerId) return false;
					if (!includeStopped && (ref.status === "parked" || ref.status === "aborted")) return false;
					if (scope === "siblings") {
						return caller?.parentId !== undefined && ref.parentId === caller.parentId;
					}
					if (scope === "children") {
						return ref.parentId === callerId;
					}
					return true;
				})
				.sort((a, b) => a.createdAt - b.createdAt || a.generation - b.generation)
				.map((ref) => {
					const info = host.describe?.(ref.id);
					const relation =
						ref.id === caller?.parentId
							? "parent"
							: ref.parentId === callerId
								? "child"
								: caller?.parentId !== undefined && ref.parentId === caller.parentId
									? "sibling"
									: "other";
					return {
						id: ref.id,
						kind: ref.kind,
						relation,
						agent: info?.agent,
						status: ref.status,
						parentId: ref.parentId,
						activity: ref.activity,
						...(info?.worktree ? { worktreeBranch: info.worktree.branch } : {}),
						...(info?.outputFile ? { outputFile: info.outputFile } : {}),
					};
				});

			if (entries.length === 0) {
				return {
					content: [{ type: "text", text: "No matching agents." }],
					details: { agents: entries },
				};
			}

			const lines = entries.map((entry) => {
				const tags = [entry.relation, entry.agent, entry.status].filter(Boolean).join(", ");
				const extras = [
					entry.activity ? `doing: ${entry.activity}` : undefined,
					entry.worktreeBranch ? `worktree: ${entry.worktreeBranch}` : undefined,
					entry.outputFile ? `output: ${entry.outputFile}` : undefined,
				]
					.filter(Boolean)
					.join("; ");
				return `- ${entry.id} (${tags})${extras ? ` — ${extras}` : ""}`;
			});
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { agents: entries },
			};
		},
	});
}

function describeReceipt(receipt: DeliveryReceipt, ref: AgentRef | undefined): string {
	if (receipt.outcome === "failed") return `${receipt.to}: failed. ${receipt.error}`;
	const revived = receipt.outcome === "revived" ? " (revived)" : "";
	if (receipt.mode === "prompted") {
		return `${receipt.to}: delivered${revived}; started working on it. End your turn to wait for its report.`;
	}
	const state = ref?.activity ? `running: ${ref.activity}` : "running";
	const how = receipt.mode === "steered" ? "will see it at its next step" : "queued as a follow-up";
	return `${receipt.to} (${state}): delivered${revived}; ${how}. Do not resend—end your turn to wait for its report.`;
}
