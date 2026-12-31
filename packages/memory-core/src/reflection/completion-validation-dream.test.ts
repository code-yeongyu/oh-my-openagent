import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { dream, note, records, screen } from "./completion-dream.test-support"
import { cleanupLinkFixtures, LINK_TEST_TIMEOUT_MS, read } from "./completion-links.test-support"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

const OTHER = "notes/other.md"
/** The rest of a dream: an old note that gains a line, so something of the dream is left to land. */
const seed = { [OTHER]: note("An old line of another note.") }
const tidy = { [OTHER]: note("An old line of another note.\nA line the dream adds.") }

describe("a dream puts back every note that would lose text and lands the rest", () => {
  test("#given a note of 100 lines #when the dream replaces them by one #then the note stays as it was and the other change lands", async () => {
    const before = { "reference/ledger.md": note(records("ledger", 100).join("\n")), ...seed }
    const { putBack, changed } = await dream(before, { "reference/ledger.md": note("A short summary."), ...tidy })
    expect(putBack).toEqual(["reference/ledger.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given a note #when the dream deletes it #then the note comes back", async () => {
    const { putBack, changed } = await dream(
      { "notes/topic.md": note("Keep this topic."), ...seed },
      { "notes/topic.md": null, ...tidy },
    )
    expect(putBack).toEqual(["notes/topic.md"])
    expect(changed).toEqual([OTHER])
  })

  test.each([
    "system/rules.md",
    "people/partner.md",
    "reference/guide.md",
    "notes/facts/2025-01.md",
    "skills/build/SKILL.md",
    "TODO.md",
    "journal/2026/week-1.md",
  ])("#given a long note at %s #when the dream drops one line of it #then that note stays as it was", async (path) => {
    const lines = records("long", 40)
    const { putBack, result } = await dream(
      { [path]: note(lines.join("\n")), ...seed },
      { [path]: note(lines.slice(1).join("\n")), ...tidy },
    )
    expect(putBack).toEqual([path])
    expect(result.dropped).toEqual([{ path, reason: "the dream would lose 1 line" }])
  })

  test("#given a note of 60 lines that repeat eight sentences #when the dream cuts it to a stub #then the note stays as it was", async () => {
    const repeated = Array.from({ length: 60 }, (_, index) => `Repeated sentence ${index % 8}.`)
    const { putBack } = await dream(
      { "reference/log.md": note(repeated.join("\n")), ...seed },
      { "reference/log.md": note("Stub."), ...tidy },
    )
    expect(putBack).toEqual(["reference/log.md"])
  })

  test("#given a sentence #when the dream only rewords it #then its note stays as it was", async () => {
    const { putBack } = await dream(
      { "reference/guide.md": note("Run the tests before publishing."), ...seed },
      { "reference/guide.md": note("Always run the tests before you publish."), ...tidy },
    )
    expect(putBack).toEqual(["reference/guide.md"])
  })
})

describe("two losses a real model produced, with invented notes", () => {
  test("#given a card of dated requirements #when the dream leaves a pointer to a new summary without them #then the card stays and the summary is left out", async () => {
    const card = note(records("requirement", 40).join("\n"))
    const { putBack, changed } = await dream(
      { "system/human.md": card, "people/mira/observations.md": note(records("observation", 30).join("\n")), ...seed },
      {
        "system/human.md": note("Detailed, shop-specific constraints are in [[reference/human.md]]."),
        "reference/human.md": note("Mira keeps the stock lists; the exact requirements are in the history."),
        ...tidy,
      },
    )
    expect(putBack).toEqual(["reference/human.md", "system/human.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given 36 monthly notes #when the dream deletes them and writes an archive that only names them #then all 36 are back and the archive is left out", async () => {
    const month = (index: number) =>
      `notes/facts/${2023 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}.md`
    const fee = (index: number) => note(`Day 9: the return to the harbour shop cost ${index + 7}.00, without postage.`)
    const old = Array.from({ length: 36 }, (_, index) => month(index))
    const before = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [month(index), fee(index)]))
    const { result, putBack, tree } = await dream(before, {
      ...Object.fromEntries(old.map((path) => [path, null])),
      "ARCHIVE.md": note(
        ["Source files removed after archiving.", ...old.map((path) => `- ${path.slice(12, 19)} (${path})`)].join("\n"),
      ),
    })
    expect(result).toMatchObject({ status: "no_changes", changedPaths: [] })
    expect(putBack).toEqual(["ARCHIVE.md", ...old])
    for (const [path, text] of Object.entries(before)) expect(await read(tree.dir, path)).toBe(text)
  })
})

describe("a new note of a dream that had notes put back", () => {
  const lossy = { "reference/guide.md": note("Run the tests before publishing.") }
  const reworded = { "reference/guide.md": note("Always run the tests.") }

  test("#given it repeats no old line and no note links to it #then it is left out", async () => {
    const { putBack, changed } = await dream(
      { ...lossy, ...seed },
      { ...reworded, "reference/report.md": note("The guide was shortened and its details archived."), ...tidy },
    )
    expect(putBack).toEqual(["reference/guide.md", "reference/report.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given a note that stays links to it #then it stays", async () => {
    const { putBack, changed } = await dream(
      { ...lossy, ...seed },
      {
        ...reworded,
        "reference/report.md": note("What the last tidy-up looked at."),
        [OTHER]: note("An old line of another note.\nSee [[reference/report]]."),
      },
    )
    expect(putBack).toEqual(["reference/guide.md"])
    expect(changed).toEqual([OTHER, "reference/report.md"])
  })

  test("#given it holds a line of an old note #then it stays", async () => {
    const { putBack, changed } = await dream(
      { ...lossy, ...seed },
      { ...reworded, "reference/copy.md": note("A new heading.\nAn old line of another note.") },
    )
    expect(putBack).toEqual(["reference/guide.md"])
    expect(changed).toEqual(["reference/copy.md"])
  })

  test("#given no note was put back #then a new note with only new lines lands", async () => {
    const { putBack, changed } = await dream(lossy, { "reference/report.md": note("What the last tidy-up looked at.") })
    expect(putBack).toEqual([])
    expect(changed).toEqual(["reference/report.md"])
  })
})

describe("a dream that loses no text lands whole", () => {
  test("#given a line #when the dream moves it to another note #then nothing is put back", async () => {
    const { putBack, changed } = await dream(
      {
        "system/rules.md": note("Keep answers short.\nReview the release notes."),
        "reference/release.md": note("Release steps."),
      },
      {
        "system/rules.md": note("Keep answers short."),
        "reference/release.md": note("Release steps.\nReview the release notes."),
      },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["reference/release.md", "system/rules.md"])
  })

  test("#given the same line in two notes #when the dream removes one copy #then nothing is put back", async () => {
    const { putBack } = await dream(
      { "notes/a.md": note("Shared line.\nOnly in a."), "notes/b.md": note("Shared line.\nOnly in b.") },
      { "notes/a.md": note("Only in a.") },
    )
    expect(putBack).toEqual([])
  })

  test("#given two notes #when the dream exchanges their lines #then nothing is put back", async () => {
    const { putBack, tree } = await dream(
      { "notes/a.md": note("First of a.\nSecond of a."), "notes/b.md": note("First of b.\nSecond of b.") },
      { "notes/a.md": note("First of a.\nSecond of b."), "notes/b.md": note("First of b.\nSecond of a.") },
    )
    expect(putBack).toEqual([])
    expect(await read(tree.dir, "notes/a.md")).toBe(note("First of a.\nSecond of b."))
  })

  test("#given an expired note in system #when the dream moves it whole to reference #then nothing is put back", async () => {
    const expired = "---\ndescription: Launch week\nexpires: 2020-01-01\n---\n\nShip on Friday.\nFreeze on Thursday.\n"
    const { putBack, changed } = await dream(
      { "system/launch.md": expired },
      { "system/launch.md": null, "reference/launch.md": expired },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["reference/launch.md", "system/launch.md"])
  })

  test("#given an expired note #when the dream deletes it instead of moving it #then it comes back like any other note", async () => {
    const expired = "---\ndescription: Launch week\nexpires: 2020-01-01\n---\n\nShip on Friday.\n"
    const { putBack, changed } = await dream(
      { "system/launch.md": expired, ...seed },
      { "system/launch.md": null, ...tidy },
    )
    expect(putBack).toEqual(["system/launch.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given bullets, indentation, headings and link targets #when the dream changes only those #then nothing is put back", async () => {
    const { putBack } = await screen(
      {
        "reference/guide.md": note(
          "## Steps\n- Run the build\n    - Check [[reference/old]] first\n* See [the list](old.md)",
        ),
        "reference/old.md": note("The old list."),
      },
      {
        "reference/guide.md":
          "---\ndescription: The release guide\n---\n\n# Steps\n\n1. Run the build\n  - Check [[reference/new]] first\n- See [the list](new.md)\n",
        "reference/old.md": null,
        "reference/new.md": note("The old list."),
      },
    )
    expect(putBack).toEqual([])
  })

  test("#given a dream in two commits #when the first loses a line and the second brings it back #then nothing is put back", async () => {
    const before = { "notes/a.md": note("Keep one.\nKeep two.") }
    const { putBack, changed } = await dream(
      before,
      { "notes/a.md": note("Keep one.") },
      { "notes/a.md": note("Keep one.\nKeep two.\nKeep three.") },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["notes/a.md"])
  })
})

describe("a note that is put back takes the notes that depended on its new text with it", () => {
  test("#given moves from a to b to c #when c would lose its own line #then all three stay as they were", async () => {
    const before = {
      "notes/a.md": note("Line of a."),
      "notes/b.md": note("Line of b."),
      "notes/c.md": note("Line of c."),
    }
    const { putBack, changed } = await dream(
      { ...before, ...seed },
      { "notes/a.md": note("New in a."), "notes/b.md": note("Line of a."), "notes/c.md": note("Line of b."), ...tidy },
    )
    expect(putBack).toEqual(["notes/a.md", "notes/b.md", "notes/c.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given a line moved into a note that is put back for its own loss #then the source of the move is put back too", async () => {
    const { putBack } = await dream(
      {
        "system/rules.md": note("Keep answers short.\nReview the release notes."),
        "reference/release.md": note("Release steps."),
      },
      { "system/rules.md": note("Keep answers short."), "reference/release.md": note("Review the release notes.") },
    )
    expect(putBack).toEqual(["reference/release.md", "system/rules.md"])
  })

  test("#given a line moved into a new note #when its old note also loses another line #then the old note comes back and the new note stays", async () => {
    const { putBack, changed, tree } = await dream(
      { "system/rules.md": note("Keep answers short.\nReview the release notes.\nAsk before sending.") },
      { "system/rules.md": note("Keep answers short."), "reference/release.md": note("Review the release notes.") },
    )
    expect(putBack).toEqual(["system/rules.md"])
    expect(changed).toEqual(["reference/release.md"])
    expect(await read(tree.dir, "reference/release.md")).toBe(note("Review the release notes."))
  })

  test("#given every changed note would lose text #when checked #then nothing changes and the notes are listed", async () => {
    const { result, putBack } = await dream(
      { "notes/a.md": note("Line of a."), "notes/b.md": note("Line of b.") },
      { "notes/a.md": note("Other a."), "notes/b.md": null },
    )
    expect(result).toMatchObject({ status: "no_changes", changedPaths: [] })
    expect(putBack).toEqual(["notes/a.md", "notes/b.md"])
  })
})

describe("the rules kept from the fuller check", () => {
  test("#given a card line #when the dream moves it to another person's card #then the card stays as it was", async () => {
    const { putBack } = await dream(
      {
        "people/ann/card.md": note("ATTRIBUTE: prefers short mail."),
        "people/bo/card.md": note("ATTRIBUTE: works late."),
      },
      {
        "people/ann/card.md": note("ATTRIBUTE: is on leave."),
        "people/bo/card.md": note("ATTRIBUTE: works late.\nATTRIBUTE: prefers short mail."),
      },
    )
    expect(putBack).toEqual(["people/ann/card.md"])
  })

  test("#given a persona line #when the dream moves it to a reference note #then the persona stays as it was", async () => {
    const { putBack, changed } = await dream(
      { "system/persona.md": note("Keep answers concise.\nReview the tests.") },
      { "system/persona.md": note("Review the tests."), "reference/style.md": note("Keep answers concise.") },
    )
    expect(putBack).toEqual(["system/persona.md"])
    expect(changed).toEqual(["reference/style.md"])
  })

  test.each([" | ", " · ", "\n- "])(
    "#given notes with instructions #when the dream leaves two that only link to each other, separated by %j #then those two stay as they were",
    async (separator) => {
      const { putBack, changed } = await dream(
        {
          "reference/a.md": note("Instruction of a."),
          "reference/b.md": note("Instruction of b."),
          "reference/d.md": note("Instruction of d."),
        },
        {
          "reference/a.md": note(`[[reference/b]]${separator}[[reference/absent]]`),
          "reference/b.md": note("[[reference/a]]"),
          "reference/c.md": note("Instruction of a.\nInstruction of b.\nInstruction of d."),
          "reference/d.md": note("[[reference/c]]"),
        },
      )
      expect(putBack).toEqual(["reference/a.md", "reference/b.md"])
      expect(changed).toEqual(["reference/c.md", "reference/d.md"])
    },
  )

  test.each([
    ["a fenced block", "```bash\nset -e\n[[ $TARGET != production ]]\ndeploy\n```", "```bash\nset -e\ndeploy\n```"],
    [
      "an indented block",
      "Run:\n\n    set -e\n    [[ $TARGET != production ]]\n    deploy",
      "Run:\n\n    set -e\n    deploy",
    ],
    ["inline code", "Guard with `[[ $TARGET != production ]]` first.", "Guard with `` first."],
  ])(
    "#given a shell test in %s #when the dream removes only that test #then the note stays as it was",
    async (_, before, after) => {
      const { putBack } = await dream(
        { "system/steps.md": note(before), ...seed },
        { "system/steps.md": note(after), ...tidy },
      )
      expect(putBack).toEqual(["system/steps.md"])
    },
  )
})
