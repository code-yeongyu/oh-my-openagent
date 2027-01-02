import { integrateValidatedReflection } from "./worktree-integration"
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { validateCompletion } from "./completion-validation"
import {
  LINK_TEST_TIMEOUT_MS,
  cleanupLinkFixtures,
  commitAll,
  git,
  linkFixture as fixture,
  note,
  put,
  read,
} from "./completion-links.test-support"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

describe("link repair keeps each link's original target (#12642)", () => {
  it("#given a moved note whose relative link also resolves from its new folder #when validated #then it keeps pointing at the original note", async () => {
    // given
    const worktree = await fixture({
      "a/x.md": note("X", "[the index](index.md)\n"),
      "a/index.md": note("A index", "a\n"),
      "b/index.md": note("B index", "b\n"),
    })
    await mkdir(join(worktree.dir, "b"), { recursive: true })
    await git(worktree.dir, "mv", "a/x.md", "b/x.md")
    await commitAll(worktree.dir, "chore(dream): move x")

    // when
    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    // then
    expect(result.status).toBe("valid")
    expect(await read(worktree.dir, "b/x.md")).toContain("[the index](../a/index.md)")
  })

  it("#given an archive entry that names only the ledger's file name #when a new note links to it #then the link points at the archive", async () => {
    // given
    const worktree = await fixture({
      "ARCHIVE.md": "# Archive\n",
      "notes/facts/2026-01.md": note("Explicit facts for 2026-01", "- [2026-01-02] Old fact.\n"),
    })
    await put(worktree.dir, "notes/user.md", note("User", "[[notes/facts/2026-01.md]]\n"))
    await git(worktree.dir, "rm", "-q", "notes/facts/2026-01.md")
    await put(worktree.dir, "ARCHIVE.md", "# Archive\n\n- 2026-01.md: one old fact.\n- [2026-01-02] Old fact.\n")
    await commitAll(worktree.dir, "chore(dream): archive January")

    // when
    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind: "dream" })

    // then
    expect(result.status).toBe("valid")
    if (result.status !== "valid") throw new Error("expected a calculated tip")
    const landed = await integrateValidatedReflection(worktree, {
      mode: "auto",
      runId: "run-1",
      summary: "archive",
      validated: result,
      withWriterLock: (op) => op(),
    })
    expect(landed.outcome).toBe("merged")
    expect(await read(worktree.parent.dir, "notes/user.md")).toContain(
      "[[ARCHIVE.md|notes/facts/2026-01.md (archived)]]",
    )
  })

  it("#given an archive entry naming a different extension of a deleted note #when validated #then the link becomes plain text", async () => {
    // given
    const worktree = await fixture({
      "ARCHIVE.md": "# Archive\n",
      "notes/secret.md": note("Secret", "forget me\n"),
      "notes/user.md": note("User", "[[notes/secret.md|that note]] and [[notes/secret.md|again]]\n"),
    })
    await git(worktree.dir, "rm", "-q", "notes/secret.md")
    await put(worktree.dir, "ARCHIVE.md", "# Archive\n\n- moved notes/secret.mdx and notes/secret.txt elsewhere.\n")
    await commitAll(worktree.dir, "chore(dream): forget the secret note")

    // when
    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    // then
    expect(result.status).toBe("valid")
    expect(await read(worktree.dir, "notes/user.md")).toContain("that note and again\n")
  })

  const january = "notes/facts/2023-01.md"
  const december = "notes/facts/2026-12.md"
  const common = "Keep the original paper receipt until the payment clears.\nSend the report to the office on Friday.\n"
  const paid = "The return cost $7 without postage.\n"
  const user = "notes/reader.md"

  for (const change of ["archive", "delete", "move"] as const) {
    it(`#given a January 2023 note and a similar December 2026 note #when Git reports a rename for the ${change} #then links follow the complete text`, async () => {
      const tree = await fixture({
        [january]: note("Monthly receipts", common + paid + paid),
        "ARCHIVE.md": "# Archive\n",
        "reference/details.md": note("Details", "Expenses\n"),
      })
      await git(tree.dir, "rm", "-q", january)
      const moved = change === "move"
      // One of the identical lines is missing in December unless the whole note moved.
      await put(tree.dir, december, note("Monthly receipts", common + paid + (moved ? paid : "") + "A new receipt.\n"))
      if (!moved) {
        const archive = change === "archive"
        const path = archive ? "ARCHIVE.md" : "reference/details.md"
        const title = archive ? "# Archive\n## " + january + "\n" : "Expenses\n"
        await put(tree.dir, path, note("Records", title + common + paid + paid))
      }
      await put(tree.dir, user, note("Reader", `[[${january}|January]]\n`))
      await commitAll(tree.dir, "Tidy the receipts")
      expect(await git(tree.dir, "diff", "-M", "--name-status", tree.baseSha, "HEAD")).toMatch(
        /R\d+\tnotes\/facts\/2023-01\.md\tnotes\/facts\/2026-12\.md/,
      )

      const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
      if (result.status !== "valid") throw new Error(JSON.stringify(result))
      const saved = await git(tree.dir, "show", result.tipSha + ":" + user)
      const link = moved
        ? `[[${december}|January]]`
        : change === "archive"
          ? "[[ARCHIVE.md|January (archived)]]"
          : "January"
      expect(saved).toBe(note("Reader", link).trim())
    })
  }

  it("#given a similar replacement in another directory #when the old body is incomplete #then the new note keeps its own relative links", async () => {
    const tree = await fixture({
      "a/january.md": note("Receipts", common + paid),
      "a/index.md": note("Old index", "A\n"),
      "b/index.md": note("New index", "B\n"),
    })
    await git(tree.dir, "rm", "-q", "a/january.md")
    const replacement = note("Receipts", common + "[Read this month](index.md)\n")
    await put(tree.dir, "b/december.md", replacement)
    await commitAll(tree.dir, "Replace January with December")
    expect(await git(tree.dir, "diff", "-M", "--name-status", tree.baseSha, "HEAD")).toMatch(/^R\d+/)

    const result = await validateCompletion(tree, tree.baseSha, tree.exec)
    expect(result.status).toBe("valid")
    expect(await read(tree.dir, "b/december.md")).toBe(replacement)
  })
})
