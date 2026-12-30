import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLspRequestContext } from "@oh-my-opencode/lsp-core/request-context";
import { afterEach, describe, expect, it } from "vitest";

import { callToolViaDaemon } from "../src/daemon-client.js";
import { DaemonUnreachableError } from "../src/ensure-daemon.js";
import type { DaemonPaths } from "../src/paths.js";
import { daemonTestPaths } from "./daemon-path-fixture.js";

const tempDirectories: string[] = [];

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writtenFile(name: string) {
	const root = mkdtempSync(join(tmpdir(), "lsp-daemon-unclaimed-"));
	tempDirectories.push(root);
	const filePath = join(root, name);
	writeFileSync(filePath, "");
	const context = parseLspRequestContext({
		cwd: root,
		projectConfigPaths: [join(root, ".codex", "lsp-client.json")],
		userConfigPath: join(root, "home", ".codex", "lsp-client.json"),
		installDecisionsPath: join(root, "home", ".codex", "lsp-install-decisions.json"),
		capabilities: { installDecisionTool: false },
	});
	return { filePath, context, paths: daemonTestPaths(join(root, "daemon")) };
}

function diagnostics(filePath: string, context: ReturnType<typeof writtenFile>["context"], paths: DaemonPaths) {
	const ensured: string[] = [];
	const result = callToolViaDaemon(
		"diagnostics",
		{ filePath, severity: "error" },
		{
			context,
			paths,
			ensure: async (ensurePaths) => {
				ensured.push(ensurePaths.socket);
				throw new DaemonUnreachableError(ensurePaths.socket);
			},
			probe: async () => false,
			sleep: async () => undefined,
		},
	);
	return { result, ensured };
}

describe("diagnostics for a file no LSP server claims", () => {
	it("#given a file whose extension no server claims #when diagnostics are requested #then the daemon is never started and the answer is not_configured", async () => {
		const { filePath, context, paths } = writtenFile("release.flag");

		const { result, ensured } = diagnostics(filePath, context, paths);

		const { details } = await result;

		expect(ensured).toEqual([]);
		expect(details).toMatchObject({ availability: { kind: "not_configured", extension: ".flag" } });
	});

	it("#given a file a builtin server claims #when diagnostics are requested #then the daemon is started for it", async () => {
		const { filePath, context, paths } = writtenFile("module.ts");

		const { result, ensured } = diagnostics(filePath, context, paths);
		await result;

		expect(ensured).toEqual([paths.socket]);
	});
});
