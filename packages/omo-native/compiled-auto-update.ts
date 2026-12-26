import { spawn } from "node:child_process"
import { appendFile, mkdir, open, readdir, realpath, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { systemPlatformFacts, userRecordHome } from "../account-core/src/account-home"
import { userHomeDir } from "../utils/src/home-directory"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import type { CompiledUpdateResult } from "./compiled-update"

const LAUNCHER_CHECK_PREFIX = ".omo-auto-update-"

/**
 * Whether a start from `home` may replace `launcher`: the launcher is inside it, or it is the home the OS records for
 * this user. A scratch HOME, as QA scripts set, owns only what was installed into it (#17679). The record is read
 * last, because on macOS and Windows that starts a system tool.
 */
async function homeOwnsLauncher(
  home: string,
  launcher: string,
  recordHome: () => string | undefined,
): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => path)
  const [from, installed] = await Promise.all([real(home), real(dirname(launcher))])
  const inside = relative(from, installed)
  if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) return true
  const record = recordHome()
  return record !== undefined && relative(from, await real(record)) === ""
}

/** Publishes today's check in `directory` and drops older ones; throws EEXIST when today's is there. */
async function claimDay(directory: string, prefix: string, day: number): Promise<void> {
  // Exclusive daily publication arbitrates concurrent launches without an expiring mutex.
  const marker = await open(join(directory, `${prefix}${day}.check`), "wx", 0o600)
  await marker.close()
  for (const entry of await readdir(directory)) {
    if (!entry.startsWith(prefix)) continue
    const match = /^(\d+)\.check$/.exec(entry.slice(prefix.length))
    if (match !== null && Number(match[1]) < day) await rm(join(directory, entry), { force: true })
  }
}

/** Startup uses the same verified installer as `omo update`, without delaying the interactive engine. */
export function startCompiledAutoUpdate(options: {
  readonly args: readonly string[]
  readonly interactive: boolean
  readonly release: boolean
  readonly launcher: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly recordHome?: () => string | undefined
  readonly update?: (launcher: string) => Promise<CompiledUpdateResult>
  readonly report?: (line: string) => void
}): Promise<void> | undefined {
  if (!options.interactive || !options.release || options.launcher === undefined) return
  if (["host", "daemon", "update", "doctor", "setup", "thread", "remote"].includes(options.args[0] ?? "")) return
  if (options.args.some((arg) => ["-p", "--print", "--mode", "--version", "-v", "--help", "-h"].includes(arg))) return
  for (const prefix of ["OMO", "SENPI", "PI"]) {
    if (options.env[`${prefix}_OFFLINE`] || options.env[`${prefix}_SKIP_VERSION_CHECK`]) return
  }
  const launcher = options.launcher
  const recordHome = options.recordHome ?? (() => userRecordHome(systemPlatformFacts))
  return (async () => {
    if (!(await homeOwnsLauncher(userHomeDir(options.env), launcher, recordHome))) return
    const agentDir = canonicalAgentDir(options.env)
    const report = async (line: string) => {
      const safe = line.replace(/[\r\n\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 500)
      if (options.report !== undefined) options.report(safe)
      else
        await appendFile(join(agentDir, "auto-update.log"), `${new Date().toISOString()} ${safe}\n`, {
          mode: 0o600,
        }).catch(() => {})
    }
    const checksDir = join(agentDir, "auto-update-checks")
    const day = Math.floor(Date.now() / (24 * 60 * 60_000))
    try {
      await mkdir(checksDir, { recursive: true, mode: 0o700 })
      await claimDay(checksDir, "", day)
      // Beside the launcher too: another agent directory starts the same binary and must not update it again. The
      // agent directory comes first, so a launcher directory that cannot be written is reported once a day.
      await claimDay(dirname(launcher), LAUNCHER_CHECK_PREFIX, day)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await report(`omo auto-update: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    try {
      if (options.update === undefined) {
        // The TUI may exit during a download. Keep the updater independent, and its diagnostics
        // off the terminal; a later launch recovers its lease if it is killed instead.
        const env = { ...options.env }
        for (const key of ["BUN_BE_BUN", "OMO_PROVISIONED_HANDOFF", "OMO_PROVISIONED_LAUNCHER"]) delete env[key]
        const failure = await new Promise<string | undefined>((resolve) => {
          const child = spawn(launcher, ["update"], { env, detached: true, stdio: "ignore", windowsHide: true })
          child.once("error", (error) => resolve(error.message))
          child.once("exit", (code) => resolve(code === 0 ? undefined : `updater exited ${code ?? "without a status"}`))
          child.unref()
        })
        if (failure !== undefined) await report(`omo auto-update: ${failure}`)
      } else {
        const result = await options.update(launcher)
        if (result.exitCode !== 0 || result.output.startsWith("omo updated ")) await report(result.output)
      }
    } catch (error) {
      await report(`omo auto-update: ${error instanceof Error ? error.message : String(error)}`)
    }
  })()
}
