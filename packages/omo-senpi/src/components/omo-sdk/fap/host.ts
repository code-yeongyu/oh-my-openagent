import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { open, realpath, stat } from "node:fs/promises"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import type { ForeignPreset } from "./types"

export const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const absolute = (value: unknown): string => {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("invalid host path")
  return value
}
export const foreignPreset = (value: unknown): value is ForeignPreset =>
  value === "full-access" || value === "auto" || value === "accept-edits" || value === "read-only"

async function storeId(path: string) {
  const info = await stat(path, { bigint: true })
  if (!info.isDirectory()) throw new Error("invalid store")
  return JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)])
}

/** Only the shipping entry's process selects this file. SDK options (including env, uid and home) never do. */
export async function installedHost(path: string, workspace: string) {
  const dir = await stat(dirname(absolute(path)))
  if (!process.geteuid || dir.uid !== process.geteuid() || (dir.mode & 0o077) !== 0)
    throw new Error("untrusted host directory")
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let data: unknown
  try {
    const info = await file.stat()
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      info.uid !== process.geteuid() ||
      (info.mode & 0o077) !== 0
    )
      throw new Error("untrusted host configuration")
    data = JSON.parse(await file.readFile("utf8"))
  } finally {
    await file.close()
  }
  if (
    !record(data) ||
    Object.keys(data).some(
      (k) =>
        ![
          "bun",
          "cli",
          "home",
          "state_dir",
          "harnesses",
          "status_key",
          "access_config",
          "default_harness",
          "preset_ceiling",
        ].includes(k),
    ) ||
    !Array.isArray(data.harnesses) ||
    !data.harnesses.every((id) => typeof id === "string" && /^[a-z][a-z0-9-]{1,31}$/.test(id) && id !== "omo") ||
    typeof data.status_key !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.status_key)
  )
    throw new Error("invalid host configuration")
  const ceiling = data.preset_ceiling === undefined ? "read-only" : data.preset_ceiling
  const fallback = data.default_harness
  if (
    !foreignPreset(ceiling) ||
    (fallback !== undefined && (typeof fallback !== "string" || !data.harnesses.includes(fallback)))
  )
    throw new Error("invalid policy")
  const [bun, cli, home, state, cwd] = await Promise.all([
    realpath(absolute(data.bun)),
    realpath(absolute(data.cli)),
    realpath(absolute(data.home)),
    realpath(absolute(data.state_dir)),
    realpath(absolute(workspace)),
  ])
  const store = await storeId(state)
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: [dirname(bun), join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
    OMO_HARNESS_STATE: state,
    OMO_HARNESS_WORKSPACE: cwd,
  }
  // Never silently replace a host owner's explicit access file with the default open policy.
  const access = data.access_config ?? process.env.OMO_HARNESS_ACCESS_CONFIG
  if (access !== undefined) env.OMO_HARNESS_ACCESS_CONFIG = absolute(access)
  for (const key of ["TMPDIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "NODE_COMPILE_CACHE"]) {
    const value = process.env[key]
    if (value && isAbsolute(value)) env[key] = value
  }
  return {
    store,
    key: Buffer.from(data.status_key, "hex"),
    harnesses: new Set<string>(data.harnesses),
    ceiling,
    fallback,
    resultPath: (id: string, turn: string) => join(state, "threads", id, "turns", turn, "result.json"),
    recordPath: (id: string) => join(state, "threads", id, "thread.json"),
    async read(path: string): Promise<unknown> {
      if (store !== (await storeId(state))) throw new Error("store replaced")
      try {
        if ((await realpath(path)) !== path) throw new Error("redirected result")
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("invalid result")
          const value: unknown = JSON.parse(await file.readFile("utf8"))
          if (store !== (await storeId(state))) throw new Error("store replaced")
          return value
        } finally {
          await file.close()
        }
      } catch (error) {
        if (record(error) && error.code === "ENOENT") return undefined
        throw error
      }
    },
    async run(args: readonly string[], input: object) {
      if (store !== (await storeId(state))) throw new Error("store replaced")
      const output = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          bun,
          ["--no-env-file", "--no-install", cli, ...args],
          {
            env,
            cwd: dirname(cli),
            windowsHide: true,
            timeout: 150000,
            maxBuffer: 8 * 1024 * 1024,
            encoding: "utf8",
          },
          (error, stdout) => (error ? reject(new Error("host unavailable")) : resolve(stdout)),
        )
        child.stdin?.on("error", reject)
        child.stdin?.end(JSON.stringify(input))
      })
      if (store !== (await storeId(state))) throw new Error("store replaced")
      return output
    },
  }
}

export type InstalledHost = Awaited<ReturnType<typeof installedHost>>
