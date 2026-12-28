import { expect, test } from "bun:test"
import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { RELEASE_COMPILE_ARGS, senpiWorkerCompileArgs } from "./senpi-worker-compile"
import { removeTreeSync } from "../test-support/remove-tree"

const IS_WINDOWS = process.platform === "win32"
// Windows shard 2a runs under --parallel alongside Defender scans; 30s was exhausted at ~36.6s (#16369).
const COMPILE_TIMEOUT_MS = IS_WINDOWS ? 90_000 : 60_000
// Cold-starting a freshly compiled executable + three workers can stall briefly under Windows Defender.
const RUN_TIMEOUT_MS = IS_WINDOWS ? 30_000 : 15_000
// Static numeric const (lint-ratchet pin) strictly above max compile (90s) + run (30s) + removeTreeSync (~6s)
// so spawnSync deadlines always report structured diagnostics before the outer test watchdog fires.
const TEST_TIMEOUT_MS = 135_000

function formatSpawnFailure(label: string, result: SpawnSyncReturns<string>): string {
  const error = result.error as NodeJS.ErrnoException | undefined
  const errorText = error ? `${error.code ? `${error.code}: ` : ""}${error.message}` : "none"
  return [
    `${label} failed`,
    `status=${String(result.status)}`,
    `signal=${String(result.signal)}`,
    `error=${errorText}`,
    `stdout=${result.stdout ?? ""}`,
    `stderr=${result.stderr ?? ""}`,
  ].join("\n")
}

test.each(["directory", "bun-link", "external-link"])(
  "#given a %s worker engine #when compiled and relocated #then two workers and the path identity worker start and the kill-guard judge imports without source files",
  (layout) => {
    const scratch = mkdtempSync(join(tmpdir(), "omo-worker-compile-"))
    try {
      // given: mirror the published engine layout and compile-time worker contract.
      const buildRoot = join(scratch, "build")
      const root = join(buildRoot, "source")
      const packagePath = join(root, "node_modules/@code-yeongyu/senpi")
      const physicalPackage =
        layout === "directory"
          ? packagePath
          : layout === "bun-link"
            ? join(root, "node_modules/.bun/senpi/node_modules/@code-yeongyu/senpi")
            : join(buildRoot, "engine")
      mkdirSync(join(physicalPackage, "dist/modes/rpc"), { recursive: true })
      mkdirSync(join(physicalPackage, "dist/core/kill-guard"), { recursive: true })
      mkdirSync(join(physicalPackage, "dist/core/permission"), { recursive: true })
      if (layout !== "directory") {
        mkdirSync(dirname(packagePath), { recursive: true })
        symlinkSync(physicalPackage, packagePath, "junction")
      }
      writeFileSync(
        join(packagePath, "package.json"),
        JSON.stringify({
          name: "@code-yeongyu/senpi",
          type: "module",
          exports: {
            "./session-worker": { import: "./dist/modes/rpc/session-worker.js" },
            "./kill-guard": { import: "./dist/core/kill-guard/index.js" },
            "./path-identity-worker": { import: "./dist/core/permission/path-identity-worker.js" },
          },
        }),
      )
      const worker = join(packagePath, "dist/modes/rpc/session-worker.js")
      writeFileSync(worker, `import { parentPort } from "node:worker_threads"; parentPort.postMessage("ready");`)
      // The judge a codemode kernel imports by URL (senpi#5358 host.ts judgeModuleUrl), never through the bundle graph.
      writeFileSync(join(packagePath, "dist/core/kill-guard/index.js"), `export const KILL_GUARD_TAG = "judge-ok";`)
      // The permission system starts this by the define's name, as senpi's path-identity-transport.ts does in a binary.
      writeFileSync(
        join(packagePath, "dist/core/permission/path-identity-worker.js"),
        `import { parentPort } from "node:worker_threads"; parentPort.postMessage("path-identity-ok");`,
      )
      const entry = join(root, "entry.ts")
      writeFileSync(
        entry,
        `import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
const judgePath = typeof SENPI_KILL_GUARD_ENTRY === "string" ? SENPI_KILL_GUARD_ENTRY : "./src/core/kill-guard/index.ts";
const judge = await import(pathToFileURL(fileURLToPath(new URL(judgePath, import.meta.url))).href);
const path = typeof SENPI_RPC_SESSION_WORKER_ENTRY === "string" ? SENPI_RPC_SESSION_WORKER_ENTRY : "./src/modes/rpc/session-worker.ts";
await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
  const worker = new Worker(fileURLToPath(new URL(path, import.meta.url)).replaceAll("\\\\", "/"));
  worker.once("error", reject);
  // The worker posts once and exits on its own. Awaiting terminate() from its message handler races
  // that exit: Bun 1.4.4 re-emits queued messages from #onClose before it records the exit code, and a
  // terminate() issued there never settles, pinning the process (#11940). Wait for the exit instead.
  let message;
  worker.once("message", (value) => { message = value; });
  worker.once("exit", (code) => code === 0 && message !== undefined ? resolve(message) : reject(new Error(\`worker exited \${code} before ready\`)));
})));
const identityEntry = typeof SENPI_PATH_IDENTITY_WORKER_ENTRY === "string" ? SENPI_PATH_IDENTITY_WORKER_ENTRY : "./src/core/extensions/builtin/permission-system/path-identity-worker.ts";
const identity = await new Promise((resolve, reject) => {
  const worker = new Worker(identityEntry);
  worker.once("error", reject);
  worker.once("message", (value) => { resolve(value); });
});
console.log("two-workers-ready " + judge.KILL_GUARD_TAG + " " + identity);
process.exit(0);`,
      )
      const binary = join(scratch, IS_WINDOWS ? "omo.exe" : "omo")
      // when: use the same args as the release builder, then remove the entire source.
      const built = spawnSync(
        process.execPath,
        ["build", "--compile", ...RELEASE_COMPILE_ARGS, entry, ...senpiWorkerCompileArgs(root), "--outfile", binary],
        { cwd: root, encoding: "utf8", timeout: COMPILE_TIMEOUT_MS },
      )
      expect(built.status, formatSpawnFailure("bun build --compile", built)).toBe(0)
      console.log(
        JSON.stringify({
          layout,
          bun: Bun.version,
          revision: Bun.revision,
          platform: process.platform,
          arch: process.arch,
          binarySha256: createHash("sha256").update(readFileSync(binary)).digest("hex"),
        }),
      )
      const relocated = join(scratch, "relocated")
      mkdirSync(relocated)
      const moved = join(relocated, IS_WINDOWS ? "omo.exe" : "omo")
      renameSync(binary, moved)
      removeTreeSync(buildRoot, { maxRetries: 10, retryDelay: 100 })
      const result = spawnSync(moved, [], { cwd: relocated, encoding: "utf8", timeout: RUN_TIMEOUT_MS })
      // then
      expect(result.status, formatSpawnFailure("relocated binary", result)).toBe(0)
      expect(result.stdout.trim()).toBe("two-workers-ready judge-ok path-identity-ok")

      // The LSP daemon runs a sidecar with the relocated executable as its interpreter.
      const helper = join(relocated, "helper.mjs")
      writeFileSync(helper, 'console.log("helper-ready")')
      const interpreted = spawnSync(moved, [helper], {
        cwd: relocated,
        env: { ...process.env, BUN_BE_BUN: "1" },
        encoding: "utf8",
        timeout: RUN_TIMEOUT_MS,
      })
      expect(interpreted.status, formatSpawnFailure("relocated helper", interpreted)).toBe(0)
      expect(interpreted.stdout.trim()).toBe("helper-ready")
    } finally {
      // Windows keeps a just-executed image locked briefly after the process exits; allow the same
      // bounded release window the isolation-core fixtures use for this EBUSY family.
      removeTreeSync(scratch, { maxRetries: 10, retryDelay: 500 })
    }
  },
  TEST_TIMEOUT_MS,
)

test("#given no engine exporting the worker entries #when resolving compile args #then the legacy graph stays unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "omo-worker-legacy-"))
  try {
    expect(senpiWorkerCompileArgs(root)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
