// A scriptable AgentSessionHandle for registry and lifecycle tests that do not need a real AgentSession.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import type { AgentContextUsage, AgentSessionHandle } from "../../../src/core/agents/index.ts";

export interface FakeHandle extends AgentSessionHandle {
	isStreaming: boolean;
	disposed: boolean;
	aborted: boolean;
	messages: AgentMessage[];
	contextUsage: AgentContextUsage | undefined;
	emit(event: AgentSessionEvent): void;
}

export function createFakeHandle(sessionFile: string | null = "/virtual/agent.jsonl"): FakeHandle {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const handle: FakeHandle = {
		isStreaming: false,
		sessionFile: sessionFile ?? undefined,
		messages: [],
		contextUsage: undefined,
		disposed: false,
		aborted: false,
		getContextUsage() {
			return handle.contextUsage;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		// Like a real session, report that the prompt was accepted.
		async prompt(_text, options) {
			options?.preflightResult?.("started");
		},
		async abort() {
			handle.aborted = true;
		},
		dispose() {
			handle.disposed = true;
			listeners.clear();
		},
		emit(event) {
			for (const listener of [...listeners]) listener(event);
		},
	};
	return handle;
}

export const agentStart: AgentSessionEvent = { type: "agent_start" };
export const agentSettled: AgentSessionEvent = { type: "agent_settled", aborted: false };
