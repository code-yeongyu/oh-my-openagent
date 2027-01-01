import { AGREEMENTS_PATH } from "../agreements/types"
import { isAgreementFile } from "../memfs/agreement-paths"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { rm } from "../fs/resilient"
import type { GitExec } from "../git"
import { resolveGitPath } from "../git/git-dir"
import { gitArgs } from "../git/repo-arguments"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { redactSecretLikeMaterial } from "../sync/redact"

const GIT_TIMEOUT_MS = 30_000

/**
 * One memory entry the completion gate refused and removed from the run's commit. `path` is the repository path
 * itself (the agent chose it, so it can be secret-shaped): redact it before printing. `reason` never carries the
 * matched value.
 */
export interface DroppedEntry {
  readonly path: string
  readonly reason: string
}

/** The squashed commit records what it left out, so a later validation of the same tip still knows. */
export const DROPPED_TRAILER = "Omo-Completion-Dropped"

export const agreementDrop = {
  path: AGREEMENTS_PATH,
  reason: "I kept the current rules unchanged because edits go through /agreements.",
}

/** One line a finalizer can put in the run's detail; every path and reason is redacted here, never printed raw. */
export function describeDroppedEntries(dropped: readonly DroppedEntry[]): string {
  const rest = dropped.filter(({ path }) => !isAgreementFile(path))
  if (rest.length !== dropped.length) {
    const kept = agreementDrop.reason
    return rest.length ? kept + " " + describeDroppedEntries(rest) : kept
  }
  const items = dropped.map(
    (entry) => `${redactSecretLikeMaterial(entry.path)} (${redactSecretLikeMaterial(entry.reason)})`,
  )
  return `Dropped ${dropped.length} invalid memory entr${dropped.length === 1 ? "y" : "ies"}: ${items.join("; ")}`
}

/** JSON keeps any path (a ' | ', a newline) intact on read-back; the values are redacted before they are written. */
export const trailerLine = (entry: DroppedEntry): string =>
  `${DROPPED_TRAILER}: ${JSON.stringify({ path: redactSecretLikeMaterial(entry.path), reason: redactSecretLikeMaterial(entry.reason) })}`

function parseTrailerValue(value: string): DroppedEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed !== "object" || parsed === null) return undefined
    const { path, reason } = parsed as { path?: unknown; reason?: unknown }
    return typeof path === "string" && typeof reason === "string" ? { path, reason } : undefined
  } catch {
    return undefined
  }
}

/**
 * The dropped entries the squashes of this run recorded on the branch, in any commit of `baseSha..tipSha`. Lets a
 * later validation report them and keep them out: of an already-repaired tip, and of one a stopped repair left
 * behind with the run's changes committed on it again.
 */
export async function readDroppedTrailers(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
): Promise<DroppedEntry[]> {
  const run = literalPathspecRunner(exec, dir)
  const body = await must(run, [...STABLE_LOG_OUTPUT, "log", "--format=%B", `${baseSha}..${tipSha}`])
  const entries: DroppedEntry[] = []
  for (const line of body.split("\n")) {
    if (!line.startsWith(`${DROPPED_TRAILER}: `)) continue
    const entry = parseTrailerValue(line.slice(DROPPED_TRAILER.length + 2))
    if (entry !== undefined) entries.push(entry)
  }
  return entries
}

export type Run = (
  argv: readonly string[],
  env?: Readonly<Record<string, string>>,
  stdin?: string,
) => Promise<{ code: number; stdout: string; stderr: string; stdoutBytes?: Buffer }>

/**
 * Every git call here that names a note passes the agent-chosen path as a pathspec. GIT_LITERAL_PATHSPECS makes each
 * one match only that exact path: without it a name such as `k*.md`, `k[e]ep1.md` or `:!x.md` is a glob or magic
 * pathspec, and dropping it would delete or revert OTHER notes.
 */
export function literalPathspecRunner(exec: GitExec, dir: string, indexFile?: string): Run {
  return (argv, env, stdin) =>
    exec.run(argv, {
      cwd: dir,
      timeoutMs: GIT_TIMEOUT_MS,
      ...(indexFile === undefined ? {} : { indexFile }),
      ...(stdin === undefined ? {} : { stdin }),
      // git refuses literal pathspecs combined with glob/icase ones, so a user's own setting must not fail every drop.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_LITERAL_PATHSPECS: "1",
        GIT_GLOB_PATHSPECS: "0",
        GIT_ICASE_PATHSPECS: "0",
        GIT_NOGLOB_PATHSPECS: "0",
        ...env,
      },
    })
}

async function must(run: Run, argv: readonly string[], stdin?: string): Promise<string> {
  const result = await run(argv, undefined, stdin)
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result.stdout
}

/** destination -> source of every rename in base..tip, so dropping a moved file also undoes the move. */
export async function renameSources(run: Run, baseSha: string, tipSha: string): Promise<Map<string, string>> {
  const out = await must(run, ["diff", "--name-status", "-M", "-z", `${baseSha}..${tipSha}`, "--"])
  const parts = out.split("\0")
  const sources = new Map<string, string>()
  for (let index = 0; index < parts.length;) {
    const status = parts[index] ?? ""
    if (status === "") break
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = parts[index + 1]
      const to = parts[index + 2]
      // A note quoting a rule can look like a rename of the deleted picture.
      // Only a byte-identical move can tie that note to a protected path.
      if (
        status.startsWith("R") &&
        from !== undefined &&
        to !== undefined &&
        (status === "R100" || (!isAgreementFile(from) && !isAgreementFile(to)))
      )
        sources.set(to, from)
      index += 3
    } else {
      index += 2
    }
  }
  return sources
}

export async function commitCount(exec: GitExec, dir: string, baseSha: string, tipSha: string): Promise<number> {
  // Spelled as the secret scan lists the same commits, so one check asks git once.
  const out = await must(literalPathspecRunner(exec, dir), ["rev-list", "--reverse", `${baseSha}..${tipSha}`])
  return out.split("\n").filter(Boolean).length
}

/**
 * Rewrite the run's branch as ONE commit on the recorded base that keeps every change except the
 * given paths. Squashing is deliberate: the branch is merged --no-ff with its whole history, so a
 * blob a dropped entry introduced in an earlier commit would otherwise still ride along. A dropped
 * path returns to its base content (or disappears when the base lacked it); when it was the
 * destination of a rename, the rename's source is restored too so no file is lost. Returns the new
 * tip. When nothing is left to keep it has the base's tree and still carries the drop report; it is the base itself
 * only when there is nothing to report either.
 *
 * The commit is built in an index of its own, and the branch moves to it before the worktree follows. A stop at
 * any point so leaves the branch on the run's tip or on the finished commit, never on a half-restored tree without a
 * report: a recovery that commits what the worktree still held finds the report on the branch below it.
 */
export async function squashWithoutPaths(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
  dropped: ReadonlySet<string>,
  record: readonly DroppedEntry[] = [],
): Promise<string> {
  const run = literalPathspecRunner(exec, dir)
  const sources = await renameSources(run, baseSha, tipSha)
  const identity = (await must(run, [...STABLE_LOG_OUTPUT, "log", "-1", "--format=%an%n%ae%n%s", tipSha])).split("\n")
  const restore = new Set(dropped)
  for (const path of dropped) {
    const source = sources.get(path)
    if (source !== undefined) restore.add(source)
  }
  // `ls-tree` records are what `update-index --index-info` reads; a path the base lacks is removed by mode 0.
  const inBase = new Map<string, string>()
  for (const record of (await must(run, ["ls-tree", "-r", "-z", "--full-tree", baseSha])).split("\0")) {
    inBase.set(record.slice(record.indexOf("\t") + 1), record)
  }
  const entries = [...restore].map((path) => inBase.get(path) ?? `0 ${"0".repeat(baseSha.length)}\t${path}`)
  const indexFile = join(
    resolveGitPath(dir, await must(run, ["rev-parse", "--absolute-git-dir"])),
    `omo-squash-${randomUUID()}`,
  )
  const staged = literalPathspecRunner(exec, dir, indexFile)
  let tree: string
  try {
    await must(staged, ["read-tree", tipSha])
    if (entries.length > 0) {
      await must(staged, ["update-index", "-z", "--replace", "--index-info"], `${entries.join("\0")}\0`)
    }
    tree = (await must(staged, ["write-tree"])).trim()
  } finally {
    await rm(indexFile, { force: true })
  }
  const [name = "reflection", email = "reflection@omo.local", subject = "reflection"] = identity
  // The agent's subject is copied forward, so it gets the same redaction as every other recorded text.
  const message = [`${redactSecretLikeMaterial(subject)} (kept valid entries)`, "", ...record.map(trailerLine)].join(
    "\n",
  )
  const identityArgs = gitArgs("-c", `user.name=${name}`, "-c", `user.email=${email}`)
  const baseTree = (await must(run, ["rev-parse", "--verify", `${baseSha}^{tree}`])).trim()
  const squashed =
    record.length === 0 && tree === baseTree
      ? baseSha
      : (await must(run, [...identityArgs, "commit-tree", tree, "-p", baseSha, "-m", message])).trim()
  await must(run, ["update-ref", "HEAD", squashed])
  await must(run, ["reset", "-q", "--hard", squashed])
  return squashed
}
