// Reads git objects straight from their loose files. Everything a new commit adds starts as loose files, and an object
// never changes once it exists, so the commits that sessions are told about can be read without starting git. Every
// function answers `undefined` for what it cannot read exactly as git would (packed, replaced, unusual); the caller then
// asks git.

import { inflateSync } from "node:zlib"
import { join } from "node:path"
import { existsSync, readFile } from "../fs/resilient"
import { resolveCommonGitDir } from "./git-dir"
import { readHeadFromFiles } from "./repo-head"

export interface LooseCommit {
  readonly tree: string
  readonly parents: readonly string[]
  readonly author: string
  readonly email: string
  /** Epoch seconds and zone (`+0900`) of the committer. */
  readonly time: number
  readonly zone: string
  readonly message: string
}

export interface LooseTreeEntry {
  readonly mode: string
  readonly oid: string
}

export const TREE_MODE = "40000"
export const SUBMODULE_MODE = "160000"

const OBJECT_ENV = ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_REPLACE_REF_BASE"]
// Each of these makes git answer with something else than the object's own bytes.
const HISTORY_OVERRIDES = [["refs", "replace"], ["info", "grafts"], ["shallow"]]
const COMMIT =
  /^tree (\w+)\n((?:parent \w+\n)*)author (.*?) ?<([^<>\n]*)> .*\ncommitter .*> (\d+) ([+-]\d{4})\n(?:(?!encoding ).+\n)*\n([^]*)/

/** The object directory of a repository with an ordinary layout. */
export function looseObjectsDir(repoDir: string): string | undefined {
  if (OBJECT_ENV.some((key) => process.env[key] !== undefined)) return undefined
  if (readHeadFromFiles(repoDir) === undefined) return undefined
  const commonDir = resolveCommonGitDir(repoDir)
  if (HISTORY_OVERRIDES.some((path) => existsSync(join(commonDir, ...path)))) return undefined
  return join(commonDir, "objects")
}

export async function readLooseObject(
  objectsDir: string,
  oid: string,
  type: "blob" | "commit" | "tree",
): Promise<Buffer | undefined> {
  let object: Buffer
  try {
    object = inflateSync(await readFile(join(objectsDir, oid.slice(0, 2), oid.slice(2))))
  } catch {
    // Packed, pruned meanwhile, or damaged by a crash: git has the answer, or the error to report.
    return undefined
  }
  const content = object.subarray(object.indexOf(0) + 1)
  return object.toString("latin1", 0, object.length - content.length) === `${type} ${content.length}\0`
    ? content
    : undefined
}

export async function readLooseCommit(objectsDir: string, oid: string): Promise<LooseCommit | undefined> {
  const content = await readLooseObject(objectsDir, oid, "commit")
  const header = COMMIT.exec(content?.toString("utf8") ?? "")
  if (header === null) return undefined
  const [, tree = "", parents = "", author = "", email = "", time, zone = "", message = ""] = header
  return { tree, parents: parents.match(/\w{40,}/g) ?? [], author, email, time: Number(time), zone, message }
}

/** The entries of a tree by name. */
export async function readLooseTree(
  objectsDir: string,
  oid: string,
): Promise<ReadonlyMap<string, LooseTreeEntry> | undefined> {
  const content = await readLooseObject(objectsDir, oid, "tree")
  if (content === undefined) return undefined
  const oidBytes = oid.length / 2
  const entries = new Map<string, LooseTreeEntry>()
  for (let offset = 0; offset < content.length;) {
    const space = content.indexOf(0x20, offset)
    const nul = content.indexOf(0, space)
    if (space === -1 || nul === -1 || nul + 1 + oidBytes > content.length) return undefined
    entries.set(content.toString("utf8", space + 1, nul), {
      mode: content.toString("latin1", offset, space),
      oid: content.toString("hex", nul + 1, nul + 1 + oidBytes),
    })
    offset = nul + 1 + oidBytes
  }
  return entries
}
