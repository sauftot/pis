// Classifies model-issued tool calls into activities (explore, edit, run, delegate, other) for summary lines.

import { isAbsolute, relative, sep } from "node:path";
import { toolCallTarget } from "../../../core/tools/tool-call-target.ts";
import {
	CODEMODE_TOOL_NAME,
	type CodemodeNestedCallStatus,
	type CodemodeToolDetails,
} from "../../../extensions/codemode/tool.ts";

/** Status of one activity: in flight, finished, or failed (cancelled counts as failed). */
export type ToolActivityStatus = "running" | "ok" | "error";

interface ToolActivityFields {
	/** File path relative to cwd, search pattern, first command line, agent names, or tool name. */
	target: string;
	status: ToolActivityStatus;
	/** Error text of a failed call. */
	error?: string;
}

/** What one tool call did, as one summary line counts it. `explore` tells files from searches. */
export type ToolActivity =
	| (ToolActivityFields & { kind: "explore"; explore: "file" | "search" })
	| (ToolActivityFields & { kind: "edit" | "run" | "delegate" | "other" });

/** One direct tool call as the chat knows it. */
export interface ToolCallInput {
	toolName: string;
	args: unknown;
	status: ToolActivityStatus;
	/** Result details; for codemode the {@link CodemodeToolDetails} listing the nested calls. */
	details: unknown;
	error?: string;
}

/** The activities of one direct call: one activity, or one per nested call of a codemode script. */
export function classifyToolCall(call: ToolCallInput, cwd: string): ToolActivity[] {
	if (call.toolName !== CODEMODE_TOOL_NAME) {
		return [classifyActivity(call.toolName, toolCallTarget(call.toolName, call.args), call.status, call.error, cwd)];
	}
	// Details of a codemode result are CodemodeToolDetails, or undefined before its first update.
	const nested = (call.details as CodemodeToolDetails | undefined)?.calls ?? [];
	const script: ToolActivity = { kind: "run", ...activityFields("script", call.status, call.error) };
	if (nested.length === 0) return [script];
	const activities = nested.map((nestedCall) =>
		classifyActivity(nestedCall.name, nestedCall.target, nestedStatus(nestedCall.status), nestedCall.error, cwd),
	);
	// The script's own state shows when no nested call carries it: still running after its calls finished,
	// or failed although every call succeeded.
	if (call.status !== "ok" && !activities.some((activity) => activity.status === call.status)) {
		activities.push(script);
	}
	return activities;
}

function classifyActivity(
	toolName: string,
	rawTarget: string | undefined,
	status: ToolActivityStatus,
	error: string | undefined,
	cwd: string,
): ToolActivity {
	const target = rawTarget ?? toolName;
	switch (toolName) {
		case "read":
		case "ls":
			return { kind: "explore", explore: "file", ...activityFields(fileTarget(target, cwd), status, error) };
		case "grep":
		case "find":
			return { kind: "explore", explore: "search", ...activityFields(target, status, error) };
		case "edit":
		case "write":
			return { kind: "edit", ...activityFields(fileTarget(target, cwd), status, error) };
		case "bash":
		case "powershell":
			return { kind: "run", ...activityFields(target.split("\n")[0], status, error) };
		case "task":
		case "message_agent":
		case "list_agents":
			return { kind: "delegate", ...activityFields(target, status, error) };
		default:
			return { kind: "other", ...activityFields(toolName, status, error) };
	}
}

/** The error text is kept only on failed activities. */
function activityFields(target: string, status: ToolActivityStatus, error: string | undefined): ToolActivityFields {
	return status === "error" && error !== undefined ? { target, status, error } : { target, status };
}

/** The path relative to cwd; paths outside cwd stay absolute. */
function fileTarget(path: string, cwd: string): string {
	if (!isAbsolute(path)) return path;
	const relativePath = relative(cwd, path);
	if (relativePath === "") return ".";
	return relativePath.split(sep)[0] === ".." || isAbsolute(relativePath) ? path : relativePath;
}

function nestedStatus(status: CodemodeNestedCallStatus): ToolActivityStatus {
	return status === "cancelled" ? "error" : status;
}
