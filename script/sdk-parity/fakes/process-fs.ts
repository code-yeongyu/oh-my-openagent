import type { ConfigFiles } from "../../../packages/omo-senpi/src/components/omo-sdk/config/types"
import type { Recorder } from "./recorder"

// The process and file-system ports of a launcher-side core (slice C1b's diagnostics), over one recorder: process.spawn
// {command, argv}, process.signal {pid, signal}, fs.read / fs.list / fs.remove {path}. A recorded path names the
// scenario's home as "~" and its agent dir as "/agent", so a trace does not depend on the temp dirs a run made.

export type FakeProcessPort = {
  readonly spawn: (
    command: string,
    argv: readonly string[],
  ) => Promise<{ readonly exitCode: number; readonly stdout: string }>
  readonly signal: (pid: number, signal: string) => Promise<void>
}

export type FakeFsPort = {
  readonly read: (path: string) => Promise<string | undefined>
  readonly list: (path: string) => Promise<readonly string[]>
  readonly remove: (path: string) => Promise<void>
}

export function processPort(recorder: Recorder): FakeProcessPort {
  return {
    spawn: async (command, argv) => {
      const { result } = recorder.record("process", "spawn", { command, argv: [...argv] })
      return { exitCode: 0, stdout: "", ...(result as object | undefined) }
    },
    signal: async (pid, signal) => {
      recorder.record("process", "signal", { pid, signal })
    },
  }
}

type Roots = { readonly home: string; readonly agentDir: string }

const namedIn =
  (roots: Roots) =>
  (path: string): string =>
    path.startsWith(roots.agentDir)
      ? `/agent${path.slice(roots.agentDir.length)}`
      : path.startsWith(roots.home)
        ? `~${path.slice(roots.home.length)}`
        : path

export function fsPort(recorder: Recorder, roots: Roots): FakeFsPort {
  const named = namedIn(roots)
  return {
    read: async (path) => {
      const { result } = recorder.record("fs", "read", { path: named(path) })
      return typeof result === "string" ? result : undefined
    },
    list: async (path) => {
      const { result } = recorder.record("fs", "list", { path: named(path) })
      return Array.isArray(result) ? result : []
    },
    remove: async (path) => {
      recorder.record("fs", "remove", { path: named(path) })
    },
  }
}

// The config core's synchronous file reads (its ConfigFiles port) over the same recorder: each path is one fs.read, made
// the first time the call probes it; the read's result is the file's text, and no result means the file is absent.
// Every existing path is a plain file, and a path resolves to itself.
export function configFilesPort(recorder: Recorder, roots: Roots): ConfigFiles {
  const named = namedIn(roots)
  const seen = new Map<string, string | undefined>()
  const read = (path: string): string | undefined => {
    if (!seen.has(path)) {
      const { result } = recorder.record("fs", "read", { path: named(path) })
      seen.set(path, typeof result === "string" ? result : undefined)
    }
    return seen.get(path)
  }
  const present = (path: string): string => {
    const text = read(path)
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${named(path)}`), { code: "ENOENT" })
    return text
  }
  return {
    existsSync: (path) => read(path) !== undefined,
    readFileSync: (path) => present(path),
    lstatSync: (path) => {
      present(path)
      return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }
    },
    realpathSync: (path) => path,
  }
}
