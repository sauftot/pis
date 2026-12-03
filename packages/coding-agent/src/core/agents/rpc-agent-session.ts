// RPC-backed AgentSessionHandle for subprocess-isolated or remote subagents.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getPackageDir } from "../../config.ts";
import type { JsonAgentSessionEvent } from "../../modes/json-event.ts";
import { attachJsonlLineReader, serializeJsonLine } from "../../modes/rpc/jsonl.ts";
import type { RpcCommand, RpcResponse, RpcSessionState } from "../../modes/rpc/rpc-types.ts";
import type { AgentSessionEvent, PromptDisposition, PromptOptions } from "../agent-session.ts";
import type { AgentContextUsage, AgentSessionHandle } from "./agent-types.ts";

/** Where a subagent executes: in the same Node process or over an RPC transport (subprocess / remote). */
export type AgentRuntimeMode = "in-process" | "rpc";

/** Transport backing an {@link RpcAgentSession}: local subprocess stdio, SSH, or a custom remote bridge. */
export interface RpcAgentTransport {
	start?(): Promise<void>;
	prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<PromptDisposition>;
	abort(): Promise<void>;
	getState(): Promise<RpcSessionState>;
	getMessages(): Promise<AgentMessage[]>;
	onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void;
	close(): Promise<void> | void;
}

export interface SubprocessRpcTransportOptions {
	/**
	 * Command argv prefix to launch the RPC server, e.g. `["ssh", "devbox", "pis"]`.
	 * Defaults to `[process.execPath, <package cli entry>]`.
	 */
	command?: string[];
	/** Extra CLI arguments appended after `--mode rpc`. */
	args?: string[];
	/** Working directory for the spawned process. */
	cwd?: string;
	/** Additional environment variables merged over `process.env`. */
	env?: Record<string, string>;
	/** Per-request timeout in milliseconds. Default 30000. */
	requestTimeoutMs?: number;
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type RpcCommandBody = DistributiveOmit<RpcCommand, "id">;

/** Resolve the local coding-agent CLI entrypoint (`dist/cli.js` if built, else `src/cli.ts`). */
export function resolveDefaultRpcCliPath(): string {
	const pkgDir = getPackageDir();
	const distCli = join(pkgDir, "dist", "cli.js");
	if (existsSync(distCli)) return distCli;
	return join(pkgDir, "src", "cli.ts");
}

/** Spawns a `pis --mode rpc` subprocess (or a custom remote command) and speaks JSONL RPC over stdio. */
export class SubprocessRpcTransport implements RpcAgentTransport {
	private readonly options: SubprocessRpcTransportOptions;
	private child: ChildProcess | null = null;
	private stopReading: (() => void) | null = null;
	private readonly eventListeners = new Set<(event: JsonAgentSessionEvent) => void>();
	private readonly pending = new Map<string, { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }>();
	private nextRequestId = 0;
	private stderr = "";
	private exitError: Error | null = null;

	constructor(options: SubprocessRpcTransportOptions = {}) {
		this.options = options;
	}

	async start(): Promise<void> {
		if (this.child) throw new Error("RPC agent transport is already started.");
		this.exitError = null;

		const [executable, ...prefixArgs] =
			this.options.command && this.options.command.length > 0
				? this.options.command
				: [process.execPath, resolveDefaultRpcCliPath()];
		const spawnArgs = [...prefixArgs, "--mode", "rpc", ...(this.options.args ?? [])];

		const child = spawn(executable!, spawnArgs, {
			cwd: this.options.cwd,
			env: { ...process.env, ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.child = child;

		child.stderr?.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString("utf-8");
		});
		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			const error = new Error(
				`RPC agent process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderr ? `: ${this.stderr.trim()}` : ""}`,
			);
			this.exitError = error;
			this.rejectAllPending(error);
		});
		child.once("error", (err) => {
			if (this.child !== child) return;
			const error = new Error(`RPC agent process error: ${err.message}`);
			this.exitError = error;
			this.rejectAllPending(error);
		});
		child.stdin?.on("error", (err) => {
			if (this.child !== child) return;
			const error = this.exitError ?? new Error(`RPC agent stdin error: ${err.message}`);
			this.exitError = error;
			this.rejectAllPending(error);
		});

		this.stopReading = attachJsonlLineReader(child.stdout!, (line) => this.handleLine(line));

		// Probe with `get_state` via connect(), or surface an immediate startup crash here.
		await new Promise((resolve) => setTimeout(resolve, 50));
		if (child.exitCode !== null) {
			throw this.exitError ?? new Error(`RPC agent process exited immediately with code ${child.exitCode}.`);
		}
	}

	async prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<PromptDisposition> {
		const response = await this.send({ type: "prompt", message, streamingBehavior });
		return extractData<{ disposition: PromptDisposition }>(response).disposition;
	}

	async abort(): Promise<void> {
		await this.send({ type: "abort" });
	}

	async getState(): Promise<RpcSessionState> {
		const response = await this.send({ type: "get_state" });
		return extractData<RpcSessionState>(response);
	}

	async getMessages(): Promise<AgentMessage[]> {
		const response = await this.send({ type: "get_messages" });
		return extractData<{ messages: AgentMessage[] }>(response).messages;
	}

	onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	async close(): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.child = null;
		this.stopReading?.();
		this.stopReading = null;
		this.rejectAllPending(new Error("RPC agent transport closed."));

		if (child.exitCode !== null) return;
		child.stdin?.end();
		child.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Process already exited.
				}
				resolve();
			}, 1000);
			timer.unref();
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	private send(body: RpcCommandBody): Promise<RpcResponse> {
		if (!this.child?.stdin) {
			return Promise.reject(this.exitError ?? new Error("RPC agent transport is not running."));
		}
		if (this.exitError) return Promise.reject(this.exitError);

		const id = `rpc_agent_${++this.nextRequestId}`;
		const payload = { ...body, id } as RpcCommand;
		const timeoutMs = this.options.requestTimeoutMs ?? 30_000;

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC agent request "${body.type}" timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			timer.unref();

			this.pending.set(id, {
				resolve: (res) => {
					clearTimeout(timer);
					resolve(res);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});

			try {
				this.child!.stdin!.write(serializeJsonLine(payload));
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object") return;
		const record = parsed as Record<string, unknown>;
		if (record.type === "response" && typeof record.id === "string") {
			const waiter = this.pending.get(record.id);
			if (waiter) {
				this.pending.delete(record.id);
				waiter.resolve(parsed as RpcResponse);
			}
			return;
		}
		for (const listener of [...this.eventListeners]) {
			listener(parsed as JsonAgentSessionEvent);
		}
	}

	private rejectAllPending(error: Error): void {
		const entries = [...this.pending.values()];
		this.pending.clear();
		for (const entry of entries) entry.reject(error);
	}
}

/**
 * Wraps an {@link RpcAgentTransport} as an {@link AgentSessionHandle} so the registry, lifecycle manager, message
 * bus, usage tracker, and Hub treat subprocess or remote agents identically to in-process sessions.
 */
export class RpcAgentSession implements AgentSessionHandle {
	private readonly transport: RpcAgentTransport;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	private readonly settleWaiters = new Set<() => void>();
	private readonly unsubTransport: () => void;
	private _isStreaming: boolean;
	private _sessionFile: string | undefined;
	private _messages: AgentMessage[];
	private _contextWindow: number;
	private _contextUsage: AgentContextUsage | undefined;
	private disposed = false;

	private constructor(transport: RpcAgentTransport, initialState: RpcSessionState, initialMessages: AgentMessage[]) {
		this.transport = transport;
		this._isStreaming = initialState.isStreaming;
		this._sessionFile = initialState.sessionFile;
		this._messages = [...initialMessages];
		this._contextWindow = initialState.model?.contextWindow ?? 0;
		this.unsubTransport = transport.onEvent((event) => this.handleTransportEvent(event));
	}

	/** Connect to an existing or custom {@link RpcAgentTransport} (subprocess, SSH, or remote bridge). */
	static async connect(transport: RpcAgentTransport): Promise<RpcAgentSession> {
		if (transport.start) await transport.start();
		try {
			const [state, messages] = await Promise.all([transport.getState(), transport.getMessages()]);
			return new RpcAgentSession(transport, state, messages);
		} catch (error) {
			await Promise.resolve(transport.close()).catch(() => undefined);
			throw error;
		}
	}

	/** Spawn a local or remote `pis --mode rpc` process and connect an {@link RpcAgentSession} to it. */
	static async spawn(options: SubprocessRpcTransportOptions = {}): Promise<RpcAgentSession> {
		const transport = new SubprocessRpcTransport(options);
		return RpcAgentSession.connect(transport);
	}

	get isStreaming(): boolean {
		return this._isStreaming;
	}

	get sessionFile(): string | undefined {
		return this._sessionFile;
	}

	get messages(): readonly AgentMessage[] {
		return this._messages;
	}

	getContextUsage(): AgentContextUsage | undefined {
		return this._contextUsage ? { ...this._contextUsage } : undefined;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this.disposed) throw new Error("RPC agent session has been disposed.");

		// Arm a settle waiter before sending the RPC prompt so a very fast run cannot settle before we await it.
		let settledBeforeResponse = false;
		let resolveRun: (() => void) | undefined;
		const runDone = new Promise<void>((resolve) => {
			resolveRun = resolve;
		});
		const onSettled = () => {
			settledBeforeResponse = true;
			this.settleWaiters.delete(onSettled);
			resolveRun?.();
		};
		this.settleWaiters.add(onSettled);

		let disposition: PromptDisposition;
		try {
			disposition = await this.transport.prompt(text, options?.streamingBehavior);
		} catch (error) {
			this.settleWaiters.delete(onSettled);
			throw error;
		}

		options?.preflightResult?.(disposition);
		if (disposition !== "started" || settledBeforeResponse) {
			this.settleWaiters.delete(onSettled);
			return;
		}
		await runDone;
	}

	async abort(): Promise<void> {
		if (this.disposed) return;
		await this.transport.abort();
	}

	dispose(): void {
		void this.close();
	}

	/** Dispose and wait for the underlying transport/subprocess to shut down cleanly. */
	async close(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this._isStreaming = false;
		this.unsubTransport();
		this.listeners.clear();
		this.flushSettleWaiters();
		await Promise.resolve(this.transport.close()).catch(() => undefined);
	}

	private handleTransportEvent(event: JsonAgentSessionEvent): void {
		if (this.disposed) return;
		switch (event.type) {
			case "agent_start":
				this._isStreaming = true;
				break;
			case "agent_settled":
				this._isStreaming = false;
				break;
			case "message_end":
				this._messages.push(event.message);
				if (event.message.role === "assistant" && this._contextWindow > 0) {
					const { usage } = event.message;
					const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
					this._contextUsage = {
						tokens,
						contextWindow: this._contextWindow,
						percent: (tokens / this._contextWindow) * 100,
					};
				}
				break;
			case "message_update":
				// Stripped wire delta without `message`; core agent observers only need lifecycle/tool/message_end.
				return;
			default:
				break;
		}

		const sessionEvent = event as AgentSessionEvent;
		for (const listener of [...this.listeners]) listener(sessionEvent);

		if (event.type === "agent_settled") {
			this.flushSettleWaiters();
		}
	}

	private flushSettleWaiters(): void {
		const waiters = [...this.settleWaiters];
		this.settleWaiters.clear();
		for (const resolve of waiters) resolve();
	}
}

function extractData<T>(response: RpcResponse): T {
	if (!response.success) {
		throw new Error(response.error || `RPC command "${response.command}" failed.`);
	}
	return (response as unknown as { data: T }).data;
}
