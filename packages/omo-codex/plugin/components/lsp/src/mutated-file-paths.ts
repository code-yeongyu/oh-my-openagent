const MUTATION_TOOL_NAMES = new Set(["apply_patch", "write", "edit", "multiedit", "multi_edit"]);
const SOURCE_PATH_FIELDS = ["path", "filePath", "file_path"] as const;
const SOURCE_PATH_ARRAY_FIELDS = ["paths", "filePaths", "file_paths"] as const;
const MOVE_PATH_FIELDS = ["movePath", "move_path"] as const;
const ADD_FILE_PREFIX = "*** Add File: ";
const UPDATE_FILE_PREFIX = "*** Update File: ";
const MOVE_TO_PREFIX = "*** Move to: ";

export interface MutatedFileInput {
	readonly tool_name?: unknown;
	readonly tool_input?: unknown;
	readonly tool_response?: unknown;
}

export function extractMutatedFilePaths(input: MutatedFileInput): string[] {
	if (!isMutationTool(input.tool_name)) return [];
	if (isFailedToolResponse(input.tool_response)) return [];

	const toolInput = isRecord(input.tool_input) ? input.tool_input : {};
	const paths = new Set<string>();
	addStringArray(paths, toolInput["paths"]);
	addStringArray(paths, toolInput["filePaths"]);
	addStringArray(paths, toolInput["file_paths"]);
	addPathRecord(paths, toolInput);
	addPatchPayloads(paths, toolInput);
	addPatchFiles(paths, toolInput["files"]);
	addPatchFiles(paths, toolInput["changes"]);
	return [...paths];
}

function isMutationTool(value: unknown): boolean {
	if (typeof value !== "string") return false;
	return MUTATION_TOOL_NAMES.has(value.toLowerCase());
}

function isFailedToolResponse(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		value["isError"] === true || value["is_error"] === true || value["error"] === true || value["status"] === "error"
	);
}

function addStringValue(paths: Set<string>, value: unknown): void {
	if (typeof value === "string" && value.length > 0) {
		paths.add(value);
	}
}

function addStringArray(paths: Set<string>, value: unknown): void {
	if (!Array.isArray(value)) return;
	for (const item of value) {
		addStringValue(paths, item);
	}
}

function deleteStringValue(paths: Set<string>, value: unknown): void {
	if (typeof value === "string" && value.length > 0) paths.delete(value);
}

function deleteStringArray(paths: Set<string>, value: unknown): void {
	if (!Array.isArray(value)) return;
	for (const item of value) deleteStringValue(paths, item);
}

function addPatchPayloads(paths: Set<string>, input: Record<string, unknown>): void {
	addPatchInput(paths, input["input"]);
	addPatchInput(paths, input["patch"]);
	addPatchInput(paths, input["command"]);
}

function addPatchInput(paths: Set<string>, value: unknown): void {
	if (typeof value !== "string") return;
	let moveSource: string | undefined;
	for (const line of value.split("\n")) {
		if (line.startsWith(ADD_FILE_PREFIX)) {
			moveSource = undefined;
			addStringValue(paths, line.slice(ADD_FILE_PREFIX.length).trim());
			continue;
		}
		if (line.startsWith(UPDATE_FILE_PREFIX)) {
			const source = line.slice(UPDATE_FILE_PREFIX.length).trim();
			moveSource = undefined;
			if (source.length > 0) {
				paths.add(source);
				moveSource = source;
			}
			continue;
		}
		if (line.startsWith(MOVE_TO_PREFIX)) {
			const destination = line.slice(MOVE_TO_PREFIX.length).trim();
			if (moveSource !== undefined) paths.delete(moveSource);
			addStringValue(paths, destination);
			moveSource = undefined;
			continue;
		}
		if (line.startsWith("*** ")) moveSource = undefined;
	}
}

function addPatchFiles(paths: Set<string>, value: unknown): void {
	if (!Array.isArray(value)) return;
	for (const item of value) {
		if (!isRecord(item)) continue;
		addPathRecord(paths, item);
	}
}

function addPathRecord(paths: Set<string>, record: Record<string, unknown>): void {
	const movePath = firstStringValue(record, MOVE_PATH_FIELDS);
	if (movePath !== undefined) {
		const hasSingularSource = SOURCE_PATH_FIELDS.some((field) => {
			const source = record[field];
			return typeof source === "string" && source.length > 0;
		});
		if (hasSingularSource) {
			for (const field of SOURCE_PATH_FIELDS) deleteStringValue(paths, record[field]);
		} else {
			for (const field of SOURCE_PATH_ARRAY_FIELDS) deleteStringArray(paths, record[field]);
		}
		paths.add(movePath);
		return;
	}
	for (const field of SOURCE_PATH_FIELDS) {
		addStringValue(paths, record[field]);
	}
}

function firstStringValue(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
	for (const field of fields) {
		const value = record[field];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
