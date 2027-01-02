import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { summary } from "../lib/last-post.mjs"
import { fakeMac, READY } from "./fake-mac.mjs"
import { kit, last } from "./run.mjs"

const desk = { ...READY, displays: ["1920x1080@1", "1440x900@2"], spaces: [2, 4] }
const variants = ["13", "13-hand"]
const guard = { post: { lines: ["1000000000"] } }

test("one display cannot prove either direction or either kind of Escape", async () => {
  using mac = fakeMac()
  await kit(mac, "run", "13")
  for (const id of variants) expect(last(mac, id).verdict).toBe("NOT RUN")
}, 15_000)

test("both directions, posted and by hand, and no hand without a person or a key", async () => {
  using mac = fakeMac({ desk })
  const { said } = await kit(mac, "run", "13")
  for (const id of variants) {
    const row = last(mac, id)
    expect(row.verdict).toBe("PASS")
    expect(row.cases.map((one) => one.name)).toEqual(["target on display 2", "target on display 1"])
    expect(row.raw.filter((one) => one.layers).map((one) => one.layers.length)).toEqual([2, 2])
  }
  expect(said.match(/Press Escape once now on the physical keyboard\./g)).toHaveLength(2)
  await kit(mac, "run", "13-hand", "--no-person")
  expect(last(mac, "13-hand").verdict).toBe("NOT RUN")
  mac.set({ fault: "no key" })
  await kit(mac, "run", "13-hand")
  expect(last(mac, "13-hand").verdict).toBe("NOT RUN")
}, 30_000)

test.each(["moved", "front", "focus", "space", "late", "missing", "left", "stray", "unread"])(
  "both display rows reject a broken observation (%s)", async (fault) => {
    using mac = fakeMac({ desk, fault })
    await kit(mac, "run", "13")
    for (const id of variants) {
      const row = last(mac, id)
      expect(row.verdict).toBe(fault === "unread" ? "NOT RUN" : "FAIL")
      if (fault === "moved") expect(row.cases.map((c) => c.verdict)).toEqual(["PASS", "FAIL"])
    }
  }, 20_000,
)

test.each([["in time", "PASS"], ["late", "FAIL"], ["silent", "NOT RUN"], ["unconfirmed", "NOT RUN"]])(
  "each series uses delivered events in every window (%s)", async (fault, verdict) => {
    using mac = fakeMac({ guard, fault })
    await kit(mac, "run", "14")
    const row = last(mac, "14")
    expect(row.cases.map((one) => one.name)).toEqual(["keys", "text", "click", "scroll", "open"])
    for (const one of row.cases) {
      expect(one.verdict).toBe(verdict)
      if (verdict !== "NOT RUN") expect(one.facts).toContain("N=10 min/median/max ms=")
    }
    if (verdict !== "NOT RUN") {
      expect(readFileSync(join(mac.root, "calls"), "utf8").trim().split("\n")).toEqual(Array(50).fill("post key 53 0 0"))
      expect(row.cases[0].facts).toContain(fault === "late" ? "500.010" : "500.000")
    }
    expect(readdirSync(join(mac.root, "Applications"))).toEqual([])
  }, 150_000,
)

test("the median averages both middle samples, and a partial series cannot pass", () => {
  expect(summary("text", [5, 2, 1, 4, 3, 18, 7, 8, 9, 10]).facts).toBe("N=10 min/median/max ms=1.000/6.000/18.000")
  expect(summary("text", [1], "unread").verdict).toBe("NOT RUN")
  expect(summary("text", [501], "unread").verdict).toBe("FAIL")
})
