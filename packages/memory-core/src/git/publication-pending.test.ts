import { afterEach, expect, test } from "bun:test"
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isPreparedIndex, isPublicationLock, publicationNotice } from "./publication-pending"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function pending(marker = JSON.stringify({ prepared: "omo-index-1" })) {
  const root = mkdtempSync(join(tmpdir(), "publication-pending-"))
  roots.push(root)
  const git = join(root, ".git")
  mkdirSync(join(git, "refs", "heads"), { recursive: true })
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(git, "index"), "index")
  writeFileSync(join(git, "omo-index-1"), "prepared")
  writeFileSync(join(git, "omo-reflection-publication"), marker)
  return { root, git }
}

test("#given two unrelated files that each have a second name #when compared #then the lock isn't the save's", () => {
  const { git } = pending()
  linkSync(join(git, "omo-index-1"), join(git, "copy-1"))
  writeFileSync(join(git, "index.lock"), "prepared")
  linkSync(join(git, "index.lock"), join(git, "copy-2"))
  expect(isPreparedIndex(join(git, "index"), "omo-index-1")).toBe(false)
})

for (const name of ["reindex", "index"])
  test(`#given a branch named ${name} #when its lock has the prepared bytes #then only the index lock is the save's`, () => {
    const { root, git } = pending()
    writeFileSync(join(git, "refs/heads/omo-index-1"), "prepared")
    linkSync(join(git, "refs/heads/omo-index-1"), join(git, "refs/heads", name + ".lock"))
    linkSync(join(git, "omo-index-1"), join(git, "index.lock"))
    expect(isPublicationLock(root, join(git, "refs/heads", name + ".lock"))).toBe(false)
    expect(isPublicationLock(root, join(git, "index.lock"))).toBe(true)
  })

test("#given a damaged record #when index.lock is there #then it counts as the save's own", () => {
  const { root, git } = pending("{broken")
  writeFileSync(join(git, "index.lock"), "")
  expect(isPublicationLock(root, join(git, "index.lock"))).toBe(true)
})

for (const lock of ["index.lock", "HEAD.lock", "refs/heads/main.lock"])
  test(`#given an unfinished save #when another program left ${lock} #then the notice names it`, () => {
    const { root, git } = pending()
    writeFileSync(join(git, lock), "")
    expect(publicationNotice(root)).toContain("/memory unlock " + join(git, lock))
  })
