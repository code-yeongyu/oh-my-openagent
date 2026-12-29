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
  readonly authorName: string
  readonly authorEmail: string
  readonly committedAtSeconds: number
  readonly committerZone: string
  readonly message: string
}

export interface LooseTreeEntry {
  readonly name: string
  readonly mode: string
  readonly oid: string
}

export const TREE_MODE = "40000"
export const SUBMODULE_MODE = "160000"

const OBJECT_ENV = ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_REPLACE_REF_BASE"]
// Each of these makes git answer with something else than the object's own bytes.
const HISTORY_OVERRIDES = [["refs", "replace"], ["info", "grafts"], ["shallow"]]
const IDENTITY = /^(.*?) ?<([^<>]*)> (\d+) ([+-]\d{4})$/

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
  const text = (await readLooseObject(objectsDir, oid, "commit"))?.toString("utf8")
  const headerEnd = text?.indexOf("\n\n") ?? -1
  if (text === undefined || headerEnd === -1) return undefined
  const header = text.slice(0, headerEnd).split("\n")
  const values = (key: string) =>
    header.filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1))
  const [tree] = values("tree")
  const author = IDENTITY.exec(values("author")[0] ?? "")
  const committer = IDENTITY.exec(values("committer")[0] ?? "")
  if (tree === undefined || author === null || committer === null || values("encoding").length > 0) return undefined
  return {
    tree,
    parents: values("parent"),
    authorName: author[1] ?? "",
    authorEmail: author[2] ?? "",
    committedAtSeconds: Number(committer[3]),
    committerZone: committer[4] ?? "",
    message: text.slice(headerEnd + 2),
  }
}

export async function readLooseTree(objectsDir: string, oid: string): Promise<readonly LooseTreeEntry[] | undefined> {
  const content = await readLooseObject(objectsDir, oid, "tree")
  if (content === undefined) return undefined
  const oidBytes = oid.length / 2
  const entries: LooseTreeEntry[] = []
  for (let offset = 0; offset < content.length;) {
    const space = content.indexOf(0x20, offset)
    const nul = content.indexOf(0, space)
    if (space === -1 || nul === -1 || nul + 1 + oidBytes > content.length) return undefined
    entries.push({
      mode: content.toString("latin1", offset, space),
      name: content.toString("utf8", space + 1, nul),
      oid: content.toString("hex", nul + 1, nul + 1 + oidBytes),
    })
    offset = nul + 1 + oidBytes
  }
  return entries
}
