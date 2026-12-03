import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgentDefinition,
	AgentStore,
	AgentsHost,
	RpcAgentSession,
	type RpcAgentTransport,
} from "../../../src/core/agents/index.ts";
import type { JsonAgentSessionEvent } from "../../../src/modes/json-event.ts";
import type { RpcSessionState } from "../../../src/modes/rpc/rpc-types.ts";
import { createFakeHandle } from "./fake-handle.ts";

const worker: AgentDefinition = {
	name: "worker",
	description: "General purpose",
	tools: undefined,
	model: undefined,
	runtime: "rpc",
	systemPrompt: "",
	source: "builtin",
	filePath: undefined,
};

function createMockTransport(
	options: {
		sessionFile?: string;
		initialMessages?: AgentMessage[];
		contextWindow?: number;
		onPrompt?: (message: string, streamingBehavior?: "steer" | "followUp") => "started" | "queued" | "handled";
	} = {},
) {
	const listeners = new Set<(event: JsonAgentSessionEvent) => void>();
	const prompts: Array<{ message: string; streamingBehavior?: "steer" | "followUp" }> = [];
	const messages: AgentMessage[] = [...(options.initialMessages ?? [])];
	let streaming = false;
	let closed = false;
	let abortCount = 0;

	const emit = (event: JsonAgentSessionEvent) => {
		if (event.type === "agent_start") streaming = true;
		if (event.type === "agent_settled") streaming = false;
		if (event.type === "message_end") messages.push(event.message);
		for (const listener of [...listeners]) listener(event);
	};

	const transport: RpcAgentTransport = {
		async prompt(message, streamingBehavior) {
			prompts.push({ message, streamingBehavior });
			if (options.onPrompt) return options.onPrompt(message, streamingBehavior);
			if (streaming) return "queued";
			emit({ type: "agent_start" });
			return "started";
		},
		async abort() {
			abortCount++;
			if (streaming) emit({ type: "agent_settled", aborted: true });
		},
		async getState(): Promise<RpcSessionState> {
			return {
				model: options.contextWindow
					? ({
							id: "mock-model",
							name: "Mock",
							api: "openai-responses",
							provider: "mock",
							baseUrl: "http://localhost",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: options.contextWindow,
							maxTokens: 4096,
						} as RpcSessionState["model"])
					: undefined,
				thinkingLevel: "off",
				isStreaming: streaming,
				isCompacting: false,
				steeringMode: "one-at-a-time",
				followUpMode: "one-at-a-time",
				sessionFile: options.sessionFile,
				sessionId: "rpc-session-1",
				autoCompactionEnabled: true,
				messageCount: messages.length,
				pendingMessageCount: 0,
			};
		},
		async getMessages() {
			return [...messages];
		},
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			closed = true;
			listeners.clear();
		},
	};

	return {
		transport,
		emit,
		prompts,
		get closed() {
			return closed;
		},
		get abortCount() {
			return abortCount;
		},
	};
}

describe("RpcAgentSession (phase 6c)", () => {
	const tempDirs: string[] = [];
	const hosts: AgentsHost[] = [];

	afterEach(async () => {
		await Promise.all(hosts.splice(0).map((host) => host.dispose()));
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("implements AgentSessionHandle over a custom RpcAgentTransport with streaming, usage, steering and dispose", async () => {
		const mock = createMockTransport({ sessionFile: "/tmp/rpc.jsonl", contextWindow: 100_000 });
		const session = await RpcAgentSession.connect(mock.transport);

		expect(session.isStreaming).toBe(false);
		expect(session.sessionFile).toBe("/tmp/rpc.jsonl");
		expect(session.messages).toEqual([]);

		const preflight = vi.fn();
		const runPromise = session.prompt("hello remote", { preflightResult: preflight });
		await Promise.resolve();
		await Promise.resolve();
		expect(preflight).toHaveBeenCalledWith("started");
		expect(session.isStreaming).toBe(true);

		// Steer while running resolves immediately with "queued".
		const steerPreflight = vi.fn();
		await session.prompt("change course", { streamingBehavior: "steer", preflightResult: steerPreflight });
		expect(steerPreflight).toHaveBeenCalledWith("queued");
		expect(mock.prompts[1]).toEqual({ message: "change course", streamingBehavior: "steer" });

		// Assistant reply updates messages and context usage; agent_settled resolves runPromise.
		const reply = fauxAssistantMessage("done from remote");
		reply.usage = {
			input: 1000,
			output: 500,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1500,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		};
		mock.emit({ type: "message_end", message: reply });
		mock.emit({ type: "agent_settled", aborted: false });
		await runPromise;

		expect(session.isStreaming).toBe(false);
		expect(session.messages).toHaveLength(1);
		expect(session.getContextUsage()).toEqual({ tokens: 1500, contextWindow: 100_000, percent: 1.5 });

		session.dispose();
		expect(mock.closed).toBe(true);
	});

	it("handles synchronous agent_settled before transport.prompt resolves", async () => {
		let emitRef: ((event: JsonAgentSessionEvent) => void) | undefined;
		const mock = createMockTransport({
			onPrompt: () => {
				emitRef?.({ type: "agent_start" });
				emitRef?.({ type: "message_end", message: fauxAssistantMessage("instant") });
				emitRef?.({ type: "agent_settled", aborted: false });
				return "started";
			},
		});
		emitRef = mock.emit;
		const session = await RpcAgentSession.connect(mock.transport);

		await session.prompt("fast");
		expect(session.isStreaming).toBe(false);
		expect(session.messages).toHaveLength(1);
		session.dispose();
	});

	it("integrates RpcAgentSession cleanly with AgentsHost, bus steering, usage tracking, and report delivery", async () => {
		const transports = new Map<string, ReturnType<typeof createMockTransport>>();
		const host = new AgentsHost({
			store: new AgentStore(undefined),
			definitions: () => [worker],
			settings: () => ({ idleParkMs: 0, maxConcurrency: 4, maxDepth: 1 }),
			createChildSession: async (request) => {
				expect(request.runtime).toBe("rpc");
				const mock = createMockTransport({ contextWindow: 50_000 });
				transports.set(request.id, mock);
				return RpcAgentSession.connect(mock.transport);
			},
			deliveryRetryMs: 1,
		});
		hosts.push(host);
		host.attachMain(createFakeHandle());

		const spawned = await host.spawn({
			callerId: "main",
			agent: "worker",
			name: "RemoteScout",
			task: "scan remote",
			context: undefined,
			model: undefined,
		});
		expect(spawned.id).toBe("RemoteScout");
		expect(host.describe("RemoteScout")?.runtime).toBe("rpc");

		// Wait until first prompt has been sent to the RPC transport.
		const mock = transports.get("RemoteScout")!;
		await vi.waitFor(() => expect(mock.prompts.length).toBeGreaterThan(0));

		// Steer via AgentBus while running.
		const receipt = await host.bus.send({ from: "main", to: "RemoteScout", body: "focus on src/" });
		expect(receipt).toEqual({ outcome: "injected", to: "RemoteScout", mode: "steered" });

		// Emit tool call + reply + settle and verify usage + report delivery.
		const waiter = host.waitForRun("RemoteScout");
		mock.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "grep", args: { pattern: "auth" } });
		mock.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "grep", result: {}, isError: false });
		const reply = fauxAssistantMessage("remote report");
		reply.usage = {
			input: 400,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 500,
			cost: { input: 0.004, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.005 },
		};
		mock.emit({ type: "message_end", message: reply });
		mock.emit({ type: "agent_settled", aborted: false });

		const outcome = await waiter;
		expect(outcome).toEqual({ status: "finished", report: "remote report" });
		const ref = host.registry.get("RemoteScout")!;
		expect(ref.status).toBe("idle");
		expect(ref.usage).toMatchObject({ cost: 0.005, tokens: 500, requests: 1, toolCalls: 1 });
	});

	it("spawns a real stdio JSONL subprocess via SubprocessRpcTransport", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pis-rpc-sub-"));
		tempDirs.push(dir);
		const fakeServer = join(dir, "fake-rpc-server.mjs");
		writeFileSync(
			fakeServer,
			[
				'import readline from "node:readline";',
				"const rl = readline.createInterface({ input: process.stdin });",
				"const messages = [];",
				"const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
				"rl.on('line', (line) => {",
				"  const cmd = JSON.parse(line);",
				"  if (cmd.type === 'get_state') {",
				"    send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { thinkingLevel: 'off', isStreaming: false, isCompacting: false, steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time', sessionId: 'sub-1', autoCompactionEnabled: true, messageCount: messages.length, pendingMessageCount: 0 } });",
				"  } else if (cmd.type === 'get_messages') {",
				"    send({ id: cmd.id, type: 'response', command: 'get_messages', success: true, data: { messages } });",
				"  } else if (cmd.type === 'prompt') {",
				"    send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });",
				"    send({ type: 'agent_start' });",
				"    const msg = { role: 'assistant', content: [{ type: 'text', text: 'echo:' + cmd.message }], api: 'openai-responses', provider: 'mock', model: 'mock', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };",
				"    messages.push(msg);",
				"    send({ type: 'message_end', message: msg });",
				"    send({ type: 'agent_settled', aborted: false });",
				"  } else if (cmd.type === 'abort') {",
				"    send({ id: cmd.id, type: 'response', command: 'abort', success: true });",
				"  }",
				"});",
			].join("\n"),
		);

		const session = await RpcAgentSession.spawn({
			command: [process.execPath, fakeServer],
			cwd: dir,
		});
		try {
			await session.prompt("ping");
			expect(session.messages).toHaveLength(1);
			const last = session.messages[0];
			expect(last?.role).toBe("assistant");
			if (last?.role === "assistant") {
				expect(last.content[0]).toMatchObject({ type: "text", text: "echo:ping" });
			}
		} finally {
			await session.close();
		}
	});
});
