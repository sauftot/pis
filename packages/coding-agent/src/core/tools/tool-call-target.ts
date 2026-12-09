// The raw target of a tool call (path, pattern, command, agent), read from the call's full arguments.

/** The raw target of a call: the path, pattern, first command line or agent names its arguments name, if any. */
export function toolCallTarget(toolName: string, args: unknown): string | undefined {
	// Arguments come from the model: any field may be missing or of the wrong type.
	if (typeof args !== "object" || args === null) return undefined;
	const fields = args as Record<string, unknown>;
	switch (toolName) {
		case "read":
		case "ls":
		case "edit":
		case "write":
			return stringField(fields, "path");
		case "grep":
		case "find":
			return stringField(fields, "pattern");
		case "bash":
		case "powershell":
			return stringField(fields, "command")?.split("\n")[0];
		case "task":
			return taskNames(fields.tasks);
		case "message_agent":
			return stringField(fields, "to");
		default:
			return undefined;
	}
}

function stringField(fields: Record<string, unknown>, name: string): string | undefined {
	const value = fields[name];
	return typeof value === "string" ? value : undefined;
}

/** The names of a `task` call's tasks, or their agent types where unnamed, joined with `, `. */
function taskNames(tasks: unknown): string | undefined {
	if (!Array.isArray(tasks)) return undefined;
	const names = tasks.flatMap((task) => {
		if (typeof task !== "object" || task === null) return [];
		const fields = task as Record<string, unknown>;
		const name = stringField(fields, "name") ?? stringField(fields, "agent");
		return name ? [name] : [];
	});
	return names.length > 0 ? names.join(", ") : undefined;
}
