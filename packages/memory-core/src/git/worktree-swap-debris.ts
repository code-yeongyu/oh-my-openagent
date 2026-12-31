import { join, posix } from "node:path"

import { lstat, readFile, readdir, rm, rmdir } from "../fs/resilient"
import { getPidLiveness } from "../locks/process-identity"
import { GitError } from "./errors"
import { assertSafeParents, errorCode, restoreMovedWorktreeFile } from "./path-state-files"
import type { GitCommand } from "./repo-git-command"
import { findProcessesWorkingIn } from "./repo-in-use"

// GitPathStateStore swaps a worktree file through sibling names (path-state-files.ts): the target is
// renamed to `.<name>.omo-moved-<pid>-<uuid>`, a new file is written through `.<name>.omo-<pid>-<uuid>`,
// and a deletion reserves the target as a directory holding `.omo-reservation`, claimed through
// `.<name>.omo-reserved-<pid>-<uuid>`. A writer that dies between those steps leaves the names behind,
// and every later write saw them as foreign dirt (#17563). Every write entry point of GitMemoryRepo
// settles them first; like settlePendingRollback, it runs under the memory-write lock.
// Ownership: only the writer whose pid a name carries ever touches that name, so a pid proven dead
// proves its names abandoned. The repository-user scan is required on top wherever the host can
// answer it; where it cannot (Windows, or a Linux host where a same-uid process has an unreadable
// /proc cwd), the dead pid alone settles pid-named debris, and a pid-less
// reservation directory with no dead writer's name beside it is kept.
// Content: the only bytes ever deleted are a copy git already has: a moved or claimed file equal to
// the HEAD or index blob or to the file now at the target, a temporary (always a copy of a git object,
// see writeWorktreeFile's callers), or a reservation marker that is empty or holds a UUID. Anything else is kept and
// reported through StrandedWorktreeSwapError.

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const MOVED_NAME = new RegExp(`^\\.(.+)\\.omo-moved-(\\d+)-${UUID}$`)
const RESERVED_NAME = new RegExp(`^\\.(.+)\\.omo-reserved-(\\d+)-${UUID}$`)
const TEMPORARY_NAME = new RegExp(`^\\.(.+)\\.omo-(\\d+)-${UUID}$`)
const MARKER_CONTENT = new RegExp(`^${UUID}$`)
const RESERVATION_MARKER = ".omo-reservation"

interface WorktreeSwapArtifact {
  readonly kind: "moved" | "claimed" | "claim-directory" | "temporary" | "reservation"
  readonly path: string
  readonly target: string
  readonly pid?: number
}

type KeptWorktreeSwapReason =
  | "owner-alive"
  | "repo-in-use"
  | "owner-unknown"
  | "ambiguous"
  | "content-not-in-git"
  | "target-occupied"
  | "not-swap-debris"

export interface KeptWorktreeSwapArtifact {
  readonly path: string
  readonly reason: KeptWorktreeSwapReason
  readonly pids?: readonly number[]
}

interface WorktreeSwapRecovery {
  readonly restored: readonly string[]
  readonly removed: readonly string[]
  readonly kept: readonly KeptWorktreeSwapArtifact[]
}

const waitsForProcess = ({ reason }: KeptWorktreeSwapArtifact): boolean =>
  reason === "owner-alive" || reason === "repo-in-use"

const KEPT_REASON_TEXT: Record<KeptWorktreeSwapReason, string> = {
  "owner-alive": "the memory write that made it may still be running",
  "repo-in-use": "another process is working in the memory repository, or that could not be ruled out",
  "owner-unknown": "no process could be named as its owner on this host; remove it if no omo session is writing memory",
  ambiguous: "several interrupted copies of the same file differ and none matches what git has",
  "content-not-in-git": "its content is not in git and differs from the file now in place",
  "target-occupied": "something other than a regular file is in its place",
  "not-swap-debris": "it holds more than an interrupted write leaves behind",
}

function describeKept({ path, reason, pids }: KeptWorktreeSwapArtifact): string {
  const processes = pids?.length ? ` (pid ${pids.join(", ")})` : ""
  return `- ${path}: ${KEPT_REASON_TEXT[reason]}${processes}`
}

// A repository and its lazy recovery handler can come from separately bundled copies of memory-core.
const STRANDED_SWAP = Symbol.for("omo.memory.stranded-worktree-swap")

export class StrandedWorktreeSwapError extends GitError {
  readonly [STRANDED_SWAP] = true

  static is(error: unknown): error is StrandedWorktreeSwapError {
    return error instanceof Error && STRANDED_SWAP in error
  }

  readonly paths: readonly string[]
  /** Every kept file waits for a process that may still own it: the same attempt can succeed once that process exits. */
  readonly waiting: boolean

  constructor(readonly kept: readonly KeptWorktreeSwapArtifact[]) {
    const waiting = kept.filter(waitsForProcess)
    const manual = kept.filter((artifact) => !waitsForProcess(artifact))
    super(
      [
        "An interrupted memory write left file(s) in the memory repository, kept so that no memory content is lost.",
        ...(waiting.length
          ? [
              "Left for the process that may still own them; the next memory write settles them once it exits:",
              ...waiting.map(describeKept),
            ]
          : []),
        ...(manual.length
          ? [
              "Need a person to decide: move each back to the file it was renamed from if that file is missing,",
              "or delete it if it is a copy you do not need, then retry the memory write:",
              ...manual.map(describeKept),
            ]
          : []),
      ].join("\n"),
    )
    this.paths = kept.map(({ path }) => path)
    this.waiting = !manual.length
  }
}

const NOTHING: WorktreeSwapRecovery = { restored: [], removed: [], kept: [] }

function sibling(path: string, name: string): string {
  const parent = posix.dirname(path)
  return parent === "." ? name : `${parent}/${name}`
}

const C_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

// Even with core.quotePath=false, porcelain C-quotes a path that holds `"`, `\` or a control
// character: `"notes/say \"hi\".md"`, with octal escapes for the raw bytes it does not print.
function unquotePorcelainPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw
  const body = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < body.length;) {
    if (body[i] !== "\\") {
      const char = String.fromCodePoint(body.codePointAt(i) ?? 0)
      bytes.push(...Buffer.from(char))
      i += char.length
      continue
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))?.[0]
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8))
      i += octal.length + 1
      continue
    }
    const escaped = body[i + 1] ?? ""
    bytes.push(C_ESCAPES[escaped] ?? escaped.charCodeAt(0))
    i += 2
  }
  return Buffer.from(bytes).toString("utf8")
}

function findWorktreeSwapArtifacts(porcelain: string): WorktreeSwapArtifact[] {
  const found = new Map<string, WorktreeSwapArtifact>()
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue
    const path = unquotePorcelainPath(line.slice(3))
    const name = posix.basename(path)
    if (name === RESERVATION_MARKER) {
      const holder = posix.dirname(path)
      if (holder === ".") continue
      const claim = RESERVED_NAME.exec(posix.basename(holder))
      found.set(
        holder,
        claim === null
          ? { kind: "reservation", path: holder, target: holder }
          : { kind: "claim-directory", path: holder, target: sibling(holder, claim[1] ?? ""), pid: Number(claim[2]) },
      )
      continue
    }
    const moved = MOVED_NAME.exec(name)
    const claimed = moved === null ? RESERVED_NAME.exec(name) : null
    const temporary = moved === null && claimed === null ? TEMPORARY_NAME.exec(name) : null
    const match = moved ?? claimed ?? temporary
    if (match === null) continue
    const kind = moved !== null ? "moved" : claimed !== null ? "claimed" : "temporary"
    found.set(path, { kind, path, target: sibling(path, match[1] ?? ""), pid: Number(match[2]) })
  }
  return [...found.values()].sort((left, right) => left.path.localeCompare(right.path))
}

function ownerProvenDead(artifact: WorktreeSwapArtifact): boolean {
  if (artifact.pid === undefined) return true
  return artifact.pid !== process.pid && getPidLiveness(artifact.pid) === "dead"
}

type Entry =
  | { readonly kind: "missing" }
  | { readonly kind: "file" }
  | { readonly kind: "directory"; names: string[] }
  | { readonly kind: "other" }

async function holdsOnlyMarker(entry: Entry, directory: string): Promise<boolean> {
  if (entry.kind !== "directory" || entry.names.some((name) => name !== RESERVATION_MARKER)) return false
  if (entry.names.length === 0) return true
  const marker = await readFile(join(directory, RESERVATION_MARKER), "utf8").catch(() => undefined)
  return marker !== undefined && (marker === "" || MARKER_CONTENT.test(marker))
}

async function entryAt(path: string): Promise<Entry> {
  let stat
  try {
    stat = await lstat(path)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "missing" }
    throw error
  }
  if (stat.isFile()) return { kind: "file" }
  if (stat.isDirectory()) return { kind: "directory", names: await readdir(path) }
  return { kind: "other" }
}

class TargetGroup {
  readonly restored: string[] = []
  readonly removed: string[] = []
  readonly kept: KeptWorktreeSwapArtifact[] = []
  private blobs: Promise<ReadonlySet<string>> | undefined

  constructor(
    private readonly dir: string,
    private readonly git: Pick<GitCommand, "result">,
    private readonly target: string,
    private readonly artifacts: readonly WorktreeSwapArtifact[],
  ) {}

  async settle(): Promise<void> {
    try {
      await assertSafeParents(this.dir, this.target)
    } catch {
      this.keep(this.artifacts, "target-occupied")
      return
    }
    for (const artifact of this.artifacts) {
      if (artifact.kind === "temporary") await this.remove(artifact.path)
      if (artifact.kind === "claim-directory") await this.removeMarkerDirectory(artifact.path, artifact.path)
    }
    const files = this.artifacts.filter((artifact) => artifact.kind === "moved" || artifact.kind === "claimed")
    const reservation = this.artifacts.find((artifact) => artifact.kind === "reservation")
    const atTarget = await entryAt(this.abs(this.target))
    if (atTarget.kind === "directory" && (reservation !== undefined || files.length > 0)) {
      if (!(await this.removeMarkerDirectory(this.target, reservation?.path ?? this.target))) {
        this.keep(files, "target-occupied")
        return
      }
    } else if (reservation !== undefined) {
      this.keep([reservation], "not-swap-debris")
    }
    if (files.length === 0) return
    let remaining = files
    if ((await entryAt(this.abs(this.target))).kind === "missing") {
      const chosen = await this.chooseRestore(files)
      if (chosen === undefined) {
        this.keep(files, "ambiguous")
        return
      }
      if (!(await restoreMovedWorktreeFile(this.dir, this.target, this.abs(chosen.path)))) {
        this.keep(files, "target-occupied")
        return
      }
      this.restored.push(chosen.path)
      remaining = files.filter((file) => file !== chosen)
    }
    if (remaining.length === 0) return
    if ((await entryAt(this.abs(this.target))).kind !== "file") {
      this.keep(remaining, "target-occupied")
      return
    }
    const current = await readFile(this.abs(this.target))
    for (const file of remaining) {
      const bytes = await readFile(this.abs(file.path))
      if (bytes.equals(current) || (await this.inGit(file.path))) await this.remove(file.path)
      else this.keep([file], "content-not-in-git")
    }
  }

  private async chooseRestore(files: readonly WorktreeSwapArtifact[]): Promise<WorktreeSwapArtifact | undefined> {
    if (files.length === 1) return files[0]
    const contents = await Promise.all(files.map((file) => readFile(this.abs(file.path))))
    const [first] = contents
    if (first !== undefined && contents.every((bytes) => bytes.equals(first))) return files[0]
    const index = await this.revisionBlob(`:${this.target}`)
    const head = await this.revisionBlob(`HEAD:${this.target}`)
    for (const wanted of [index, head]) {
      if (wanted === null) continue
      for (const file of files) if ((await this.hashes(file.path)).has(wanted)) return file
    }
    return undefined
  }

  private async inGit(path: string): Promise<boolean> {
    this.blobs ??= Promise.all([this.revisionBlob(`:${this.target}`), this.revisionBlob(`HEAD:${this.target}`)]).then(
      (oids) => new Set(oids.filter((oid): oid is string => oid !== null)),
    )
    const known = await this.blobs
    for (const oid of await this.hashes(path)) if (known.has(oid)) return true
    return false
  }

  // Both the raw bytes and the bytes through the target's filters, so either form of a tracked blob matches.
  private async hashes(path: string): Promise<ReadonlySet<string>> {
    const oids = new Set<string>()
    for (const argv of [
      ["hash-object", "--no-filters", "--", this.abs(path)],
      ["hash-object", `--path=${this.target}`, "--", this.abs(path)],
    ]) {
      const result = await this.git.result(argv)
      if (result.code === 0) oids.add(result.stdout.trim())
    }
    return oids
  }

  private async revisionBlob(revision: string): Promise<string | null> {
    const result = await this.git.result(["rev-parse", "-q", "--verify", revision])
    return result.code === 0 ? result.stdout.trim() : null
  }

  private async removeMarkerDirectory(path: string, reported: string): Promise<boolean> {
    const entry = await entryAt(this.abs(path))
    if (entry.kind === "missing") return true
    const marker = join(this.abs(path), RESERVATION_MARKER)
    if (!(await holdsOnlyMarker(entry, this.abs(path)))) {
      this.kept.push({ path: reported, reason: "not-swap-debris" })
      return false
    }
    await rm(marker, { force: true })
    await rmdir(this.abs(path))
    this.removed.push(reported)
    return true
  }

  private async remove(path: string): Promise<void> {
    await rm(this.abs(path), { force: true })
    this.removed.push(path)
  }

  private keep(artifacts: readonly WorktreeSwapArtifact[], reason: KeptWorktreeSwapReason): void {
    for (const artifact of artifacts) this.kept.push({ path: artifact.path, reason })
  }

  private abs(path: string): string {
    return join(this.dir, path)
  }
}

export async function recoverStrandedWorktreeSwaps(options: {
  readonly dir: string
  readonly git: Pick<GitCommand, "result">
  readonly porcelain: string
  readonly processesWorkingIn?: (dir: string) => Promise<readonly number[] | null>
}): Promise<WorktreeSwapRecovery> {
  const artifacts = findWorktreeSwapArtifacts(options.porcelain)
  if (artifacts.length === 0) return NOTHING
  const groups = new Map<string, WorktreeSwapArtifact[]>()
  for (const artifact of artifacts) groups.set(artifact.target, [...(groups.get(artifact.target) ?? []), artifact])
  const kept: KeptWorktreeSwapArtifact[] = []
  let settleable: [string, WorktreeSwapArtifact[]][] = []
  for (const [target, members] of groups) {
    // One live writer on a target owns every swap name there: touching its siblings could undo its write.
    const alive = members.filter((member) => !ownerProvenDead(member))
    if (alive.length === 0) settleable.push([target, members])
    else {
      const pids = [...new Set(alive.flatMap(({ pid }) => (pid === undefined ? [] : [pid])))]
      kept.push(...members.map(({ path }) => ({ path, reason: "owner-alive" as const, pids })))
    }
  }
  if (settleable.length === 0) return { restored: [], removed: [], kept }
  const users = await (options.processesWorkingIn ?? findProcessesWorkingIn)(options.dir)
  const inUse = (members: readonly WorktreeSwapArtifact[], pids?: readonly number[]) =>
    kept.push(...members.map(({ path }) => ({ path, reason: "repo-in-use" as const, ...(pids ? { pids } : {}) })))
  if (users !== null && users.length > 0) {
    for (const [, members] of settleable) inUse(members, users)
    return { restored: [], removed: [], kept }
  }
  if (users === null) {
    // No answer from the host: only a dead pid in a name proves who owned the target's debris.
    const owned = settleable.filter(([, members]) => members.some(({ pid }) => pid !== undefined))
    for (const [, members] of settleable) {
      if (owned.some(([, other]) => other === members)) continue
      for (const { path } of members) {
        const debris = await holdsOnlyMarker(await entryAt(join(options.dir, path)), join(options.dir, path))
        kept.push({ path, reason: debris ? "owner-unknown" : "not-swap-debris" })
      }
    }
    settleable = owned
  }
  const restored: string[] = []
  const removed: string[] = []
  for (const [target, members] of settleable) {
    const group = new TargetGroup(options.dir, options.git, target, members)
    await group.settle()
    restored.push(...group.restored)
    removed.push(...group.removed)
    kept.push(...group.kept)
  }
  return { restored, removed, kept }
}
