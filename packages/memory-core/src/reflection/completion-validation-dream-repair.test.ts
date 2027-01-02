import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import type { GitExec } from "../git"
import { applyEdits, dream, note, records, screen } from "./completion-dream.test-support"
import { cleanupLinkFixtures, git, LINK_TEST_TIMEOUT_MS, linkFixture, PEM } from "./completion-links.test-support"
import { pathsOutsideTarget, validateCompletion, type CompletionValidation } from "./completion-validation"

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

function subcommand(argv: readonly string[]): string {
  let index = 0
  while (argv[index] === "-c") index += 2
  return argv[index] ?? ""
}
const WRITES_SNAPSHOT = new Set("read-tree update-index write-tree hash-object commit-tree".split(" "))
const endsARepair = (argv: readonly string[]): boolean => subcommand(argv) === "update-index"
const droppedPaths = (result: CompletionValidation): string[] =>
  ("dropped" in result ? (result.dropped ?? []) : []).map((entry) => entry.path).sort()

/** A process that dies right after its Nth call that `counts`: every later git call fails, and the files stay as they are. */
function stopAfter(exec: GitExec, counts: (argv: readonly string[]) => boolean, limit: number) {
  let seen = 0
  let died = false
  const dying: GitExec = {
    run: async (argv, options) => {
      died ||= seen >= limit
      if (died) throw new Error("stopped")
      const result = await exec.run(argv, options)
      if (counts(argv)) seen += 1
      return result
    },
  }
  return { exec: dying, died: () => died }
}

describe("the repair of a dream always ends with a whole result", () => {
  test("#given a refused header, a loss and a rename the old index links to #when checked #then one result keeps every sentence and every link", async () => {
    const { saved, putBack, changed } = await dream(before, edits)
    expect(putBack).toEqual([CARD, GUIDE, INDEX, RULES])
    expect(changed).toEqual(["notes/other.md", HANDBOOK])
    expect(await saved(GUIDE)).toBe(guide)
  })

  test("#given that dream in two commits with a key in a note #when checked #then the rounds suffice and the result is still whole", async () => {
    const { putBack, changed } = await dream(before, { "notes/key.md": note(PEM) }, edits)
    expect(putBack).toEqual(["notes/key.md", CARD, GUIDE, INDEX, RULES])
    expect(changed).toEqual(["notes/other.md", HANDBOOK])
  })

  test("#given a check that cannot finish its repairs #when it gives up #then it accepts nothing instead of a half result", async () => {
    const tree = await linkFixture(before)
    await applyEdits(tree.dir, edits)
    const proposal = await git(tree.dir, "rev-parse", "HEAD^{tree}")
    // Simulate an index that never records the repair.
    const neverRepaired: GitExec = {
      run: (argv, options) => {
        return tree.exec.run(argv[0] === "write-tree" ? ["rev-parse", proposal] : argv, options)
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
    for (const repairs of [1, 2]) {
      const { exec } = stopAfter(tree.exec, endsARepair, repairs)
      const stopped = await validateCompletion(tree, tree.baseSha, exec, { kind: "dream" })
      expect(stopped).toMatchObject({ status: "failed", detail: "stopped" })
    }
    const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
    expect(result.status).toBe("valid")
    if (result.status !== "valid") throw new Error(JSON.stringify(result))
    expect(await git(tree.dir, "show", result.tipSha + ":" + RULES)).toBe(before[RULES].trim())
    expect(droppedPaths(result)).toEqual([CARD, GUIDE, INDEX, RULES])
    const whole = await dream(before, edits)
    expect(await git(tree.dir, "rev-parse", result.tipSha + "^{tree}")).toBe(
      await git(whole.tree.dir, "rev-parse", whole.result.tipSha + "^{tree}"),
    )
  })

  test("#given a dream that deletes a fact note for an archive that only names it #when the check dies after any step of its repair and the run is recovered #then the result is that of an undisturbed check", async () => {
    const fact = "notes/facts/2023-01.md"
    const notes = { [fact]: note("Day 9: the return to the harbour shop cost 7.00, without postage.") }
    const proposal = { [fact]: null, "ARCHIVE.md": note("- 2023-01 (notes/facts/2023-01.md)") }
    expect((await dream(notes, proposal)).putBack).toEqual(["ARCHIVE.md", fact])

    for (let steps = 1; ; steps += 1) {
      const tree = await linkFixture(notes)
      await applyEdits(tree.dir, proposal)
      const dying = stopAfter(tree.exec, (argv) => WRITES_SNAPSHOT.has(subcommand(argv)), steps)
      await validateCompletion(tree, tree.baseSha, dying.exec, { kind: "dream" })
      if (!dying.died()) break
      expect(await git(tree.dir, "status", "--porcelain")).toBe("")
      const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })

      expect({ steps, status: result.status, dropped: droppedPaths(result) }).toEqual({
        steps,
        status: "no_changes",
        dropped: ["ARCHIVE.md", fact],
      })
      if (result.status !== "no_changes") throw new Error(JSON.stringify(result))
      expect(await git(tree.dir, "show", result.tipSha + ":" + fact)).toBe(notes[fact].trim())
      expect(await git(tree.dir, "ls-tree", result.tipSha, "--", "ARCHIVE.md")).toBe("")
    }
  })
})

describe("renamed notes and the links to them", () => {
  test("#given a rename that drops one line #when checked #then the old note comes back, the new one stays, and the link stays on the old note", async () => {
    const steps = records("step", 6)
    const { saved, putBack, changed } = await screen(
      { [GUIDE]: note(steps.join("\n")), "notes/user.md": note("Read [[reference/guide]] before a release.") },
      {
        [GUIDE]: null,
        [HANDBOOK]: note(steps.slice(1).join("\n")),
        "notes/user.md": note("Read [[reference/handbook]] before a release."),
      },
    )
    expect(putBack).toEqual(["notes/user.md", GUIDE])
    expect(changed).toEqual([HANDBOOK])
    expect(await saved(HANDBOOK)).toBe(note(steps.slice(1).join("\n")))
  })

  test("#given a note that is put back with a link to a note the dream renamed #when checked #then the old destination stays", async () => {
    const { saved, putBack } = await dream(
      { [GUIDE]: guide, [INDEX]: index },
      { [GUIDE]: null, [HANDBOOK]: guide, [INDEX]: edits[INDEX] },
    )
    expect(putBack).toEqual([GUIDE, INDEX])
    expect(await saved(GUIDE)).toBe(guide)
    expect(await saved(HANDBOOK)).toBe(guide)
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
      const { saved, result, putBack } = await screen(
        { [GUIDE]: guide, [path]: text },
        { [GUIDE]: null, [HANDBOOK]: guide },
      )
      expect(await saved(path)).toBe(text)
      expect(await saved(GUIDE)).toBe(guide)
      expect(putBack).toEqual([GUIDE])
      expect(result.changedPaths).toEqual([HANDBOOK])
    },
  )

  test("#given a dream aimed at one new note #when it moves an unrelated note there #then the path that went away is in its changed paths", async () => {
    const { result } = await screen({ "system/base.md": guide }, { "system/base.md": null, "reference/new.md": guide })
    expect(pathsOutsideTarget(result, ["reference/new.md"])).toEqual(["system/base.md"])
  })
})
