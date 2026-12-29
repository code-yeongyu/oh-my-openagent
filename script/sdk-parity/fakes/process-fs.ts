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

// A recorded path is POSIX-shaped on every platform: on Windows the core joins with "\\", which would never match a
// scenario's "~/.omo/omo.jsonc" (#15784).
const posix = (path: string): string => path.replaceAll("\\", "/")

export const namedIn =
  (roots: Roots) =>
  (path: string): string =>
    path.startsWith(roots.agentDir)
      ? `/agent${posix(path.slice(roots.agentDir.length))}`
      : path.startsWith(roots.home)
        ? `~${posix(path.slice(roots.home.length))}`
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

// The config file-system port over the same recorder, as a small file system kept for one call. A path's first probe is
// one fs.read: its result seeds the path (text is a file, { symlink: true } a symlink, { directory: true } a directory,
// none an absent path; a quoted "~/" or "/agent/" path inside seeded text is the scenario's own home or agent dir, as the
// trace names them); a directory is also one the call made or one a file sits under. createDurably refuses an existing path and records fs.write, a rename
// records fs.write of its destination, a removal records fs.remove. A seeded file has device and inode "1"; mode, the
// directory sync and the settings lock change no file content and are not recorded. A written path drops what each run
// picks afresh, as the home and agent dir are named: a temp file's suffix (<tmp>), a new edit record's id (<receipt>) and
// a backup's stamp (<stamp>).
type FakeEntry =
  | { readonly kind: "file"; readonly bytes: Uint8Array; readonly mode: number; readonly ino: string }
  | { readonly kind: "symlink" }

const errno = (code: string, path: string): Error => Object.assign(new Error(`${code}: ${path}`), { code })

export function configFilesPort(recorder: Recorder, roots: Roots): Required<ConfigFiles> {
  const named = namedIn(roots)
  const written = (path: string): string =>
    named(path)
      .replace(/\.[0-9a-f-]{16,36}\.tmp$/, ".<tmp>")
      .replace(/(\/omo-sdk\/config-edits\/)[0-9a-f]{32}\.json$/, "$1<receipt>.json")
      .replace(/\.bak\.[0-9A-Za-z:.-]+$/, ".bak.<stamp>")
  const entries = new Map<string, FakeEntry | undefined>()
  // A root goes back inside a JSON string, so its backslashes (a Windows root) are escaped as JSON escapes them.
  const quoted = (root: string): string => JSON.stringify(root).slice(1, -1)
  const unnamed = (text: string): string =>
    text
      .replaceAll('"~/', `"${quoted(roots.home)}/`)
      .replaceAll('"~"', JSON.stringify(roots.home))
      .replaceAll('"/agent/', `"${quoted(roots.agentDir)}/`)
  const directories = new Set<string>()
  let nextInode = 1000
  const seeded = (path: string): FakeEntry | undefined => {
    const key = posix(path)
    if (!entries.has(key)) {
      const { result } = recorder.record("fs", "read", { path: named(path) })
      const marker = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {}
      if (marker["directory"] === true) directories.add(key)
      entries.set(
        key,
        typeof result === "string"
          ? { kind: "file", bytes: new TextEncoder().encode(unnamed(result)), mode: 0o644, ino: "1" }
          : marker["symlink"] === true
            ? { kind: "symlink" }
            : undefined,
      )
    }
    return entries.get(key)
  }
  const isDirectory = (path: string): boolean =>
    directories.has(posix(path)) ||
    [...entries].some(([held, entry]) => entry !== undefined && held.startsWith(`${posix(path)}/`))
  const file = (path: string): Extract<FakeEntry, { kind: "file" }> => {
    const entry = seeded(path)
    if (entry?.kind !== "file") throw errno("ENOENT", named(path))
    return entry
  }
  return {
    existsSync: (path) => seeded(path) !== undefined || isDirectory(path),
    readFileSync: (path) => new TextDecoder().decode(file(path).bytes),
    readBytes: (path) => file(path).bytes,
    lstatSync: (path) => {
      const entry = seeded(path)
      const directory = entry === undefined && isDirectory(path)
      if (entry === undefined && !directory) throw errno("ENOENT", named(path))
      return {
        isSymbolicLink: () => entry?.kind === "symlink",
        isDirectory: () => directory,
        isFile: () => entry?.kind === "file",
      }
    },
    realpathSync: (path) => path,
    entry: (path) => {
      const entry = seeded(path)
      if (entry === undefined)
        return isDirectory(path) ? { kind: "directory", mode: 0o755, dev: "1", ino: "0" } : undefined
      return entry.kind === "symlink"
        ? { kind: "symlink", mode: 0o777, dev: "1", ino: "0" }
        : { kind: "file", mode: entry.mode, dev: "1", ino: entry.ino }
    },
    makeDirectory: (path) => {
      for (
        let current = posix(path);
        current !== "/" && current !== ".";
        current = current.slice(0, current.lastIndexOf("/")) || "/"
      )
        directories.add(current)
    },
    setMode: () => undefined,
    secure: async () => undefined,
    createDurably: (path, content, mode) => {
      if (seeded(path) !== undefined) throw errno("EEXIST", named(path))
      recorder.record("fs", "write", { path: written(path) })
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content
      entries.set(posix(path), { kind: "file", bytes, mode: mode ?? 0o644, ino: String(nextInode++) })
    },
    rename: (from, to) => {
      const entry = seeded(from)
      if (entry === undefined) throw errno("ENOENT", named(from))
      seeded(to)
      recorder.record("fs", "write", { path: written(to) })
      entries.set(posix(to), entry)
      entries.set(posix(from), undefined)
    },
    remove: (path, options) => {
      if (seeded(path) === undefined) {
        if (options?.force === true) return
        throw errno("ENOENT", named(path))
      }
      recorder.record("fs", "remove", { path: written(path) })
      entries.set(posix(path), undefined)
    },
    syncDirectory: () => undefined,
    lockSettings: async () => async () => undefined,
  }
}
