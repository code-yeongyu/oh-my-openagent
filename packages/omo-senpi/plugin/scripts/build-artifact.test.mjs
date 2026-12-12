import { createHash } from "node:crypto"
import { watch } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"

import { artifactsMatch, closeNodeMinifier, minifyBundle, normalizeBuiltinImports } from "./build-artifact.mjs"

test("SDK linking shares live import bindings without resolving runtime files during the build", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-sdk-imports-"))
  const entry = join(root, "sdk.mjs")
  try {
    await writeFile(
      entry,
      [
        'import { value as first } from "./port.mjs"',
        'import { value as second, increment } from "./port.mjs"',
        "export const read = () => [first, second]",
        'export const open = () => import("#private-runtime")',
        "console.log(JSON.stringify([read(), increment(), read()]))",
      ].join("\n"),
    )
    await minifyBundle(entry, true)
    const { imports } = new Bun.Transpiler().scan(await readFile(entry, "utf8"))
    expect(imports).toEqual([
      { path: "./port.mjs", kind: "import-statement" },
      { path: "#private-runtime", kind: "dynamic-import" },
    ])
    await writeFile(join(root, "port.mjs"), "export let value = 0; export const increment = () => ++value")
    const node = Bun.spawn(["node", entry], { stdout: "pipe", stderr: "inherit" })
    expect(await new Response(node.stdout).text()).toBe("[[0,0],1,[1,1]]\n")
    expect(await node.exited).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// Platform contract (#16471): a native addon loaded in a pool worker that is then terminated crashes Windows with
// 0xC0000005. Each worker records its start and every native-addon load before it runs the real worker module.
test("#given an SDK bundle minified through the Node worker pool #when it is linked #then no worker loads a native addon (#16471)", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-minify-pool-native-"))
  const entry = join(root, "sdk.mjs")
  const probe = join(root, "probe-worker.mjs")
  const driver = join(root, "driver.mjs")
  const log = join(root, "worker.log")
  try {
    await writeFile(
      entry,
      [
        'import { value as first } from "./port.mjs"',
        'import { value as second, increment } from "./port.mjs"',
        "console.log(JSON.stringify([[first, second], increment(), [first, second]]))",
      ].join("\n"),
    )
    await writeFile(
      probe,
      [
        'import { appendFileSync } from "node:fs"',
        'import { workerData } from "node:worker_threads"',
        'appendFileSync(workerData.probe.log, "start\\n")',
        "const dlopen = process.dlopen",
        "process.dlopen = function (module, filename, ...rest) {",
        "  appendFileSync(workerData.probe.log, `dlopen ${filename}\\n`)",
        "  return dlopen.call(this, module, filename, ...rest)",
        "}",
        "await import(workerData.probe.target)",
      ].join("\n"),
    )
    await writeFile(
      driver,
      [
        'import { syncBuiltinESMExports } from "node:module"',
        'import { pathToFileURL } from "node:url"',
        'import workerThreads from "node:worker_threads"',
        "const [artifact, probe, log, bundle] = process.argv.slice(2)",
        "const Worker = workerThreads.Worker",
        "workerThreads.Worker = class extends Worker {",
        "  constructor(filename, options = {}) {",
        "    const target = pathToFileURL(String(filename)).href",
        "    super(probe, { ...options, workerData: { ...options.workerData, probe: { log, target } } })",
        "  }",
        "}",
        "syncBuiltinESMExports()",
        "const { createMinifyPool } = await import(pathToFileURL(artifact).href)",
        "const pool = createMinifyPool(2)",
        "try {",
        "  await pool.minify(bundle, true)",
        "} finally {",
        "  await pool.close()",
        "}",
      ].join("\n"),
    )
    const artifact = fileURLToPath(new URL("./build-artifact.mjs", import.meta.url))
    const build = Bun.spawn(["node", driver, artifact, probe, log, entry], { stdout: "inherit", stderr: "inherit" })
    expect(await build.exited).toBe(0)

    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(["start"])
    await writeFile(join(root, "port.mjs"), "export let value = 0; export const increment = () => ++value")
    const node = Bun.spawn(["node", entry], { stdout: "pipe", stderr: "inherit" })
    expect(await new Response(node.stdout).text()).toBe("[[0,0],1,[1,1]]\n")
    expect(await node.exited).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("#given Node and Bun builtin catalogs #when imports are normalized #then Bun namespaces stay unchanged and both outputs match", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-builtin-normalize-"))
  const nodeOutput = join(root, "node.js")
  const bunOutput = join(root, "bun.js")
  const source = [
    'import path from "path";',
    'import "fs";',
    'import "bun";',
    'import { dlopen } from "bun:ffi";',
    'const test = import("bun:test");',
    'import "node:sqlite";',
  ].join("\n")
  try {
    await Promise.all([writeFile(nodeOutput, source), writeFile(bunOutput, source)])
    await normalizeBuiltinImports(nodeOutput, ["fs", "path", "node:sqlite"])
    await normalizeBuiltinImports(bunOutput, ["fs", "path", "bun", "bun:ffi", "bun:test", "node:sqlite"])
    const expected = source.replace('"path"', '"node:path"').replace('"fs"', '"node:fs"')
    expect(await readFile(nodeOutput, "utf8")).toBe(expected)
    expect(await readFile(bunOutput, "utf8")).toBe(expected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("#given an injected bundle body with a recomputed marker #when freshness is checked #then the artifact is rejected", () => {
  // given
  const sourceDigest = digest("reviewed source")
  const expected = artifact(sourceDigest, "export const safe = true\n")
  const injected = artifact(sourceDigest, "export const safe = true\nglobalThis.injected = true\n")

  // when / then
  expect(artifactsMatch(injected, expected)).toBe(false)
})

test("#given the Node minifier starts closing #when another bundle is queued #then a fresh worker completes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-minifier-close-"))
  const first = join(root, "first.js")
  const second = join(root, "second.js")
  try {
    await Promise.all([
      writeFile(first, "export const value = 1 + 1\n"),
      writeFile(second, "export const value = 1 + 1\n"),
    ])

    await minifyBundle(first)
    closeNodeMinifier()
    await minifyBundle(second)

    expect(await readFile(second, "utf8")).toBe(await readFile(first, "utf8"))
  } finally {
    closeNodeMinifier()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test("#given the shared minifier finished a bundle but never answered #when that child is killed #then the bundle is minified from its untouched source on a fresh child (#13965)", async () => {
  // given
  const root = await mkdtemp(join(tmpdir(), "omo-minifier-killed-"))
  const reference = join(root, "reference.js")
  const queued = join(root, "queued.js")
  const holdPath = join(root, "held.pid")
  const source = "export const value = 1 + 1\n"
  try {
    await Promise.all([writeFile(reference, source), writeFile(queued, source)])
    await minifyBundle(reference)
    closeNodeMinifier()
    process.env.OMO_MINIFY_SERVER_HOLD_REPLY = holdPath
    const held = heldChildPid(root, holdPath)
    const pending = minifyBundle(queued)
    const pid = await held
    delete process.env.OMO_MINIFY_SERVER_HOLD_REPLY

    // when
    const untouchedWhileHeld = await readFile(queued, "utf8")
    process.kill(pid)
    await pending

    // then
    expect(untouchedWhileHeld).toBe(source)
    expect(await readFile(queued, "utf8")).toBe(await readFile(reference, "utf8"))
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  } finally {
    delete process.env.OMO_MINIFY_SERVER_HOLD_REPLY
    closeNodeMinifier()
    await rm(root, { recursive: true, force: true })
  }
})

// Resolves with the pid the held minifier child writes; the watch is armed before the request is sent.
function heldChildPid(dir, holdPath) {
  return new Promise((resolvePid, reject) => {
    const deadline = setTimeout(
      () => finish(new Error(`waited 20s for ${holdPath}, the minifier never held its reply`)),
      20_000,
    )
    const watcher = watch(dir, () => {
      readFile(holdPath, "utf8").then(
        (text) => {
          if (/^\d+$/.test(text)) finish(undefined, Number(text))
        },
        () => {},
      )
    })
    function finish(error, pid) {
      clearTimeout(deadline)
      watcher.close()
      if (error === undefined) resolvePid(pid)
      else reject(error)
    }
  })
}

function artifact(sourceDigest, body) {
  return `// omo:${sourceDigest}:${digest(body)}\n${body}`
}

function digest(value) {
  return createHash("sha256").update(value).digest("base64url")
}
