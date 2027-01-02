import { afterEach, expect, test } from "bun:test"
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { b, lockFixtures, second } from "./worktree-publication-lock.test-support"
import { publish } from "./worktree-publication"
import { DEFAULT_INDEX_LOCK_RETRY } from "./worktree-integration-git"

afterEach(cleanupLinkFixtures)
const setup = lockFixtures()

test("#given an open editor #when it saves just after rename #then its version returns to the working path", async () => {
  // given
  const { root, run, disk } = await setup(false, "move")
  const path = join(root, b)
  const fd = openSync(path, "a")
  let saved = false
  try {
    // when
    await run({
      afterPublicationWrite() {
        if (saved || existsSync(path)) return
        writeFileSync(fd, "Edited.\n")
        saved = true
      },
    })
    // then
    expect(saved).toBe(true)
    expect(disk(b)).toBe(second + "Edited.\n")
    expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
  } finally {
    closeSync(fd)
  }
})

for (const changed of ["checkout bytes", "index bytes"]) {
  test(`#given different ${changed} after Git's last check #when under lock #then decline before moving HEAD`, async () => {
    // given
    const { root, tree, index, lock, validated } = await setup(false, "move")
    const original = readFileSync(index)
    await git(root, "update-index", "--index-version", "4")
    const replacement = readFileSync(index)
    expect(replacement).not.toEqual(original)
    writeFileSync(index, original)
    // when
    const result = await publish(
      tree,
      { head: tree.baseSha, commit: validated.tipSha },
      DEFAULT_INDEX_LOCK_RETRY,
      false,
      "race",
      async () => {
        if (existsSync(lock)) {
          if (changed === "index bytes") writeFileSync(index, replacement)
          else writeFileSync(join(root, b), "Edited.\n")
        }
        return false
      },
    )
    // then
    expect(result).toBe("dirty")
    expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
    expect(readFileSync(index)).toEqual(changed === "index bytes" ? replacement : original)
    if (changed === "checkout bytes") expect(readFileSync(join(root, b), "utf8")).toBe("Edited.\n")
  })
}

test("#given a foreign lock before release #when landing #then leave the real index untouched", async () => {
  // given
  const { run, disk, index, lock, marker } = await setup(false, "add")
  const before = readFileSync(index)
  // when
  await run({
    afterPublicationWrite() {
      if (!existsSync(lock + ".saved") && disk(b).includes("Extra.")) {
        renameSync(lock, lock + ".saved")
        writeFileSync(lock, "foreign")
      }
    },
  })
  // then
  expect(readFileSync(lock, "utf8")).toBe("foreign")
  expect(readFileSync(index)).toEqual(before)
  expect(existsSync(marker)).toBe(true)
})
