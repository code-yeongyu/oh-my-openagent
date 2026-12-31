import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { GitExec } from "../git"
import { applyEdits, dream, note, screen } from "./completion-dream.test-support"
import { cleanupLinkFixtures, git, LINK_TEST_TIMEOUT_MS, linkFixture, PEM, read } from "./completion-links.test-support"
import { pathsOutsideTarget, validateCompletion } from "./completion-validation"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

const GUIDE = "reference/guide.md"
const HANDBOOK = "reference/handbook.md"
const INDEX = "reference/index.md"
const CARD = "people/ann/card.md"
const RULES = "system/rules.md"
const SENTENCE = "Review the release notes."
const twoKeys = (body: string): string => `---\ndescription: Card\ndescription: Again\n---\n\n${body}\n`
const guide = note("Build first.\nThen publish.")
const index = note("See [[reference/guide]] for the steps.\nThe index is kept by hand.")
const OTHER = "notes/other.md"
/** A move into a card whose new header is refused, a loss in the index, and a rename the old index links to. */
const before = {
  [RULES]: note(`Keep answers short.\n${SENTENCE}`),
  [CARD]: note("ATTRIBUTE: works late."),
  [GUIDE]: guide,
  [INDEX]: index,
  [OTHER]: note("An old line of another note."),
}
const edits = {
  [RULES]: note("Keep answers short."),
  [CARD]: twoKeys(`ATTRIBUTE: works late.\n${SENTENCE}`),
  [GUIDE]: null,
  [HANDBOOK]: guide,
  [INDEX]: note("See [[reference/handbook]] for the steps."),
  [OTHER]: note("An old line of another note.\nA useful tidy-up."),
}

/** A process that dies right after its Nth commit: every later git call fails, and the files stay as they are. */
function stopAfterCommits(exec: GitExec, count: number): GitExec {
  let commits = 0
  return {
    run: async (argv, options) => {
      if (commits >= count) throw new Error("stopped")
      const result = await exec.run(argv, options)
      if (argv.includes("commit")) commits += 1
      return result
    },
  }
}

describe("the repair of a dream always ends with a whole result", () => {
  test("#given a refused header, a loss and a rename the old index links to #when checked #then one result keeps every sentence and every link", async () => {
    const { tree, putBack, changed } = await dream(before, edits)
    expect(putBack).toEqual([CARD, GUIDE, INDEX, RULES])
    expect(changed).toEqual(["notes/other.md", HANDBOOK])
    expect(await read(tree.dir, GUIDE)).toBe(guide)
  })

  test("#given that dream in two commits with a key in a note #when checked #then the rounds suffice and the result is still whole", async () => {
    const { putBack, changed } = await dream(before, { "notes/key.md": note(PEM) }, edits)
    expect(putBack).toEqual(["notes/key.md", CARD, GUIDE, INDEX, RULES])
    expect(changed).toEqual(["notes/other.md", HANDBOOK])
  })

  test("#given a check that cannot finish its repairs #when it gives up #then it accepts nothing instead of a half result", async () => {
    const tree = await linkFixture(before)
    await applyEdits(tree.dir, edits)
    const head = await git(tree.dir, "rev-parse", "HEAD")
    const neverRepaired: GitExec = {
      run: async (argv, options) => {
        const result = await tree.exec.run(argv, options)
        if (argv.includes("commit")) await tree.exec.run(["reset", "-q", "--hard", head], options)
        return result
      },
    }
    const result = await validateCompletion(tree, tree.baseSha, neverRepaired, { kind: "dream" })
    expect(result.status).toBe("failed")
  })

  test("#given a checked dream #when the same run is checked again #then the result is the same", async () => {
    const { tree, result } = await dream(before, edits)
    expect(await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })).toEqual(result)
  })

  test("#given a move into a refused card #when the check stops after each repair and starts again #then the sentence still stands in its old note", async () => {
    const tree = await linkFixture(before)
    await applyEdits(tree.dir, edits)
    for (const stop of [1, 1]) {
      const stopped = await validateCompletion(tree, tree.baseSha, stopAfterCommits(tree.exec, stop), { kind: "dream" })
      expect(stopped).toMatchObject({ status: "failed", detail: "stopped" })
    }
    const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
    expect(result.status).toBe("valid")
    expect(await read(tree.dir, RULES)).toBe(before[RULES])
    expect((result.status === "valid" ? (result.dropped ?? []) : []).map((entry) => entry.path).sort()).toEqual([
      CARD,
      GUIDE,
      INDEX,
      RULES,
    ])
    const whole = await dream(before, edits)
    expect(await git(tree.dir, "rev-parse", "HEAD^{tree}")).toBe(await git(whole.tree.dir, "rev-parse", "HEAD^{tree}"))
  })
})

describe("renamed notes and the links to them", () => {
  test("#given a rename that drops one line #when checked #then the old note comes back, the new one stays, and the repointed link leads to it", async () => {
    const linking = { "notes/user.md": note("Read [[reference/guide]] before a release.") }
    const { tree, putBack, changed } = await screen(
      { [GUIDE]: guide, ...linking },
      {
        [GUIDE]: null,
        [HANDBOOK]: note("Build first."),
        "notes/user.md": note("Read [[reference/handbook]] before a release."),
      },
    )
    expect(putBack).toEqual([GUIDE])
    expect(changed).toEqual(["notes/user.md", HANDBOOK])
    expect(existsSync(join(tree.dir, HANDBOOK))).toBe(true)
  })

  test("#given a note that is put back with a link to a note the dream renamed #when checked #then the old destination stays", async () => {
    const { tree, putBack } = await dream(
      { [GUIDE]: guide, [INDEX]: index },
      { [GUIDE]: null, [HANDBOOK]: guide, [INDEX]: edits[INDEX] },
    )
    expect(putBack).toEqual([GUIDE, INDEX])
    expect(await read(tree.dir, GUIDE)).toBe(guide)
    expect(await read(tree.dir, HANDBOOK)).toBe(guide)
  })

  test.each([
    [
      "a read-only note",
      "reference/pinned.md",
      "---\ndescription: Pinned\nread_only: true\n---\n\nFollow [[reference/guide]].\n",
    ],
    ["the agreements ledger", "system/agreements.md", note("- Follow [[reference/guide]] before a release.")],
  ])(
    "#given %s that links to a note the dream renames #when checked #then it is not rewritten and its link still leads somewhere",
    async (_, path, text) => {
      const { tree, result, putBack } = await screen(
        { [GUIDE]: guide, [path]: text },
        { [GUIDE]: null, [HANDBOOK]: guide },
      )
      expect(await read(tree.dir, path)).toBe(text)
      expect(await read(tree.dir, GUIDE)).toBe(guide)
      expect(putBack).toEqual([GUIDE])
      expect(result.changedPaths).toEqual([HANDBOOK])
    },
  )

  test("#given a dream aimed at one new note #when it moves an unrelated note there #then the path that went away is in its changed paths", async () => {
    const { result } = await screen({ "system/base.md": guide }, { "system/base.md": null, "reference/new.md": guide })
    expect(pathsOutsideTarget(result, ["reference/new.md"])).toEqual(["system/base.md"])
  })
})
