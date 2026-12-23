import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { shouldUseShellForCommand } from "../scripts/build-command.mjs";
import { MAX_IN_TEST_BUDGET_MS } from "../vitest.config.js";

describe("LSP daemon build command invocation", () => {
	it("builds a runnable CLI and stamps its version under a path containing spaces", ({ onTestFinished }) => {
		// given
		const root = mkdtempSync(join(tmpdir(), "lsp daemon build-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const dist = join(root, "dist");

		// when
		const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
			cwd: new URL("..", import.meta.url),
			env: { ...process.env, OMO_LSP_DAEMON_DIST: dist },
			encoding: "utf8",
			timeout: MAX_IN_TEST_BUDGET_MS,
		});

		// then
		expect(build.status, build.error?.message ?? build.stdout + build.stderr).toBe(0);
		const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		expect(JSON.parse(readFileSync(join(dist, "package.json"), "utf8"))).toMatchObject({ version });
		const reply = execFileSync(process.execPath, [join(dist, "cli.js"), "mcp"], {
			env: { OMO_LSP_DAEMON_DIR: root },
			input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
			encoding: "utf8",
			timeout: MAX_IN_TEST_BUDGET_MS,
		});
		expect(JSON.parse(reply)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
	});

	it("does not shell an absolute Windows runtime path containing spaces", () => {
		expect(shouldUseShellForCommand("C:\\Program Files\\nodejs\\node.exe", "win32")).toBe(false);
	});

	it("keeps shell resolution for bare Windows package commands", () => {
		expect(shouldUseShellForCommand("bun", "win32")).toBe(true);
		expect(shouldUseShellForCommand("tsc", "win32")).toBe(true);
	});

	it("does not use a shell for POSIX commands", () => {
		expect(shouldUseShellForCommand("bun", "darwin")).toBe(false);
	});
});
