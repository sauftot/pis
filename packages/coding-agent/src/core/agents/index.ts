// Public surface of the pis agent layer.

export {
	ACTIVITY_KIND_FILTERS,
	type ActivityEntry,
	type ActivityKind,
	type ActivityKindFilter,
	AgentActivityLog,
	filterActivity,
	gist,
	summarizeToolArgs,
} from "./agent-activity.ts";
export type { DeliveryListener } from "./agent-bus.ts";
export { AgentBus, deliverAgentMessage } from "./agent-bus.ts";
export {
	type AgentCapabilitySetting,
	type AgentDefinition,
	DEFAULT_AGENT_NAME,
	discoverAgentDefinitions,
} from "./agent-definitions.ts";
export { formatEnvelope, type ParsedEnvelope, parseEnvelope } from "./agent-envelope.ts";
export { type AdoptOptions, AgentLifecycle, type AgentLifecycleOptions, type AgentReviver } from "./agent-lifecycle.ts";
export { allocateAgentId } from "./agent-names.ts";
export { AgentRegistry, type AgentUsageDelta, cloneAgentUsage } from "./agent-registry.ts";
export {
	buildRoster,
	filterRoster,
	formatAge,
	layoutRoster,
	type RosterLayout,
	type RosterRow,
	rowGlyph,
	statusGlyph,
} from "./agent-roster.ts";
export {
	type AgentMeta,
	AgentStore,
	type DiscoveredAdvisorTranscript,
	type StoredActivityEntry,
} from "./agent-store.ts";
export { createListAgentsTool, createMessageAgentTool, createTaskTool } from "./agent-tools.ts";
export type {
	AgentContextUsage,
	AgentEnvelope,
	AgentKind,
	AgentRef,
	AgentRefExpectation,
	AgentSessionHandle,
	AgentStatus,
	AgentUsage,
	DeliveryMode,
	DeliveryReceipt,
	RegisterInput,
	RegistryEvent,
	RegistryListener,
	RunOutcome,
} from "./agent-types.ts";
export {
	type AgentIsolationMode,
	type AgentWorktreeInfo,
	createAgentWorktree,
	ensureAgentWorktree,
	findGitRepoRoot,
	formatWorktreeReportNote,
	inspectWorktreeChanges,
	type RemoveWorktreeOptions,
	type RemoveWorktreeResult,
	removeAgentWorktree,
	type WorktreeChangeSummary,
} from "./agent-worktree.ts";
export {
	type ActivityQuery,
	type AgentApiEvent,
	type AgentSummary,
	type AgentsApi,
	createAgentsApi,
	disabledAgentsApi,
	getAgentsApi,
	type SpawnedAgent,
	type SpawnSpec,
} from "./agents-api.ts";
export {
	type AdvisorRegistration,
	type AgentInfo,
	AgentsHost,
	type AgentsHostOptions,
	type AgentsSettings,
	type ChildSessionFactory,
	type ChildSessionRequest,
	MAIN_AGENT_ID,
} from "./agents-host.ts";
export { type ResolvedChildModel, resolveChildModel } from "./child-model.ts";
export { createSessionAgents, type SessionAgents } from "./create-agents-host.ts";
export {
	type AgentRuntimeMode,
	RpcAgentSession,
	type RpcAgentTransport,
	resolveDefaultRpcCliPath,
	SubprocessRpcTransport,
	type SubprocessRpcTransportOptions,
} from "./rpc-agent-session.ts";
export { Semaphore } from "./semaphore.ts";
export { getSessionAgentsHost } from "./session-hosts.ts";
export { waitForAgentsToSettle } from "./settle-agents.ts";
