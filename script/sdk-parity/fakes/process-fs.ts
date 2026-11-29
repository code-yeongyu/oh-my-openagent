import { dirname } from "node:path"

import type { ConfigFiles } from "../../../packages/omo-senpi/src/components/omo-sdk/config/files"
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

// The config file-system port (ConfigFiles) over the same recorder, as one in-memory tree per scenario. A path the tree
// does not hold yet is one fs.read, made the first time the call probes it: the read's result is the file's text, a
// `{ "symlink": true }` result makes the path a symlink, and no result means nothing is there. What the core writes stays
// in the tree for the later steps of the scenario: each file created and each rename's destination is one fs.write, each
// removal one fs.remove. A directory is one the core made or one that holds a file; a path resolves to itself, record ids
// count up from 1, and the engine lock is always free.
type Entry =
  | { readonly kind: "file"; readonly bytes: Uint8Array; mode: number; readonly ino: number }
  | { readonly kind: "symlink" }

export function configFilesPort(recorder: Recorder, roots: Roots): ConfigFiles {
  const named = namedIn(roots)
  const entries = new Map<string, Entry | undefined>()
  const directories = new Set<string>()
  let inodes = 0
  let records = 0
  const file = (bytes: Uint8Array, mode: number): Entry => ({ kind: "file", bytes, mode, ino: (inodes += 1) })
  const isDirectory = (path: string): boolean =>
    directories.has(path) ||
    [...entries].some(([held, entry]) => entry !== undefined && held.startsWith(`${path}/`))
  const probe = (path: string): Entry | undefined => {
    if (!entries.has(path)) {
      const { result } = recorder.record("fs", "read", { path: named(path) })
      entries.set(
        path,
        typeof result === "string"
          ? file(new TextEncoder().encode(result), 0o644)
          : Reflect.get(Object(result), "symlink") === true
            ? { kind: "symlink" }
            : undefined,
      )
    }
    return entries.get(path)
  }
  const missing = (path: string): Error => Object.assign(new Error(`ENOENT: ${named(path)}`), { code: "ENOENT" })
  const bytesOf = (path: string): Uint8Array => {
    const entry = isDirectory(path) ? undefined : probe(path)
    if (entry?.kind !== "file") throw missing(path)
    return entry.bytes
  }
  const identity = (path: string) => {
    if (isDirectory(path))
      return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o755, dev: "1", ino: "0" }
    const entry = probe(path)
    if (entry === undefined) return undefined
    return entry.kind === "symlink"
      ? { isFile: false, isDirectory: false, isSymbolicLink: true, mode: 0o777, dev: "1", ino: "0" }
      : { isFile: true, isDirectory: false, isSymbolicLink: false, mode: entry.mode, dev: "1", ino: String(entry.ino) }
  }
  const makeDirectory = (path: string): void => {
    for (let at = path; at !== dirname(at); at = dirname(at)) directories.add(at)
  }
  return {
    existsSync: (path) => identity(path) !== undefined,
    readFileSync: (path) => new TextDecoder().decode(bytesOf(path)),
    lstatSync: (path) => {
      const found = identity(path)
      if (found === undefined) throw missing(path)
      return {
        isSymbolicLink: () => found.isSymbolicLink,
        isDirectory: () => found.isDirectory,
        isFile: () => found.isFile,
      }
    },
    realpathSync: (path) => path,
    readBytes: bytesOf,
    identity,
    makeDirectory,
    setMode: (path, mode) => {
      const entry = entries.get(path)
      if (entry?.kind === "file") entry.mode = mode
    },
    createFile: (path, content, mode) => {
      if (identity(path) !== undefined) throw Object.assign(new Error(`EEXIST: ${named(path)}`), { code: "EEXIST" })
      makeDirectory(dirname(path))
      entries.set(path, file(typeof content === "string" ? new TextEncoder().encode(content) : content, mode ?? 0o644))
      recorder.record("fs", "write", { path: named(path) })
    },
    rename: (from, to) => {
      const entry = entries.get(from)
      if (entry === undefined) throw missing(from)
      entries.set(to, entry)
      entries.set(from, undefined)
      recorder.record("fs", "write", { path: named(to) })
    },
    remove: (path) => {
      if (probe(path) === undefined) throw missing(path)
      entries.set(path, undefined)
      recorder.record("fs", "remove", { path: named(path) })
    },
    syncDirectory: () => undefined,
    lock: async () => async () => undefined,
    recordId: () => String((records += 1)).padStart(32, "0"),
  }
}
