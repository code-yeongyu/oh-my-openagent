import type { ProjectionTarget } from "./target"

const HOME = "/home/agent"

type Fault = { readonly call: string; readonly path?: string }

class FakeTargetError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message)
  }
}

const parent = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || "/"
const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)

/** An in-memory dialect-core target: a POSIX-like tree with write bits, a call log and targeted fault injection. */
export class FakeTarget implements ProjectionTarget {
  readonly name = "fake-box"
  readonly calls: string[] = []
  readonly files_ = new Map<string, { content: string; writable: boolean }>()
  readonly readOnlyDirs = new Set<string>()
  readonly dirs = new Set<string>(["/", "/home", HOME])
  faults: Fault[] = []

  private inject(call: string, path?: string): void {
    if (this.faults.some((fault) => fault.call === call && (fault.path === undefined || fault.path === path)))
      throw new FakeTargetError("unreachable", `${call} failed`)
  }

  private ensureDir(dir: string): void {
    if (this.dirs.has(dir)) return
    this.ensureDir(parent(dir))
    if (this.readOnlyDirs.has(parent(dir))) throw new FakeTargetError("failed", `permission denied: ${dir}`)
    this.dirs.add(dir)
  }

  async exec(command: string | readonly string[]) {
    this.calls.push(JSON.stringify(["exec", command]))
    const argv = typeof command === "string" ? command.split(" ") : [...command]
    this.inject("exec", argv[0])
    if (argv[0] === "printenv" && argv[1] === "HOME") return { exitCode: 0, stdout: `${HOME}\n`, stderr: "" }
    if (argv[0] === "chmod" && argv[1] === "-R" && argv[3] === "--" && argv[4] !== undefined) {
      const [mode, root] = [argv[2], argv[4]]
      if (!this.dirs.has(root) && !this.files_.has(root)) return { exitCode: 1, stdout: "", stderr: "no such file" }
      const writable = mode === "u+w"
      for (const [path, file] of this.files_) if (under(path, root)) file.writable = writable
      for (const dir of this.dirs)
        if (under(dir, root)) writable ? this.readOnlyDirs.delete(dir) : this.readOnlyDirs.add(dir)
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    return { exitCode: 127, stdout: "", stderr: "not supported by the fake" }
  }

  async spawn(command: string | readonly string[]): Promise<object> {
    this.calls.push(JSON.stringify(["spawn", command]))
    return {}
  }

  readonly files = {
    read: async (path: string): Promise<string> => {
      this.calls.push(JSON.stringify(["files.read", path]))
      this.inject("files.read", path)
      const file = this.files_.get(path)
      if (file === undefined) throw new FakeTargetError("not_found", `no such file: ${path}`)
      return file.content
    },
    write: async (path: string, content: string): Promise<unknown> => {
      this.calls.push(JSON.stringify(["files.write", path, content]))
      this.inject("files.write", path)
      this.ensureDir(parent(path))
      const existing = this.files_.get(path)
      if (existing?.writable === false || (existing === undefined && this.readOnlyDirs.has(parent(path))))
        throw new FakeTargetError("failed", `permission denied: ${path}`)
      this.files_.set(path, { content, writable: true })
      return { path, bytes: content.length }
    },
    list: async (path: string): Promise<readonly { name: string; kind: string }[]> => {
      this.calls.push(JSON.stringify(["files.list", path]))
      this.inject("files.list", path)
      if (!this.dirs.has(path)) throw new FakeTargetError("not_found", `no such directory: ${path}`)
      const entries = new Map<string, string>()
      for (const dir of this.dirs)
        if (dir !== path && parent(dir) === path) entries.set(dir.slice(path.length + 1), "dir")
      for (const file of this.files_.keys()) if (parent(file) === path) entries.set(file.slice(path.length + 1), "file")
      return [...entries].map(([name, kind]) => ({ name, kind }))
    },
    delete: async (path: string, options?: { readonly recursive?: boolean }): Promise<void> => {
      this.calls.push(JSON.stringify(["files.delete", path, options ?? {}]))
      this.inject("files.delete", path)
      const blocked = (entry: string) => this.readOnlyDirs.has(parent(entry))
      if (this.files_.has(path)) {
        if (blocked(path)) throw new FakeTargetError("failed", `permission denied: ${path}`)
        this.files_.delete(path)
        return
      }
      if (!this.dirs.has(path)) throw new FakeTargetError("not_found", `no such path: ${path}`)
      if (options?.recursive !== true) throw new FakeTargetError("failed", `is a directory: ${path}`)
      for (const file of [...this.files_.keys()].filter((entry) => under(entry, path))) {
        if (blocked(file)) throw new FakeTargetError("failed", `permission denied: ${file}`)
        this.files_.delete(file)
      }
      for (const dir of [...this.dirs].filter((entry) => under(entry, path))) this.dirs.delete(dir)
    },
  }

  pathsUnder(root: string): string[] {
    return [...this.files_.keys()].filter((path) => under(path, root)).sort()
  }
}
