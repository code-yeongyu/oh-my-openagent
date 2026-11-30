import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The packed omo-ai's engine runtime row (LEAD condition 4 on omo#15878): its one external, @code-yeongyu/senpi/engine,
// resolves to the consumer's pinned senpi both when the file is imported plainly and when an extension that senpi's own
// loader runs imports it, as a session's SDK cell does. Run with the consumer directory as cwd.
const consumer = process.cwd();
const engineFile = join(consumer, "node_modules/omo-ai/plugin/runtime/omo-sdk/engine.js");
const senpiRoot = join(consumer, "node_modules/@code-yeongyu/senpi");
const senpiManifest = JSON.parse(readFileSync(join(senpiRoot, "package.json"), "utf8"));
const senpiEntry = senpiManifest.exports["."].import ?? senpiManifest.exports["."];

const home = mkdtempSync(join(tmpdir(), "omo-engine-row-"));
const agentDir = join(home, ".omo", "agent");
mkdirSync(agentDir, { recursive: true });
Object.assign(process.env, {
	HOME: home,
	USERPROFILE: home,
	OMO_CODING_AGENT_DIR: agentDir,
	SENPI_CODING_AGENT_DIR: agentDir,
	PI_OFFLINE: "1",
});

const summary = (answer) =>
	answer?.kind === "ok"
		? {
				kind: "ok",
				models: answer.value.models.length,
				onlyAvailable: answer.value.models.every((model) => model.available === true),
			}
		: { kind: answer?.kind ?? "none", error: answer?.error ?? null };

try {
	const direct = await import(pathToFileURL(engineFile).href);
	const outside = summary(await direct.defaultEnginePort().models.list({ available: true }));

	const extension = join(home, "engine-row-extension.mjs");
	writeFileSync(
		extension,
		`export default async function () {\n  const row = await import(${JSON.stringify(pathToFileURL(engineFile).href)});\n  globalThis.__omoEngineRow = await row.defaultEnginePort().models.list({ available: true });\n}\n`,
	);
	const senpi = await import(pathToFileURL(join(senpiRoot, senpiEntry)).href);
	const loaded = await senpi.discoverAndLoadExtensions([extension], consumer, agentDir);
	const inEngine = summary(globalThis.__omoEngineRow);

	const ok = [outside, inEngine].every((leg) => leg.kind === "ok" && leg.onlyAvailable);
	process.stdout.write(
		`${JSON.stringify({ ok, senpiVersion: senpiManifest.version, outside, inEngine, loadErrors: loaded.errors?.length ?? 0 })}\n`,
	);
	if (!ok) process.exitCode = 1;
} finally {
	rmSync(home, { recursive: true, force: true });
}
