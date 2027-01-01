import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { validateCompletion } from "./completion-validation"
import { dream, note, records, screen } from "./completion-dream.test-support"
import { cleanupLinkFixtures, LINK_TEST_TIMEOUT_MS, read } from "./completion-links.test-support"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

const OTHER = "notes/other.md"
const NOTE = "notes/topic.md"
/** The rest of a dream: an old note that gains a line, so something of the dream is left to land. */
const seed = { [OTHER]: note("An old line of another note.") }
const tidy = { [OTHER]: note("An old line of another note.\nA line the dream adds.") }

const rewrite = (before: string, after: string) =>
  dream({ [NOTE]: note(before), ...seed }, { [NOTE]: note(after), ...tidy })

describe("a dream puts back every note that would lose text and lands the rest", () => {
  test("#given a note of 100 lines #when the dream replaces them by one #then the note stays as it was and the other change lands", async () => {
    const before = { "reference/ledger.md": note(records("ledger", 100).join("\n")), ...seed }
    const { putBack, changed } = await dream(before, { "reference/ledger.md": note("A short summary."), ...tidy })
    expect(putBack).toEqual(["reference/ledger.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given a note #when the dream deletes it #then the note comes back", async () => {
    const { putBack, changed } = await dream({ [NOTE]: note("Keep this topic."), ...seed }, { [NOTE]: null, ...tidy })
    expect(putBack).toEqual([NOTE])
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
})

describe("lines are compared as written", () => {
  test.each([
    [
      "the target of a link",
      "Ask [[people/mira]] before changing prices.",
      "Ask [[people/jon]] before changing prices.",
    ],
    ["a link taken out", "Ask [[people/mira]] before changing prices.", "Ask before changing prices."],
    ["a link erased from a sentence", "Allergic to [[penicillin]] since 2019.", "Allergic to since 2019."],
    ["the address of a link", "See the [ticket](www.rail.example/r/8841).", "See the ticket."],
    ["the number a line starts with", "15. Mai Zahnarzt", "16. Mai Zahnarzt"],
    ["upper and lower case", "Locker code: aB3x", "Locker code: ab3x"],
    ["a word", "Run the tests before publishing.", "Always run the tests before you publish."],
    ["the bullet sign", "- Buy milk", "* Buy milk"],
    ["the level of a heading", "## Steps\nBuild first.", "# Steps\nBuild first."],
    ["the numbers of a list", "1. Build\n2. Publish", "1. Check\n2. Build\n3. Publish"],
    ["spaces inside code", "```\nkey:  value\n```", "```\nkey: value\n```"],
  ])("#given a line #when the dream changes %s #then its note stays as it was", async (_, before, after) => {
    const { putBack, changed } = await rewrite(before, after)
    expect(putBack).toEqual([NOTE])
    expect(changed).toEqual([OTHER])
  })

  test.each([
    ["a dated line beside a later one", "3. Mai Zahnarzt\n17. Mai Zahnarzt", "17. Mai Zahnarzt"],
    [
      "a line of an earlier year",
      "2025. 3. 5. 월세 70만원 납부\n2026. 3. 5. 월세 70만원 납부",
      "2026. 3. 5. 월세 70만원 납부",
    ],
    ["a line that is only a number", "Count of the till:\n412.", "Count of the till:"],
    ["a one-line code fence", "Deploy with:\n```npm run deploy -- --region eu-3```", "Deploy with:"],
    [
      "a shell test in a fenced block",
      "```bash\nset -e\n[[ $TARGET != production ]]\ndeploy\n```",
      "```bash\nset -e\ndeploy\n```",
    ],
    ["a shell test in an indented block", "Run:\n\n    set -e\n    [[ $TARGET != production ]]", "Run:\n\n    set -e"],
    ["a shell test in inline code", "Guard with `[[ $TARGET != production ]]` first.", "Guard with `` first."],
    ["one of two equal lines under two headings", "## Mon\nTake 5 mg\n## Tue\nTake 5 mg", "## Mon\nTake 5 mg\n## Tue"],
    [
      "a rule between two sections",
      "Keep the receipts.\n---\nAsk before paying.",
      "Keep the receipts.\nAsk before paying.",
    ],
  ])("#given a note #when the dream removes %s #then the note stays as it was", async (_, before, after) => {
    const { putBack, changed } = await rewrite(before, after)
    expect(putBack).toEqual([NOTE])
    expect(changed).toEqual([OTHER])
  })

  test("#given the same owner line in two notes with different people #when the dream deletes one #then that note stays as it was", async () => {
    const { putBack } = await dream(
      {
        "shop.md": note("Opens at nine.\n- Owner: [[people/mira]]"),
        "site.md": note("- Owner: [[people/jon]]"),
        ...seed,
      },
      { "shop.md": note("Opens at nine."), ...tidy },
    )
    expect(putBack).toEqual(["shop.md"])
  })

  test("#given the same line in two unrelated notes #when the dream removes one copy #then that note stays as it was", async () => {
    const { putBack, changed } = await dream(
      { "notes/a.md": note("Take 5 mg\nOnly in a."), "notes/b.md": note("Take 5 mg\nOnly in b."), ...seed },
      { "notes/a.md": note("Only in a."), ...tidy },
    )
    expect(putBack).toEqual(["notes/a.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given indentation, runs of spaces and a link to a note the dream renames #when only those change #then nothing is put back", async () => {
    const list = records("old list", 6).join("\n")
    const { putBack, changed, tree } = await screen(
      {
        "reference/guide.md": note(
          "## Steps\n- Run  the   build\n    - Check [[reference/old]] first\n* See [the list](old.md#top)",
        ),
        "reference/old.md": note(list),
      },
      {
        "reference/guide.md": note(
          "## Steps\n\n  - Run the build\n- Check [[reference/new]] first\n* See [the list](new.md#top)",
        ),
        "reference/old.md": null,
        "reference/new.md": note(list),
      },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["reference/guide.md", "reference/new.md", "reference/old.md"])
    expect(await read(tree.dir, "reference/guide.md")).toContain("Check [[reference/new]] first")
  })

  test("#given a link to a note the dream did not move #when the dream points it at another note #then its note stays as it was", async () => {
    const { putBack } = await dream(
      {
        [NOTE]: note("Check [[reference/old]] first."),
        "reference/old.md": note("Old."),
        "reference/new.md": note("New."),
      },
      { [NOTE]: note("Check [[reference/new]] first.") },
    )
    expect(putBack).toEqual([NOTE])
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
  const lossy = { "reference/guide.md": note("Run the tests before publishing.\n---") }
  const reworded = { "reference/guide.md": note("Always run the tests.\n---") }

  test.each([
    ["no old line", "The guide was shortened and its details archived."],
    ["only a rule that old notes have too", "The guide was shortened.\n---"],
  ])("#given it repeats %s and no note links to it #then it is left out", async (_, body) => {
    const { putBack, changed } = await dream(
      { ...lossy, ...seed },
      { ...reworded, "reference/report.md": note(body), ...tidy },
    )
    expect(putBack).toEqual(["reference/guide.md", "reference/report.md"])
    expect(changed).toEqual([OTHER])
  })

  test("#given two new notes that only link to each other #then both are left out", async () => {
    const { putBack, changed } = await dream(
      { ...lossy, ...seed },
      {
        ...reworded,
        "reference/report.md": note("What was archived is in [[reference/index]]."),
        "reference/index.md": note("The report is [[reference/report]]."),
        ...tidy,
      },
    )
    expect(putBack).toEqual(["reference/guide.md", "reference/index.md", "reference/report.md"])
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

  test("#given two notes #when the dream exchanges their lines #then nothing is put back", async () => {
    const { putBack, tree } = await dream(
      { "notes/a.md": note("First of a.\nSecond of a."), "notes/b.md": note("First of b.\nSecond of b.") },
      { "notes/a.md": note("First of a.\nSecond of b."), "notes/b.md": note("First of b.\nSecond of a.") },
    )
    expect(putBack).toEqual([])
    expect(await read(tree.dir, "notes/a.md")).toBe(note("First of a.\nSecond of b."))
  })

  test("#given two notes that share a line #when the dream merges them into one with every line, the shared one twice #then nothing is put back", async () => {
    const { putBack, changed } = await dream(
      { "notes/a.md": note("Take 5 mg\nOnly in a."), "notes/b.md": note("Take 5 mg\nOnly in b.") },
      {
        "notes/a.md": null,
        "notes/b.md": null,
        "notes/doses.md": note("Take 5 mg\nOnly in a.\nTake 5 mg\nOnly in b."),
      },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["notes/a.md", "notes/b.md", "notes/doses.md"])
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

  test("#given two notes #when the dream leaves them as pointers to each other and moves their text to a third #then every line still stands and nothing is put back", async () => {
    const { putBack, changed } = await dream(
      { "reference/a.md": note("Instruction of a."), "reference/b.md": note("Instruction of b.") },
      {
        "reference/a.md": note("Instruction of a.\n[[reference/b]] | [[reference/absent]]"),
        "reference/b.md": note("[[reference/a]]"),
        "reference/c.md": note("Instruction of b."),
      },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual(["reference/a.md", "reference/b.md", "reference/c.md"])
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

describe("what only adds to the rule", () => {
  test.each([
    ["two cards", ["people/ann/card.md", "people/bo/card.md"], [], ["people/ann/card.md"]],
    [
      "three cards",
      ["people/ann/card.md", "people/bo/card.md", "people/cy/card.md"],
      [],
      ["people/ann/card.md", "people/bo/card.md"],
    ],
    ["one retained card", ["people/ann/card.md", "people/bo/card.md"], ["people/ann/card.md"], []],
    ["a soul file and a card", ["people/ann/card.md", "system/persona.md"], [], ["system/persona.md"]],
  ])(
    "#given %s share a reminder #when moved into one shared copy #then only the needed originals return",
    async (_, paths: string[], retained: string[], restored: string[]) => {
      const reminder = "INSTRUCTION: ask before sending mail."
      const before = Object.fromEntries(paths.map((path) => [path, note(`Note at ${path}.\n${reminder}`)]))
      const proposed = Object.fromEntries(
        paths.filter((path) => !retained.includes(path)).map((path) => [path, note(`Note at ${path}.`)]),
      )
      const { tree, result, putBack, changed } = await dream(before, {
        ...proposed,
        "system/base.md": note(reminder),
      })
      expect(putBack).toEqual(restored)
      expect(changed).toEqual(
        [...paths.filter((path) => !retained.includes(path) && !restored.includes(path)), "system/base.md"].sort(),
      )
      expect(await read(tree.dir, "system/base.md")).toBe(note(reminder))
      expect(await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })).toEqual(result)
    },
  )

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

  test("#given a card line #when the dream moves it to a note of nobody #then nothing is put back", async () => {
    const { putBack } = await dream(
      { "people/ann/card.md": note("ATTRIBUTE: prefers short mail.\nATTRIBUTE: works late.") },
      {
        "people/ann/card.md": note("ATTRIBUTE: works late."),
        "reference/mail.md": note("ATTRIBUTE: prefers short mail."),
      },
    )
    expect(putBack).toEqual([])
  })

  test("#given a persona line #when the dream moves it to a reference note #then the persona stays as it was", async () => {
    const { putBack, changed } = await dream(
      { "system/persona.md": note("Keep answers concise.\nReview the tests.") },
      { "system/persona.md": note("Review the tests."), "reference/style.md": note("Keep answers concise.") },
    )
    expect(putBack).toEqual(["system/persona.md"])
    expect(changed).toEqual(["reference/style.md"])
  })
})

describe("a sample line that shows the shape of an entry", () => {
  const sample = '- [YYYY-MM-DD] cond: <when> | reaction: "<their words>" | next: <what you will check>'
  const entry = '- [2026-12-30] cond: a late change | reaction: "ask first" | next: ask before the next one'
  const path = "system/self-aware.md"

  test("#given a note with a sample line #when the dream adds its entry below #then the note lands", async () => {
    const { putBack, changed } = await dream(
      { [path]: note(`How you look from outside.\n\n${sample}`) },
      { [path]: note(`How you look from outside.\n\n${sample}\n${entry}`) },
    )
    expect(putBack).toEqual([])
    expect(changed).toEqual([path])
  })

  test("#given a note with a sample line #when the dream writes its entry in place of it #then the note stays as it was", async () => {
    const { putBack } = await dream(
      { [path]: note(`How you look from outside.\n\n${sample}`), ...seed },
      { [path]: note(`How you look from outside.\n\n${entry}`), ...tidy },
    )
    expect(putBack).toEqual([path])
  })
})
