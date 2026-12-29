import { expect, test } from "bun:test"
import { once } from "node:events"
import { createServer } from "node:net"
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { join, resolve } from "node:path"
import { fixture } from "../test-fixture"
import { IsolationUnavailableError } from "../backend"
import { exists } from "../git/command"
import { ReflinkBackend } from "./reflink"
import { runtime, type BackendRuntime } from "./runtime"

/** Linux with a `cp` that copies on any filesystem. Like the real one, it stops at whatever it cannot read or write. */
function linux(refuse: (call: number) => string | undefined = () => undefined) {
  const calls: string[][] = []
  const run: BackendRuntime["run"] = async (argv, cwd = "") => {
    const stderr = refuse(calls.push(argv))
    if (stderr) return { code: 1, stdout: "", stderr }
    const names = argv.slice(argv.indexOf("--") + 1)
    const target = resolve(cwd, names.pop() ?? "")
    const into = await exists(target)
    for (const name of names) {
      const options = {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
        errorOnExist: true,
        force: false,
      }
      await cp(join(cwd, name), into ? join(target, name) : target, options)
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const io: BackendRuntime = { ...runtime, platform: "linux", which: () => true, run }
  return { io, calls }
}

test("reflink clone preserves metadata and symlinks and isolates writes", async () => {
  const f = await fixture(),
    merged = join(f.root, "merged"),
    data = join(f.repoRoot, "dir", "data")
  await mkdir(join(f.repoRoot, "dir"))
  await writeFile(data, "original")
  await chmod(data, 0o751)
  await utimes(data, 1234567890, 1234567890)
  await symlink("dir/data", join(f.repoRoot, "link"))
  await utimes(f.repoRoot, 1234567890, 1234567890)
  const backend = new ReflinkBackend(linux().io)
  expect((await backend.probe(f.repoRoot, { id: "probe", baseDir: f.root, crossDevice: false })).available).toBe(true)
  await backend.start(f.repoRoot, merged, { id: "walk", baseDir: f.root, crossDevice: false })
  expect((await readdir(merged)).sort()).toEqual(["dir", "link"])
  // The clone recreates the stored target verbatim; its textual form is the
  // platform's own (win32 readlink returns backslash-separated targets).
  expect(await readlink(join(merged, "link"))).toBe(join("dir", "data"))
  expect((await lstat(join(merged, "link"))).isSymbolicLink()).toBe(true)
  expect((await stat(merged)).mtimeMs).toBe(1234567890000)
  expect((await stat(join(merged, "dir", "data"))).mtimeMs).toBe(1234567890000)
  if (process.platform !== "win32") expect((await stat(join(merged, "dir", "data"))).mode & 0o777).toBe(0o751)
  await writeFile(join(merged, "dir", "data"), "changed")
  expect(await readFile(data, "utf8")).toBe("original")
  await backend.stop(merged)
  await expect(access(merged)).rejects.toThrow()
})

test("a folder too large for one cp is cloned in parts, with its own mode", async () => {
  const f = await fixture(),
    merged = join(f.root, "merged"),
    large = join(f.repoRoot, "outer", "large")
  await mkdir(join(large, "inner"), { recursive: true })
  const names = Array.from({ length: 1100 }, (_, index) => `file${index}`)
  await Promise.all([...names, join("inner", "leaf")].map((name) => writeFile(join(large, name), name)))
  if (process.platform !== "win32") await chmod(large, 0o555)
  const { io, calls } = linux()
  try {
    await new ReflinkBackend(io).start(f.repoRoot, merged, { id: "parts", baseDir: f.root, crossDevice: false })
    const clone = join(merged, "outer", "large")
    // The first call is the probe.
    expect(calls.length - 1).toBeGreaterThan(1)
    expect((await readdir(clone)).sort()).toEqual([...names, "inner"].sort())
    expect(await readFile(join(clone, "file1099"), "utf8")).toBe("file1099")
    expect(await readFile(join(clone, "inner", "leaf"), "utf8")).toBe(join("inner", "leaf"))
    if (process.platform !== "win32") expect((await stat(clone)).mode & 0o777).toBe(0o555)
  } finally {
    for (const path of [large, join(merged, "outer", "large")]) if (await exists(path)) await chmod(path, 0o755)
  }
})

test("a clone that turns out unsupported part-way removes all partial output", async () => {
  const f = await fixture(),
    merged = join(f.root, "merged")
  await writeFile(join(f.repoRoot, "a"), "a")
  const { io, calls } = linux((call) => (call === 2 ? "cp: failed to clone 'a': Operation not supported" : undefined))
  const backend = new ReflinkBackend(io)
  expect((await backend.probe(f.repoRoot, { id: "probe", baseDir: f.root, crossDevice: false })).available).toBe(true)
  await expect(
    backend.start(f.repoRoot, merged, { id: "walk", baseDir: f.root, crossDevice: false }),
  ).rejects.toBeInstanceOf(IsolationUnavailableError)
  expect(calls).toHaveLength(2)
  await expect(access(merged)).rejects.toThrow()
})

test("a clone that fails for every file gives one line as the reason", async () => {
  const f = await fixture()
  await writeFile(join(f.repoRoot, "a"), "a")
  const lines = Array.from(
    { length: 5000 },
    (_, at) => `cp: failed to clone 'm/${at}' from '${at}': Invalid cross-device link`,
  )
  const { io } = linux((call) => (call === 2 ? lines.join("\n") : undefined))
  const start = new ReflinkBackend(io).start(f.repoRoot, join(f.root, "merged"), {
    id: "lines",
    baseDir: f.root,
    crossDevice: false,
  })
  await expect(start).rejects.toEqual(new IsolationUnavailableError(lines[0]))
})

test("probe rejects a different target device without running cp", async () => {
  const f = await fixture()
  const { io, calls } = linux()
  const backend = new ReflinkBackend({ ...io, device: async (path) => (path === f.repoRoot ? 1 : 2) })
  const result = await backend.probe(f.repoRoot, { id: "probe", baseDir: f.homeDir, crossDevice: false })
  expect(result.available).toBe(false)
  expect(calls).toEqual([])
})

test("failed probe disables direct start rather than retrying an unsupported clone", async () => {
  const f = await fixture()
  const { io, calls } = linux(() => "cp: failed to clone 'clone' from 'source': Operation not supported")
  const backend = new ReflinkBackend(io)
  expect((await backend.probe(f.repoRoot, { id: "probe", baseDir: f.root, crossDevice: false })).available).toBe(false)
  await expect(
    backend.start(f.repoRoot, join(f.root, "merged"), { id: "probe", baseDir: f.root, crossDevice: false }),
  ).rejects.toBeInstanceOf(IsolationUnavailableError)
  expect(calls).toHaveLength(1)
})

test("the ceiling for real copies does not limit a clone that shares its blocks", async () => {
  const f = await fixture(),
    merged = join(f.root, "merged")
  await writeFile(join(f.repoRoot, "data"), "123456")
  await new ReflinkBackend(linux().io).start(f.repoRoot, merged, {
    id: "large",
    baseDir: f.root,
    crossDevice: false,
    maxCopyBytes: 5,
  })
  expect(await readFile(join(merged, "data"), "utf8")).toBe("123456")
})

test("a home directory that is the repository leaves out the clones and the desktop app's data", async () => {
  const f = await fixture(),
    baseDir = join(f.repoRoot, ".omo", "wt", "t1"),
    merged = join(baseDir, "m")
  await mkdir(baseDir, { recursive: true })
  await writeFile(join(f.repoRoot, "data"), "source")
  await writeFile(join(f.repoRoot, ".omo", "config"), "kept")
  for (const other of [join("wt", "t0"), "desktop"]) {
    await mkdir(join(f.repoRoot, ".omo", other), { recursive: true })
    await writeFile(join(f.repoRoot, ".omo", other, "file"), "left out")
  }
  await new ReflinkBackend(linux().io).start(f.repoRoot, merged, { id: "self", baseDir, crossDevice: false })
  expect(await readFile(join(merged, "data"), "utf8")).toBe("source")
  expect(await readFile(join(merged, ".omo", "config"), "utf8")).toBe("kept")
  await expect(access(join(merged, ".omo", "wt"))).rejects.toThrow()
  await expect(access(join(merged, ".omo", "desktop"))).rejects.toThrow()
})

test.skipIf(process.platform === "win32")(
  "reflink clone skips sockets and FIFOs rather than opening them",
  async () => {
    const f = await fixture(),
      merged = join(f.root, "merged")
    await mkdir(join(f.repoRoot, "run"))
    const fifo = await runtime.run(["mkfifo", join(f.repoRoot, "run", "fifo")])
    expect(fifo.code).toBe(0)
    await writeFile(join(f.repoRoot, "run", "data"), "source")
    const server = createServer()
    const listening = once(server, "listening", { signal: AbortSignal.timeout(5000) })
    server.listen(join(f.repoRoot, "sock"))
    await listening
    try {
      await new ReflinkBackend(linux().io).start(f.repoRoot, merged, {
        id: "special",
        baseDir: f.root,
        crossDevice: false,
      })
      expect((await readdir(merged, { recursive: true })).sort()).toEqual(["run", join("run", "data")])
    } finally {
      const closed = once(server, "close", { signal: AbortSignal.timeout(5000) })
      server.close()
      await closed
    }
  },
)
