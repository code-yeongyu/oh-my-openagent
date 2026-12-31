import { describe, expect, test } from "bun:test"

import { agreementId, parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { describeAgreementsToolViolation } from "./guard"
import { agreementItemsOf, knownAgreementsOf, renderAgreementsFile } from "./ledger-file"
import { renderAgreementsSection } from "./render"

describe("agreement ids and the ledger line format (storage contract)", () => {
  test("#given the same lesson with NFKC, case, whitespace and trailing punctuation variants #when ids are minted #then they are one id", () => {
    // given
    const variants = [
      "Never filter the message monitor output.",
      "never  filter the MESSAGE monitor output",
      "Never filter the message monitor output!!",
      "Ｎever filter the message monitor output",
    ]

    // when
    const ids = new Set(variants.map(agreementId))

    // then
    expect(ids.size).toBe(1)
    expect([...ids][0]).toMatch(/^[0-9a-f]{10}$/)
  })

  test("#given a canonical ledger #when parsed and serialized #then the bytes round-trip and human items sort first", () => {
    // given
    const body = [
      "- [global] Never filter the message monitor output. <!-- id: 3f9a1c0b2e; by: human; n: 3; since: 2026-10-14; last: 2026-10-21; status: needs-human -->",
      "- [project] Run bun test before claiming done. <!-- id: 7b1d000000; by: agent; n: 1; since: 2026-10-20; last: 2026-10-20; status: active -->",
    ].join("\n")

    // when
    const parsed = parseAgreementsLedger(body)

    // then
    expect(parsed.diagnostics).toEqual([])
    expect(serializeAgreementsLedger([...parsed.items].reverse())).toBe(body)
  })

  test("#given a bare line the agent appended and a malformed line #when parsed #then the bare line gets agent defaults and the malformed one is a diagnostic", () => {
    // given
    const body = "- [global] Ask before force-pushing\nnot a ledger line\n"

    // when
    const parsed = parseAgreementsLedger(body)

    // then
    expect(parsed.items).toEqual([
      {
        id: agreementId("Ask before force-pushing"),
        scope: "global",
        by: "agent",
        text: "Ask before force-pushing",
        n: 0,
        status: "active",
      },
    ])
    expect(parsed.diagnostics).toHaveLength(1)
  })

  test("#given a ledger with a line the parser cannot read #when the file is rendered after a mutation #then that line is kept verbatim", () => {
    // given
    const existing =
      "---\ndescription: Agreements\n---\n\n- [global] Ask before force-pushing\nhand-written note the person typed\n"

    // when
    const rendered = renderAgreementsFile(
      existing,
      agreementItemsOf(existing).map((item) => ({ ...item, n: 1 })),
    )

    // then
    expect(rendered).toContain("\nhand-written note the person typed\n")
    expect(agreementItemsOf(rendered)[0]?.n).toBe(1)
  })
})

test("#given an older writer appended an unrecognized retirement after a duplicate #when saving again #then the later human rule keeps the combined history", () => {
  // given
  const id = "06effcd36f"
  const body = [
    "- [global] Keep signed releases <!-- id: " + id + "; by: human; n: 0; since: 2026-12-30; status: active -->",
    "- [global] Keep signed releases <!-- id: " +
      id +
      "; by: agent; n: 1; since: 2026-12-12; last: 2026-12-12; status: retired -->",
  ].join("\n")
  // when
  const parsed = parseAgreementsLedger(body)
  // then
  expect(parsed.items).toEqual([
    {
      id,
      scope: "global",
      text: "Keep signed releases",
      by: "human",
      n: 1,
      since: "2026-12-12",
      last: "2026-12-12",
      at: "2026-12-30T00:00:00.000Z",
      status: "active",
    },
  ])
  const serialized = serializeAgreementsLedger(parsed.items, parsed.unparsed)
  expect(serialized.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1)
  expect(parseAgreementsLedger(serialized)).toEqual({
    items: parsed.items,
    diagnostics: [],
    unparsed: [],
    receipts: [],
  })
})

test("a restored rule reaches the prompt and extractor as plain text while its stored wording stays intact", () => {
  // given
  const text = "배포 전 \u001b[32m확인\u001b[0m\u202e"
  const body = `- [project] ${text} <!-- by: human; n: 1; status: active -->`
  const { items } = parseAgreementsLedger(body)
  // when
  const prompt = renderAgreementsSection(body)
  const known = knownAgreementsOf(items)
  // then
  expect(prompt).toContain("배포 전 확인")
  expect(prompt).not.toMatch(/[\u001b\u202e]/)
  expect(known[0]?.text).toBe("배포 전 확인")
  expect(serializeAgreementsLedger(items)).toContain(text)
})

test.each(["", "unknown", "2026-02-30T12:00:00Z"])("an unreadable at value (%s) preserves the rule", (at) => {
  // given
  const text = "Check release artifacts"
  const body = `- [global] ${text} <!-- by: human; n: 2; since: 2026-01-01; at: ${at}; status: active -->`
  // when
  const parsed = parseAgreementsLedger(body)
  const written = renderAgreementsFile(undefined, parsed.items)
  // then
  expect(parsed.unparsed).toEqual([])
  expect(parsed.items).toMatchObject([{ text, by: "human", n: 2, since: "2026-01-01", status: "active" }])
  expect(parsed.items[0]?.at).toBeUndefined()
  expect(renderAgreementsSection(body)).toContain(text)
  expect(agreementItemsOf(written)).toEqual(parsed.items)
})

test("the newest drop filters decisions before joining and lets a same-day legacy add through", () => {
  // given
  const row =
    "- [global] Keep logs <!-- id: 0123456789; by: human; n: 4; since: 2026-01-01; last: 2026-01-06; at: 2026-01-04T12:00:00Z -->"
  const drop = "<!-- agreement-dropped: 0123456789 2026-01-04T12:00:00Z -->"
  const old = drop.replace("01-04", "01-02")
  const fresh = "- [project] Keep logs <!-- id: 0123456789; since: 2026-01-04 -->"
  // when
  const content = "---\ndescription: Agreements\n---\n" + [row, drop, old, fresh].join("\n") + "\n"
  const saved = renderAgreementsFile(content, agreementItemsOf(content))
  // then
  expect(agreementItemsOf(saved)).toMatchObject([{ scope: "project", n: 0 }])
  expect(saved).toContain(drop)
  expect(saved).not.toContain(old)
  expect(parseAgreementsLedger(row + "\n" + drop).items).toEqual([])
  expect(parseAgreementsLedger(fresh.replace("01-04", "01-03") + "\n" + drop).items).toEqual([])
  expect(parseAgreementsLedger(drop).diagnostics).toEqual([])
  const counted = fresh.replace("since:", "n: 2; since:")
  const concurrent = content + counted + "\n"
  expect(agreementItemsOf(renderAgreementsFile(concurrent, agreementItemsOf(concurrent)))).toMatchObject([{ n: 2 }])
  const stale = parseAgreementsLedger(row).items
  const empty = "---\ndescription: Agreements\n---\n" + drop + "\n"
  expect(agreementItemsOf(renderAgreementsFile(empty, stale))).toEqual([])
})

test.each(["at: 2030-01-01T00:00:00Z", "ack: 2030-01-01T00:00:00Z", "n: 100", "last: 2030-01-01"])(
  "tools cannot write %s on an existing or new rule",
  (field) => {
    // given
    const header = "---\ndescription: Agreements\n---\n"
    const row = "- [global] Check logs <!-- id: 0123456789; by: agent; n: 0 -->\n"
    // when
    const forged = header + row.replace("n: 0", field)
    // then
    expect(describeAgreementsToolViolation(header + row, forged)).toBeDefined()
    expect(describeAgreementsToolViolation(header, forged)).toBeDefined()
  },
)

test("tools cannot remove a drop line by editing or deleting the file", () => {
  // given
  const header = "---\ndescription: Agreements\n---\n"
  const dropped = header + "<!-- agreement-dropped: 0123456789 2026-03-04T00:00:00Z -->\n"
  // when / then
  expect(describeAgreementsToolViolation(dropped, header)).toBeDefined()
  expect(describeAgreementsToolViolation(dropped, undefined)).toBeDefined()
})
