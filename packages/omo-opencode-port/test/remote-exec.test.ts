// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  atomicWriteRemoteFile,
  sha256Hex,
  type RemoteFileTransport,
} from "../src/features/file-refs.ts"
import {
  buildRemoteArgv,
  createDefaultRemoteExecSpawnPort,
  createRemoteExecFeature,
  createRemoteExecPort,
  findNetForward,
  netForwardsPath,
  parseRemoteExecConfig,
  readNetForwards,
  recordNetForward,
  removeNetForward,
  REMOTE_EXEC_SERVICES,
  REMOTE_EXEC_TOOLS,
  type RemoteExecPort,
  type RemoteExecRemoteConfig,
  type RemoteExecResult,
  type RemoteExecSpawnOptions,
  type RemoteExecSpawnPort,
} from "../src/features/remote-exec.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function shaOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function shaOfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

const REMOTES: RemoteExecRemoteConfig[] = [
  { name: "alpha", kind: "ssh", host: "user@alpha.internal" },
  { name: "term", kind: "hc", host: "tb1" },
]

function fakeWhich(name: string): string {
  return `/fake/bin/${name}`
}
function absentHcWhich(name: string): string | null {
  return name === "hc" ? null : `/fake/bin/${name}`
}

interface SpawnCall {
  binary: string
  args: string[]
  options?: RemoteExecSpawnOptions
}

type Seed = Record<string, string | Uint8Array>

/** Fake ssh/hc binaries backed by an in-memory remote filesystem. */
function makeFakeSpawn(seed: Seed = {}) {
  const files = new Map<string, Uint8Array>()
  for (const [path, value] of Object.entries(seed)) {
    files.set(path, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value))
  }
  const calls: SpawnCall[] = []
  const spawn: RemoteExecSpawnPort = (binary, args, options) => {
    calls.push({
      binary,
      args: [...args],
      options:
        options !== undefined
          ? {
              ...options,
              ...(options.input instanceof Uint8Array ? { input: new Uint8Array(options.input) } : {}),
            }
          : undefined,
    })
    if (args[0] === "-N") return { status: null, pid: 7777, stdout: "", stderr: "" }
    if (args[0] === "net") return { status: null, pid: 8888, stdout: "", stderr: "" }
    let remoteArgv: string[]
    if (args[0] === "exec") {
      const dd = args.indexOf("--")
      remoteArgv = dd === -1 ? [] : args.slice(dd + 1)
    } else {
      remoteArgv = args.slice(2)
    }
    const cmd = remoteArgv[0] ?? ""
    const rest = remoteArgv.slice(1)
    if (cmd === "mkdir") return { status: 0, stdout: "", stderr: "" }
    if (cmd === "tee") {
      const target = rest[0] ?? ""
      const input = options?.input instanceof Uint8Array ? new Uint8Array(options.input) : new Uint8Array(0)
      files.set(target, input)
      return { status: 0, stdout: input, stderr: "" }
    }
    if (cmd === "mv") {
      const src = rest[0] ?? ""
      const dst = rest[1] ?? ""
      const data = files.get(src)
      if (data === undefined) return { status: 1, stdout: "", stderr: "no such file" }
      files.delete(src)
      files.set(dst, data)
      return { status: 0, stdout: "", stderr: "" }
    }
    if (cmd === "cat") {
      const data = files.get(rest[0] ?? "")
      if (data === undefined) return { status: 1, stdout: "", stderr: "no such file" }
      return { status: 0, stdout: new Uint8Array(data), stderr: "" }
    }
    if (cmd === "stat") {
      const data = files.get(rest[2] ?? "")
      if (data === undefined) return { status: 1, stdout: "", stderr: "no such file" }
      return { status: 0, stdout: `${data.length}\n`, stderr: "" }
    }
    if (cmd === "ls") {
      const dir = rest[1] ?? "."
      const names = new Set<string>()
      for (const key of files.keys()) {
        if (dir === ".") {
          names.add(key.split("/")[0] ?? key)
        } else if (key.startsWith(`${dir}/`)) {
          names.add(key.slice(dir.length + 1).split("/")[0] ?? "")
        }
      }
      const entries = [...names].filter((name) => name !== "").sort()
      return { status: 0, stdout: entries.length > 0 ? `${entries.join("\n")}\n` : "", stderr: "" }
    }
    if (cmd === "dd") {
      const ifArg = rest.find((arg) => arg.startsWith("if=")) ?? ""
      const skipArg = Number.parseInt(rest.find((arg) => arg.startsWith("skip="))?.slice("skip=".length) ?? "0", 10)
      const countArg = Number.parseInt(rest.find((arg) => arg.startsWith("count="))?.slice("count=".length) ?? "0", 10)
      const data = files.get(ifArg.slice("if=".length))
      if (data === undefined) return { status: 1, stdout: "", stderr: "no such file" }
      return { status: 0, stdout: data.slice(skipArg, skipArg + countArg), stderr: "" }
    }
    if (cmd === "failcmd") return { status: 3, stdout: "partial out", stderr: "boom detail" }
    return { status: 0, stdout: "", stderr: "" }
  }
  return { calls, spawn, files }
}

function remoteCmds(calls: SpawnCall[]): string[][] {
  return calls.map((call) => {
    if (call.args[0] === "exec") return call.args.slice(call.args.indexOf("--") + 1)
    if (call.args[0] === "-N" || call.args[0] === "net") return [...call.args]
    return call.args.slice(2)
  })
}

function makeFeatureContext(agentDir: string, config: Record<string, unknown> = {}): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config,
    client: {
      session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null },
    },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function makeToolCtx() {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

async function initTools(
  deps: Parameters<typeof createRemoteExecFeature>[0],
  agentDir: string,
  config: Record<string, unknown> = {},
): Promise<{ tools: Record<string, V1ToolDefinition>; ctx: FeatureContext; feature: ReturnType<typeof createRemoteExecFeature> }> {
  const feature = createRemoteExecFeature(deps)
  const ctx = makeFeatureContext(agentDir, config)
  const registration = await feature.init(ctx)
  return { tools: registration.tools as Record<string, V1ToolDefinition>, ctx, feature }
}

describe("remote-exec feature registration and config", () => {
  test("#given the factory #when inspected #then name, services, ten tool claims and the remotes array parse are correct", () => {
    const feature = createRemoteExecFeature()
    expect(feature.name).toBe("remote-exec")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["remote-exec", "file-refs", "port-forward"])
    expect(feature.claims?.tools).toEqual([...REMOTE_EXEC_TOOLS])
    expect(REMOTE_EXEC_TOOLS).toEqual([
      "remote_exec",
      "remote_file_read",
      "remote_file_write",
      "remote_file_edit",
      "remote_file_list",
      "file_parse_ref",
      "file_fetch",
      "net_forward",
      "net_connect",
      "net_close",
    ])
    expect(REMOTE_EXEC_SERVICES).toEqual(["remote-exec", "file-refs", "port-forward"])
    expect(
      parseRemoteExecConfig({
        remotes: [
          { name: " alpha ", kind: "ssh", host: " user@alpha.internal " },
          { name: "term", kind: "hc", host: "tb1", binary: " /opt/hc " },
          { name: "beta", host: "beta.internal" },
          { name: "alpha", kind: "ssh", host: "dup.internal" },
          { name: "bad/kind", kind: "ssh", host: "x" },
          { name: "weird", kind: "telnet", host: "x" },
          "junk",
          { host: "noname" },
        ],
        timeoutMs: 5000.9,
        sshBinary: " /usr/bin/ssh ",
        hcBinary: 42,
      }),
    ).toEqual({
      remotes: [
        { name: "alpha", kind: "ssh", host: "user@alpha.internal" },
        { name: "term", kind: "hc", host: "tb1", binary: "/opt/hc" },
        { name: "beta", kind: "ssh", host: "beta.internal" },
      ],
      timeoutMs: 5000,
      sshBinary: "/usr/bin/ssh",
    })
    expect(parseRemoteExecConfig("nope")).toEqual({})
    expect(parseRemoteExecConfig({ remotes: { alpha: { host: "h" } } })).toEqual({})
  })

  test("#given ctx config #when init runs #then the remote-exec service is registered and tools serve roster names from config", async () => {
    const agentDir = makeTempDir("omo-rexec-")
    const fake = makeFakeSpawn()
    const { tools, ctx } = await initTools({ spawn: fake.spawn, whichFn: fakeWhich }, agentDir, {
      remotes: REMOTES,
    })
    expect(Object.keys(tools)).toEqual([...REMOTE_EXEC_TOOLS])
    const port = ctx.services.get("remote-exec") as RemoteExecPort
    expect(ctx.services.get("file-refs")).toBe(port)
    expect(ctx.services.get("port-forward")).toBe(port)
    expect(port.configuredRemoteNames()).toEqual(["alpha", "term"])
    expect(port.listRemotes()).toEqual(["alpha", "term"])
  })

  test("#given remote argv shapes #when built #then ssh is host -- argv and hc is exec [host] -- argv", () => {
    expect(buildRemoteArgv({ kind: "ssh", host: "h1" }, ["ls", "-1"])).toEqual(["h1", "--", "ls", "-1"])
    expect(buildRemoteArgv({ kind: "hc", host: "tb1" }, ["ls"])).toEqual(["exec", "tb1", "--", "ls"])
    expect(buildRemoteArgv({ kind: "hc" }, ["ls"])).toEqual(["exec", "--", "ls"])
  })
})

describe("remote-exec roster refusals", () => {
  test("#given an unknown remote #when remote_exec runs #then it refuses listing configured names only and never spawns", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.exec({ remote: "ghost", argv: ["echo", "hi"] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("unknown_remote")
    expect(result.configuredRemotes).toEqual(["alpha", "term"])
    expect(result.error).toContain("ghost")
    expect(JSON.stringify(result)).not.toContain("alpha.internal")
    expect(JSON.stringify(result)).not.toContain("user@")
    expect(JSON.stringify(result)).not.toContain("tb1")
    expect(fake.calls).toEqual([])

    const missing = await port.exec({ argv: ["echo", "hi"] })
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe("missing_remote")
    expect(missing.configuredRemotes).toEqual(["alpha", "term"])
    expect(fake.calls).toEqual([])
  })

  test("#given an ssh remote without a host #when exec runs #then it refuses missing_host before spawning", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: [{ name: "nohost", kind: "ssh" }],
    })
    const result = await port.exec({ remote: "nohost", argv: ["echo", "hi"] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("missing_host")
    expect(fake.calls).toEqual([])
  })
})

describe("remote_exec argv discipline (K5)", () => {
  test("#given a valid ssh argv #when exec runs #then the spawn receives the exact ssh host -- argv with shell false", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.exec({ remote: "alpha", argv: ["echo", "hello world", "a;b"] })
    expect(result.ok).toBe(true)
    expect(result.remote).toBe("alpha")
    expect(result.exitStatus).toBe(0)
    expect(result.provenance).toBe("remote:alpha")
    expect(fake.calls).toEqual([
      {
        binary: "/fake/bin/ssh",
        args: ["user@alpha.internal", "--", "echo", "hello world", "a;b"],
        options: { shell: false, timeoutMs: 30_000 },
      },
    ])
    expect(JSON.stringify(result)).not.toContain("alpha.internal")
  })

  test("#given an hc remote with hc present #when exec runs #then the spawn receives hc exec host -- argv", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.exec({ remote: "term", argv: ["uptime"] })
    expect(result.ok).toBe(true)
    expect(fake.calls).toEqual([
      { binary: "/fake/bin/hc", args: ["exec", "tb1", "--", "uptime"], options: { shell: false, timeoutMs: 30_000 } },
    ])
  })

  test("#given an absent hc binary #when exec runs #then it refuses naming hc and never spawns", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: absentHcWhich, remotes: REMOTES })
    const result = await port.exec({ remote: "term", argv: ["uptime"] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("missing_binary")
    expect(result.missingBinary).toBe("hc")
    expect(result.error).toContain("hc")
    expect(result.hint).toContain("hc")
    expect(fake.calls).toEqual([])
  })

  test("#given shell-string shaped input #when exec runs #then it refuses before spawning", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })

    const asString = await port.exec({ remote: "alpha", argv: "echo hi; rm -rf /" })
    expect(asString.ok).toBe(false)
    expect(asString.code).toBe("shell_string_refused")

    const asCommand = await port.exec({ remote: "alpha", command: "echo hi" })
    expect(asCommand.ok).toBe(false)
    expect(asCommand.code).toBe("shell_string_refused")

    const singleElement = await port.exec({ remote: "alpha", argv: ["echo hi; rm -rf /"] })
    expect(singleElement.ok).toBe(false)
    expect(singleElement.code).toBe("shell_string_refused")

    expect(fake.calls).toEqual([])
  })

  test("#given invalid argv shapes #when exec runs #then each refuses before spawning", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const cases: Array<{ argv: unknown; code: string }> = [
      { argv: [], code: "invalid_argv" },
      { argv: ["echo", 42], code: "invalid_argv" },
      { argv: ["echo", "bad\u0000arg"], code: "invalid_argv" },
      { argv: ["~/bin/tool", "x"], code: "tilde_argv0" },
      { argv: ["../escape", "x"], code: "invalid_argv0" },
      { argv: ["..", "x"], code: "invalid_argv0" },
      { argv: ["-rf", "x"], code: "invalid_argv0" },
      { argv: ["my tool", "x"], code: "invalid_argv0" },
    ]
    for (const item of cases) {
      const result = await port.exec({ remote: "alpha", argv: item.argv })
      expect(result.ok).toBe(false)
      expect(result.code).toBe(item.code)
    }
    expect(fake.calls).toEqual([])
  })

  test("#given a nonzero remote exit #when exec runs #then it refuses with the exit status and captured output", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.exec({ remote: "alpha", argv: ["failcmd"] })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("remote_exit")
    expect(result.exitStatus).toBe(3)
    expect(result.stdout).toBe("partial out")
    expect(result.stderr).toBe("boom detail")
  })

  test("#given the default spawn port #when printf runs with a metachar argument #then no shell expands it", async () => {
    const port = createDefaultRemoteExecSpawnPort()
    const result = await port("printf", ["%s", "a;b $HOME `whoami`"], { shell: false, timeoutMs: 5000 })
    expect(result.status).toBe(0)
    const stdout = typeof result.stdout === "string" ? result.stdout : new TextDecoder().decode(result.stdout ?? new Uint8Array(0))
    expect(stdout).toBe("a;b $HOME `whoami`")
  })
})

describe("remote file write/read/edit/list over the spawn transport", () => {
  test("#given a write #when it runs #then mkdir+tee+mv land the bytes and a read returns utf8 text with the sha256", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const content = "hello remote\nsecond line\n"
    const write = await port.writeFile({ remote: "alpha", path: "dir/note.txt", content })
    expect(write.ok).toBe(true)
    expect(write.sha256).toBe(shaOf(content))
    expect(write.size).toBe(new TextEncoder().encode(content).length)
    expect(write.path).toBe("dir/note.txt")
    const writeCmds = remoteCmds(fake.calls)
    expect(writeCmds[0]).toEqual(["mkdir", "-p", "dir"])
    expect(writeCmds[1]?.[0]).toBe("tee")
    expect(writeCmds[1]?.[1]).toMatch(/^dir\/note\.txt\.part-[0-9a-f]+$/)
    expect(writeCmds[2]?.[0]).toBe("mv")
    expect(writeCmds[2]?.[1]).toBe(writeCmds[1]?.[1])
    expect(writeCmds[2]?.[2]).toBe("dir/note.txt")
    const teeCall = fake.calls.find((call) => remoteCmds([call])[0]?.[0] === "tee")
    expect(teeCall?.options?.input).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(teeCall?.options?.input as Uint8Array)).toBe(content)
    expect(teeCall?.options?.shell).toBe(false)
    const mvCmd = remoteCmds(fake.calls).find((argv) => argv[0] === "mv")
    expect(mvCmd).toBeDefined()
    expect(mvCmd?.[2]).toBe("dir/note.txt")
    expect(mvCmd?.[1]).toContain("dir/note.txt.part-")

    const read = await port.readFile({ remote: "alpha", path: "dir/note.txt" })
    expect(read.ok).toBe(true)
    expect(read.encoding).toBe("utf8")
    expect(read.text).toBe(content)
    expect(read.sha256).toBe(shaOf(content))
  })

  test("#given tilde and traversal paths #when write and edit run #then they refuse before spawning", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "alpha" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const tildeWrite = await port.writeFile({ remote: "alpha", path: "~/evil.txt", content: "x" })
    expect(tildeWrite.ok).toBe(false)
    expect(tildeWrite.code).toBe("tilde_path")
    expect(tildeWrite.hint).toContain("tilde")
    const tildeUser = await port.writeFile({ remote: "alpha", path: "~root/evil.txt", content: "x" })
    expect(tildeUser.code).toBe("tilde_path")
    const tildeEdit = await port.editFile({ remote: "alpha", path: "~/note.txt", expected: "a", replacement: "b" })
    expect(tildeEdit.ok).toBe(false)
    expect(tildeEdit.code).toBe("tilde_path")

    for (const bad of ["../escape.txt", "a/../../escape.txt", "/absolute.txt", "a//b.txt", "a/./b.txt", "a\\b.txt", ""]) {
      const result = await port.writeFile({ remote: "alpha", path: bad, content: "x" })
      expect(result.ok).toBe(false)
      expect(result.error).toBeTruthy()
    }
    expect(fake.calls).toEqual([])
  })

  test("#given non-utf8 remote bytes #when read runs #then it returns base64 plus sha256", async () => {
    const binary = new Uint8Array([0xff, 0x00, 0xfe, 0x41])
    const fake = makeFakeSpawn({ "dir/blob.bin": binary })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.readFile({ remote: "alpha", path: "dir/blob.bin" })
    expect(result.ok).toBe(true)
    expect(result.encoding).toBe("base64")
    expect(result.data).toBe(Buffer.from(binary).toString("base64"))
    expect(result.sha256).toBe(shaOfBytes(binary))
    expect(result.text).toBeUndefined()
  })

  test("#given a missing remote file #when read runs #then it refuses not_found after stat", async () => {
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.readFile({ remote: "alpha", path: "nope.txt" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("not_found")
    expect(result.kind).toBe("not_found")
    expect(remoteCmds(fake.calls)).toEqual([["stat", "-c", "%s", "nope.txt"]])
  })

  test("#given expected occurring exactly once #when edit runs #then the replacement lands atomically and reads back", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "alpha beta gamma\n" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const edit = await port.editFile({
      remote: "alpha",
      path: "dir/note.txt",
      expected: "beta",
      replacement: "BETA",
    })
    expect(edit.ok).toBe(true)
    expect(edit.matchCount).toBe(1)
    expect(edit.sha256).toBe(shaOf("alpha BETA gamma\n"))
    const read = await port.readFile({ remote: "alpha", path: "dir/note.txt" })
    expect(read.text).toBe("alpha BETA gamma\n")
    const cmds = remoteCmds(fake.calls)
    expect(cmds.some((argv) => argv[0] === "tee")).toBe(true)
    expect(cmds.some((argv) => argv[0] === "mv")).toBe(true)
  })

  test("#given stale expected text (0 matches) #when edit runs #then it refuses naming the count and writes nothing", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "alpha beta\n" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const callsBefore = fake.calls.length
    const result = await port.editFile({
      remote: "alpha",
      path: "dir/note.txt",
      expected: "missing",
      replacement: "x",
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("stale_edit")
    expect(result.matchCount).toBe(0)
    expect(result.error).toContain("0 times")
    const newCmds = remoteCmds(fake.calls.slice(callsBefore))
    expect(newCmds.some((argv) => argv[0] === "tee" || argv[0] === "mv")).toBe(false)
    expect(new TextDecoder().decode(fake.files.get("dir/note.txt") ?? new Uint8Array(0))).toBe("alpha beta\n")
  })

  test("#given ambiguous expected text (2 matches) #when edit runs #then it refuses naming the count and writes nothing", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "alpha alpha\n" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.editFile({
      remote: "alpha",
      path: "dir/note.txt",
      expected: "alpha",
      replacement: "x",
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("ambiguous_edit")
    expect(result.matchCount).toBe(2)
    expect(result.error).toContain("2 times")
    expect(remoteCmds(fake.calls).some((argv) => argv[0] === "tee" || argv[0] === "mv")).toBe(false)
  })

  test("#given a seeded directory #when list runs #then ls argv is exact and entry names parse tolerantly", async () => {
    const fake = makeFakeSpawn({
      "dir/b.txt": "b",
      "dir/a.txt": "a",
      "dir/sub/c.txt": "c",
      "other.txt": "o",
    })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const result = await port.listFiles({ remote: "alpha", path: "dir" })
    expect(result.ok).toBe(true)
    expect(result.entries).toEqual(["a.txt", "b.txt", "sub"])
    expect(result.count).toBe(3)
    expect(fake.calls).toEqual([
      {
        binary: "/fake/bin/ssh",
        args: ["user@alpha.internal", "--", "ls", "-1", "dir"],
        options: { shell: false, timeoutMs: 30_000 },
      },
    ])
    const root = await port.listFiles({ remote: "alpha", path: "." })
    expect(root.ok).toBe(true)
    expect(root.entries).toEqual(["dir", "other.txt"])
  })
})

describe("atomic write rename-on-match discipline (K5)", () => {
  function makeRecordingTransport() {
    const files = new Map<string, Uint8Array>()
    const events: string[] = []
    const transport: RemoteFileTransport = {
      async stat(_remote, path) {
        const data = files.get(path)
        return data === undefined ? { exists: false } : { exists: true, size: data.length }
      },
      async putPart(_remote, _path, tmpPath, bytes) {
        events.push(`putPart:${tmpPath}`)
        files.set(tmpPath, new Uint8Array(bytes))
      },
      async rename(_remote, tmpPath, path) {
        events.push(`rename:${tmpPath}->${path}`)
        const data = files.get(tmpPath)
        if (data !== undefined) {
          files.delete(tmpPath)
          files.set(path, data)
        }
      },
      async read(_remote, path) {
        return files.get(path) ?? new Uint8Array(0)
      },
    }
    return { files, events, transport }
  }

  test("#given a ref sha that does not match the bytes #when atomicWriteRemoteFile runs #then rename is never called", async () => {
    const { files, events, transport } = makeRecordingTransport()
    const bytes = new TextEncoder().encode("real content")
    const result = await atomicWriteRemoteFile(
      transport,
      { remote: "alpha", path: "dir/x.txt", sha256: ZERO_SHA_FOR_TEST },
      bytes,
    )
    expect(result.ok).toBe(false)
    expect(result.sha256).toBe(sha256Hex(bytes))
    expect(result.expectedSha256).toBe(ZERO_SHA_FOR_TEST)
    expect(result.partPath).toContain("dir/x.txt.part-")
    expect(events).toEqual([`putPart:${result.partPath}`])
    expect(files.has("dir/x.txt")).toBe(false)
  })

  test("#given a ref sha that matches the bytes #when atomicWriteRemoteFile runs #then putPart precedes exactly one rename", async () => {
    const { files, events, transport } = makeRecordingTransport()
    const bytes = new TextEncoder().encode("matching content")
    const result = await atomicWriteRemoteFile(
      transport,
      { remote: "alpha", path: "dir/x.txt", sha256: shaOfBytes(bytes) },
      bytes,
      { partSuffix: "deadbeef" },
    )
    expect(result.ok).toBe(true)
    expect(events).toEqual(["putPart:dir/x.txt.part-deadbeef", "rename:dir/x.txt.part-deadbeef->dir/x.txt"])
    expect(new TextDecoder().decode(files.get("dir/x.txt") ?? new Uint8Array(0))).toBe("matching content")
  })

  test("#given an injected recording transport #when remote_file_write runs through the feature #then spawn is unused and putPart precedes rename", async () => {
    const agentDir = makeTempDir("omo-rexec-transport-")
    const { files, events, transport } = makeRecordingTransport()
    const fake = makeFakeSpawn()
    const { tools } = await initTools(
      { spawn: fake.spawn, whichFn: fakeWhich, transport, remotes: REMOTES },
      agentDir,
    )
    const result = (await tools["remote_file_write"]!.execute(
      { remote: "alpha", path: "dir/via-transport.txt", content: "through transport" },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(result.ok).toBe(true)
    expect(result.sha256).toBe(shaOf("through transport"))
    expect(fake.calls).toEqual([])
    expect(events).toHaveLength(2)
    expect(events[0]).toContain("putPart:dir/via-transport.txt.part-")
    expect(events[1]).toContain("rename:")
    expect(events[1]).toContain("->dir/via-transport.txt")
    expect(new TextDecoder().decode(files.get("dir/via-transport.txt") ?? new Uint8Array(0))).toBe("through transport")
  })
})

const ZERO_SHA_FOR_TEST = "0".repeat(64)

describe("file_parse_ref and file_fetch (K5)", () => {
  test("#given a valid ref #when file_parse_ref runs #then parsed fields return", async () => {
    const port = createRemoteExecPort({ remotes: REMOTES })
    const sha = shaOf("payload")
    const ref = `doriterm://file/alpha/dir/hello%20world.txt?sha256=${sha}`
    const result = port.parseRef({ ref })
    expect(result.ok).toBe(true)
    expect(result.ref).toEqual({ remote: "alpha", path: "dir/hello world.txt", sha256: sha })
    expect(result.remote).toBe("alpha")
    expect(result.path).toBe("dir/hello world.txt")
    expect(result.sha256).toBe(sha)
  })

  test("#given invalid refs #when file_parse_ref runs #then the refusal shape carries error, hint, code and kind without throwing", async () => {
    const port = createRemoteExecPort({ remotes: REMOTES })
    const sha = shaOf("payload")
    const cases: Array<{ ref: unknown; code: string }> = [
      { ref: `https://example.com/file?sha256=${sha}`, code: "invalid_scheme" },
      { ref: "doriterm://file/alpha/dir/x.txt", code: "missing_sha256" },
      { ref: `doriterm://file/alpha/%7Eevil.txt?sha256=${sha}`, code: "tilde_path" },
      { ref: `doriterm://file/alpha/../evil.txt?sha256=${sha}`, code: "path_traversal" },
      { ref: 42, code: "invalid_ref" },
      { ref: undefined, code: "invalid_ref" },
    ]
    for (const item of cases) {
      const result = port.parseRef({ ref: item.ref })
      expect(result.ok).toBe(false)
      expect(result.code).toBe(item.code)
      expect(result.kind).toBe("usage")
      expect(typeof result.error).toBe("string")
      expect(result.error!.length).toBeGreaterThan(0)
      expect(typeof result.hint).toBe("string")
      expect(result.hint!.length).toBeGreaterThan(0)
    }
  })

  test("#given a verified ref without localPath #when file_fetch runs #then base64 plus sha256 returns", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "fetch me" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const ref = `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("fetch me")}`
    const result = await port.fetchFile({ ref })
    expect(result.ok).toBe(true)
    expect(result.encoding).toBe("base64")
    expect(result.data).toBe(Buffer.from("fetch me", "utf8").toString("base64"))
    expect(result.sha256).toBe(shaOf("fetch me"))
    expect(result.size).toBe(8)
  })

  test("#given a verified ref with localPath #when file_fetch runs #then the local file lands atomically with its content", async () => {
    const dir = makeTempDir("omo-rexec-fetch-")
    const fake = makeFakeSpawn({ "dir/note.txt": "fetch me locally" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const localPath = join(dir, "nested", "out.txt")
    const ref = `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("fetch me locally")}`
    const result = await port.fetchFile({ ref, localPath })
    expect(result.ok).toBe(true)
    expect(result.localPath).toBe(localPath)
    expect(readFileSync(localPath, "utf8")).toBe("fetch me locally")
    expect(readdirSync(join(dir, "nested"))).toEqual(["out.txt"])
  })

  test("#given a sha mismatch #when file_fetch runs with localPath #then it refuses and the pre-existing local file is untouched", async () => {
    const dir = makeTempDir("omo-rexec-mismatch-")
    const localPath = join(dir, "out.txt")
    writeFileSync(localPath, "sentinel-original", "utf8")
    const fake = makeFakeSpawn({ "dir/note.txt": "tampered bytes" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const ref = `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("honest bytes")}`
    const result = await port.fetchFile({ ref, localPath })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("sha256_mismatch")
    expect(result.kind).toBe("wrong_state")
    expect(result.hint).toContain("Do not trust")
    expect(readFileSync(localPath, "utf8")).toBe("sentinel-original")
    expect(readdirSync(dir)).toEqual(["out.txt"])
  })

  test("#given a sha mismatch ref #when file_fetch runs without localPath #then no unverified bytes return", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "tampered bytes" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const ref = `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("honest bytes")}`
    const result = await port.fetchFile({ ref })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("sha256_mismatch")
    expect(result.data).toBeUndefined()
    expect(result.text).toBeUndefined()
  })

  test("#given a ref naming an unconfigured remote #when file_fetch runs #then it refuses listing names and never spawns", async () => {
    const fake = makeFakeSpawn({ "dir/note.txt": "fetch me" })
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES })
    const ref = `doriterm://file/ghost/dir/note.txt?sha256=${shaOf("fetch me")}`
    const result = await port.fetchFile({ ref })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("unknown_remote")
    expect(result.configuredRemotes).toEqual(["alpha", "term"])
    expect(fake.calls).toEqual([])
  })
})

describe("net forwards ledger", () => {
  test("#given ledger helpers #when recording, finding and removing #then entries round-trip at dori/net/forwards.json", () => {
    const dataDir = makeTempDir("omo-rexec-ledger-")
    const ledgerPath = netForwardsPath(dataDir)
    expect(ledgerPath).toBe(join(dataDir, "dori", "net", "forwards.json"))
    expect(readNetForwards(ledgerPath)).toEqual({ version: 1, forwards: [] })
    const record = recordNetForward(ledgerPath, {
      remote: "alpha",
      localPort: 18080,
      remotePort: 9090,
      pid: 4242,
      startedAt: "2026-12-13T00:00:00.000Z",
    })
    expect(record).toEqual({
      id: record.id,
      remote: "alpha",
      localPort: 18080,
      remotePort: 9090,
      pid: 4242,
      startedAt: "2026-12-13T00:00:00.000Z",
    })
    expect(record.id.length).toBeGreaterThan(0)
    expect(findNetForward(ledgerPath, record.id)).toEqual(record)
    expect(readNetForwards(ledgerPath).forwards).toEqual([record])
    const onDisk = JSON.parse(readFileSync(ledgerPath, "utf8")) as unknown
    expect(onDisk).toEqual({ version: 1, forwards: [record] })
    const removed = removeNetForward(ledgerPath, record.id)
    expect(removed).toEqual(record)
    expect(readNetForwards(ledgerPath)).toEqual({ version: 1, forwards: [] })
    expect(removeNetForward(ledgerPath, record.id)).toBeUndefined()
  })

  test("#given an ssh forward #when net_forward runs #then ssh -N -L spawns detached and the ledger round-trips", async () => {
    const dataDir = makeTempDir("omo-rexec-forward-")
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: REMOTES,
      dataDir,
      now: () => "2026-12-13T01:00:00.000Z",
    })
    const result = await port.forward({ remote: "alpha", localPort: 18080, remotePort: 9090 })
    expect(result.ok).toBe(true)
    expect(result.forwardId).toBeTruthy()
    expect(result.pid).toBe(7777)
    const forward = result.forward!
    expect(forward).toEqual({
      id: result.forwardId!,
      remote: "alpha",
      localPort: 18080,
      remotePort: 9090,
      pid: 7777,
      startedAt: "2026-12-13T01:00:00.000Z",
    })
    expect(fake.calls).toEqual([
      {
        binary: "/fake/bin/ssh",
        args: ["-N", "-L", "18080:127.0.0.1:9090", "user@alpha.internal"],
        options: { shell: false, detached: true, timeoutMs: 30_000 },
      },
    ])
    expect(readNetForwards(netForwardsPath(dataDir)).forwards).toEqual([forward])
    expect(JSON.stringify(result)).not.toContain("alpha.internal")
  })

  test("#given an hc forward #when net_forward runs #then hc net forward spawns detached and records its pid", async () => {
    const dataDir = makeTempDir("omo-rexec-hcforward-")
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: REMOTES,
      dataDir,
      now: () => "2026-12-13T01:00:00.000Z",
    })
    const result = await port.forward({ remote: "term", localPort: 18081, remotePort: 22 })
    expect(result.ok).toBe(true)
    expect(result.pid).toBe(8888)
    expect(fake.calls).toEqual([
      {
        binary: "/fake/bin/hc",
        args: ["net", "forward", "--local-port", "18081", "--remote-port", "22", "tb1"],
        options: { shell: false, detached: true, timeoutMs: 30_000 },
      },
    ])
    expect(readNetForwards(netForwardsPath(dataDir)).forwards).toEqual([result.forward!])
  })

  test("#given invalid ports #when net_forward runs #then it refuses before spawning and records nothing", async () => {
    const dataDir = makeTempDir("omo-rexec-badport-")
    const fake = makeFakeSpawn()
    const port = createRemoteExecPort({ spawn: fake.spawn, whichFn: fakeWhich, remotes: REMOTES, dataDir })
    for (const input of [
      { remote: "alpha", localPort: 0, remotePort: 9090 },
      { remote: "alpha", localPort: 18080, remotePort: 70000 },
      { remote: "alpha", localPort: 1.5, remotePort: 9090 },
      { remote: "alpha", localPort: "18080", remotePort: 9090 },
    ]) {
      const result = await port.forward(input)
      expect(result.ok).toBe(false)
      expect(result.code).toBe("invalid_port")
    }
    const unknown = await port.forward({ remote: "ghost", localPort: 18080, remotePort: 9090 })
    expect(unknown.ok).toBe(false)
    expect(unknown.code).toBe("unknown_remote")
    expect(unknown.configuredRemotes).toEqual(["alpha", "term"])
    expect(fake.calls).toEqual([])
    expect(existsSync(netForwardsPath(dataDir))).toBe(false)
  })

  test("#given a recorded forward #when net_connect runs #then probe truth maps to running and falsity to not_running", async () => {
    const dataDir = makeTempDir("omo-rexec-connect-")
    const fake = makeFakeSpawn()
    let alive = true
    const probed: number[] = []
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: REMOTES,
      dataDir,
      probe: (pid) => {
        probed.push(pid)
        return alive
      },
    })
    const forwarded = await port.forward({ remote: "alpha", localPort: 18080, remotePort: 9090 })
    const forwardId = forwarded.forwardId!
    const running = await port.connect({ forwardId })
    expect(running.ok).toBe(true)
    expect(running.status).toBe("running")
    expect(running.running).toBe(true)
    expect(running.pid).toBe(7777)
    alive = false
    const dead = await port.connect({ forwardId })
    expect(dead.ok).toBe(true)
    expect(dead.status).toBe("not_running")
    expect(dead.running).toBe(false)
    expect(probed).toEqual([7777, 7777])

    const unknown = await port.connect({ forwardId: "no-such-id" })
    expect(unknown.ok).toBe(false)
    expect(unknown.code).toBe("unknown_forward")
  })

  test("#given a recorded forward #when net_close runs #then only the ledger pid is killed and the entry is removed", async () => {
    const dataDir = makeTempDir("omo-rexec-close-")
    const fake = makeFakeSpawn()
    const killed: Array<{ pid: number; signal?: string }> = []
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: REMOTES,
      dataDir,
      kill: (pid, signal) => {
        killed.push({ pid, signal })
        return true
      },
    })
    const forwarded = await port.forward({ remote: "alpha", localPort: 18080, remotePort: 9090 })
    const forwardId = forwarded.forwardId!
    const closed = await port.close({ forwardId })
    expect(closed.ok).toBe(true)
    expect(closed.status).toBe("closed")
    expect(closed.killed).toBe(true)
    expect(closed.pid).toBe(7777)
    expect(killed).toEqual([{ pid: 7777, signal: "SIGTERM" }])
    expect(readNetForwards(netForwardsPath(dataDir)).forwards).toEqual([])

    const again = await port.close({ forwardId })
    expect(again.ok).toBe(false)
    expect(again.code).toBe("unknown_forward")
    expect(killed).toEqual([{ pid: 7777, signal: "SIGTERM" }])
  })

  test("#given an unknown forward id #when net_close runs #then it refuses and the kill port is never called", async () => {
    const dataDir = makeTempDir("omo-rexec-close-unknown-")
    const fake = makeFakeSpawn()
    const killed: number[] = []
    const port = createRemoteExecPort({
      spawn: fake.spawn,
      whichFn: fakeWhich,
      remotes: REMOTES,
      dataDir,
      kill: (pid) => {
        killed.push(pid)
        return true
      },
    })
    const forwarded = await port.forward({ remote: "alpha", localPort: 18080, remotePort: 9090 })
    expect(forwarded.ok).toBe(true)
    const result = await port.close({ forwardId: "attacker-chosen-9999" })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("unknown_forward")
    expect(killed).toEqual([])
    expect(readNetForwards(netForwardsPath(dataDir)).forwards).toHaveLength(1)
  })
})

describe("remote-exec tools end to end", () => {
  test("#given feature tools #when exec, write, edit, fetch and forward run #then argv, ledger and results are correct", async () => {
    const agentDir = makeTempDir("omo-rexec-tools-")
    const fake = makeFakeSpawn({ "dir/note.txt": "one two\n" })
    const killed: number[] = []
    let alive = true
    const { tools } = await initTools(
      {
        spawn: fake.spawn,
        whichFn: fakeWhich,
        now: () => "2026-12-13T02:00:00.000Z",
        kill: (pid) => {
          killed.push(pid)
          return true
        },
        probe: () => alive,
      },
      agentDir,
      { remotes: REMOTES },
    )
    const dataDir = join(agentDir, "data")

    const execResult = (await tools["remote_exec"]!.execute(
      { remote: "alpha", argv: ["echo", "tool hi"] },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(execResult.ok).toBe(true)
    expect(fake.calls[0]).toEqual({
      binary: "/fake/bin/ssh",
      args: ["user@alpha.internal", "--", "echo", "tool hi"],
      options: { shell: false, timeoutMs: 30_000 },
    })

    const writeResult = (await tools["remote_file_write"]!.execute(
      { remote: "alpha", path: "dir/new.txt", content: "fresh" },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(writeResult.ok).toBe(true)
    expect(writeResult.sha256).toBe(shaOf("fresh"))

    const editResult = (await tools["remote_file_edit"]!.execute(
      { remote: "alpha", path: "dir/note.txt", expected: "two", replacement: "2" },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(editResult.ok).toBe(true)

    const listResult = (await tools["remote_file_list"]!.execute(
      { remote: "alpha", path: "dir" },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(listResult.ok).toBe(true)
    expect(listResult.entries).toEqual(["new.txt", "note.txt"])

    const parseResult = (await tools["file_parse_ref"]!.execute(
      { ref: `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("one 2\n")}` },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(parseResult.ok).toBe(true)
    expect(parseResult.ref?.path).toBe("dir/note.txt")

    const localPath = join(agentDir, "fetched.txt")
    const fetchResult = (await tools["file_fetch"]!.execute(
      { ref: `doriterm://file/alpha/dir/note.txt?sha256=${shaOf("one 2\n")}`, localPath },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(fetchResult.ok).toBe(true)
    expect(readFileSync(localPath, "utf8")).toBe("one 2\n")

    const forwardResult = (await tools["net_forward"]!.execute(
      { remote: "alpha", localPort: 18080, remotePort: 9090 },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(forwardResult.ok).toBe(true)
    const forwardId = forwardResult.forwardId!
    expect(readNetForwards(netForwardsPath(dataDir)).forwards.map((entry) => entry.id)).toEqual([forwardId])

    const connectResult = (await tools["net_connect"]!.execute({ forwardId }, makeToolCtx())) as RemoteExecResult
    expect(connectResult.status).toBe("running")
    alive = false
    const deadResult = (await tools["net_connect"]!.execute({ forwardId }, makeToolCtx())) as RemoteExecResult
    expect(deadResult.status).toBe("not_running")

    const closeResult = (await tools["net_close"]!.execute({ forwardId }, makeToolCtx())) as RemoteExecResult
    expect(closeResult.ok).toBe(true)
    expect(killed).toEqual([7777])
    expect(readNetForwards(netForwardsPath(dataDir)).forwards).toEqual([])
    expect(existsSync(localPath)).toBe(true)
  })

  test("#given a shell-string tool call #when remote_exec runs #then it refuses through the tool surface without spawning", async () => {
    const agentDir = makeTempDir("omo-rexec-tools-shell-")
    const fake = makeFakeSpawn()
    const { tools } = await initTools({ spawn: fake.spawn, whichFn: fakeWhich }, agentDir, { remotes: REMOTES })
    const result = (await tools["remote_exec"]!.execute(
      { remote: "alpha", argv: "ls; rm -rf /" },
      makeToolCtx(),
    )) as RemoteExecResult
    expect(result.ok).toBe(false)
    expect(result.code).toBe("shell_string_refused")
    expect(fake.calls).toEqual([])
  })
})
