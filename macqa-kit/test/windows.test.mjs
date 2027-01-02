import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ROWS } from "../rows.mjs"
import { fakeMac, READY } from "./fake-mac.mjs"
import { kit, last } from "./run.mjs"

const SOURCE = process.env.MACQA_SOURCE
const CASES = ["as opened", "minimised", "hidden application", "a window that opens", "stage manager", "behind a full screen"]
const two = { ...READY, displays: ["1920x1080@1", "1440x900@2"] }
const verdicts = (row) => Object.fromEntries(row.cases.map(({ name, verdict }) => [name, verdict]))

test.skipIf(!SOURCE)("an engine that lists every window passes, and Stage Manager is as it was", async () => {
  using mac = fakeMac({}, SOURCE)
  await kit(mac, "run", "15", "--no-person")
  const row = last(mac, "15")
  expect(verdicts(row)).toEqual(Object.fromEntries(CASES.map((name) => [name, "PASS"])))
  expect(readFileSync(join(mac.root, "defaults"), "utf8").trim().split("\n").at(-1)).toStartWith("delete")
  expect(last(mac, "15-hand").verdict).toBe("NOT RUN")
}, 40_000)

test.skipIf(!SOURCE).each([["minimised", "minimised"], ["unflagged", "minimised"], ["hidden", "hidden application"], ["opening", "a window that opens"], ["stage", "stage manager"], ["full", "behind a full screen"], ["phantom", "as opened"]])(
  "a list that is wrong (%s) fails its case", async (fault, name) => {
    using mac = fakeMac({ fault }, SOURCE)
    await kit(mac, "run", "15", "--no-person")
    const row = last(mac, "15")
    expect(verdicts(row)[name]).toBe("FAIL")
    if (fault !== "phantom") expect(row.cases.filter(({ verdict }) => verdict === "FAIL")).toHaveLength(1)
  }, 40_000,
)

test.skipIf(!SOURCE)("a window that never changes, and a Stage Manager that stays off, prove nothing", async () => {
  using mac = fakeMac({ fault: "stuck" }, SOURCE)
  await kit(mac, "run", "15", "--no-person")
  expect(last(mac, "15").verdict).toBe("NOT RUN")
  using fixed = fakeMac({ stage: false, fixed: true }, SOURCE)
  await kit(fixed, "run", "15", "--no-person")
  expect(verdicts(last(fixed, "15"))["stage manager"]).toBe("NOT RUN")
}, 60_000)

test.skipIf(!SOURCE).each([[undefined, "PASS"], ["display", "FAIL"]])("a display that a person unplugs (%s)", async (fault, verdict) => {
  using mac = fakeMac({ desk: two, fault }, SOURCE)
  const { unplugged } = await import("../lib/window-list.mjs")
  const said = []
  const ctx = { bin: mac.bin, tools: mac.tools, build: { source: SOURCE }, say: (line) => {
    said.push(line)
    if (!line.includes("PERSON NEEDED")) return
    setTimeout(() => mac.set({ desk: READY }), 400)
    setTimeout(() => mac.set({ desk: two }), 1_600)
  } }
  const [one] = await unplugged(ctx)
  expect([one.verdict, said.length]).toEqual([verdict, 1])
}, 30_000)

test.skipIf(!SOURCE)("nobody at the cable, or one display, is no result", async () => {
  using mac = fakeMac({ desk: two }, SOURCE)
  const { unplugged } = await import("../lib/window-list.mjs")
  const ctx = { bin: mac.bin, tools: mac.tools, build: { source: SOURCE }, say() {}, personMs: 600 }
  expect((await unplugged(ctx))[0].verdict).toBe("NOT RUN")
  mac.set({ desk: READY })
  expect((await unplugged(ctx))[0].facts).toBe("two displays required")
}, 30_000)

test("both rows are in the run", () => expect(ROWS.filter(({ group }) => group === "15").map(({ id }) => id)).toEqual(["15", "15-hand"]))
