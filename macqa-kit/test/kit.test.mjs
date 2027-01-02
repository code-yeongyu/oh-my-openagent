import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { kit, last } from "./run.mjs"
import { connect } from "../lib/engine.mjs"
import { engineEnv, run } from "../lib/exec.mjs"
import { refusal } from "../lib/gate.mjs"
import { attempts } from "../lib/store.mjs"
import { casesOf, verdictOf } from "../lib/verdict.mjs"
import { refOf } from "../lib/web.mjs"
import { fakeMac, READY, row } from "./fake-mac.mjs"

const SOURCE = process.env.MACQA_SOURCE
if (!SOURCE) throw new Error("MACQA_SOURCE has to name a source tree")

const HELD = [row("held-key-below-the-limit"), row("held-key-past-the-limit")]

test("it runs nowhere but on the named Mac in a disposable session, and never on mengmotaMac", () => {
  const right = { platform: "darwin", env: { OMO_COMPUTER_QA_SESSION: "1" }, names: ["qa-mac"], host: "qa-mac" }
  expect(refusal(right)).toBeUndefined()
  const wrong = [
    { platform: "linux" }, { env: {} }, { env: { OMO_COMPUTER_QA_SESSION: "yes" } }, { host: undefined }, { host: "other" },
    { names: ["mengmotaMac"], host: "mengmotaMac" }, { names: ["qa-mac", "MENGMOTAMAC.local"] }, { host: "mengmotamac" },
  ]
  for (const change of wrong) expect(refusal({ ...right, ...change })).toBeString()
})

test("a session in which accessibility gives no window of the Finder is not ready", async () => {
  for (const finder of [{ seen: 0, listed: 2, error: 0 }, { seen: 0, listed: 1, error: -25204 }]) {
    using mac = fakeMac({ desk: { ...READY, finder } })
    const { code, said } = await kit(mac, "preflight")
    expect(code).toBe(2)
    expect(said).toContain(`accessibility sees 0 of the Finder's ${finder.listed} windows (AXError ${finder.error})`)
  }
})

test("a row passes only with every case judged and passed", () => {
  const ran = (lines, code = 0) => ({ out: lines.join("\n"), err: "", code })
  const verdict = (lines, code, expected = ["a"]) => verdictOf(casesOf(ran(lines, code), expected))
  expect(verdict([row("a")])).toBe("PASS")
  expect(verdict([row("a", "NOT RUN")])).toBe("NOT RUN")
  expect(verdict([row("a", "FAIL")], 1)).toBe("FAIL")
  expect(verdict([row("a", "PERHAPS")])).toBe("FAIL")
  expect(verdict([])).toBe("FAIL")
  expect(verdict([row("a")], 1)).toBe("FAIL")
  expect(verdict([row("a"), row("b", "NOT RUN")], 0, ["a", "b"])).toBe("NOT RUN")
  expect(verdictOf([])).toBe("NOT RUN")
})

test("a program that asks for a person gets the person's time, and one that hangs is killed", async () => {
  using mac = fakeMac({ guard: { run: { lines: ["ASK\t1\tpress a key"], hangs: true } } })
  const heard = []
  const ran = await run(join(mac.bin, "input_guard_live"), ["run"], { limitMs: 400, say: (line) => heard.push(line) })
  expect(ran.timedOut).toBe(true)
  expect(ran.ms).toBeGreaterThanOrEqual(1_300)
  expect(heard.join()).toContain("PERSON NEEDED, within 1 s: press a key")
})

test("the engine is not given the variable it would refuse", () => {
  expect(engineEnv({ OMO_COMPUTER_QA_SESSION: "1", PATH: "/bin" })).toEqual({ PATH: "/bin" })
})

test("a passing row is stored with the commit, the binaries, the machine and the raw output", async () => {
  using mac = fakeMac({ guard: { "held-key": { lines: HELD } } })
  expect((await kit(mac, "run", "6", "--no-person")).code).toBe(3)
  const stored = last(mac, "6")
  expect(stored.verdict).toBe("PASS")
  expect(stored.sha).toBe("a".repeat(40))
  expect(stored.binaries["omo-computer-engine"]).toHaveLength(64)
  expect(stored.machine).toMatchObject({ macos: "27.1 (26B1)", vm: "yes", displays: ["1920x1080@1"] })
  expect(stored.raw[0].out).toContain("held-key-past-the-limit")
  expect(Date.parse(stored.ended)).toBeGreaterThanOrEqual(Date.parse(stored.started))
  expect(last(mac, "6-hand").verdict).toBe("NOT RUN")
})

test.each([
  ["a helper", { guard: { "held-key": { lines: HELD, leaves: true } } }, "left-behind", "omo-computer-presence-helper"],
  ["a replaced binary", { guard: { "held-key": { lines: HELD, changes: true } } }, "binaries", "desk changed"],
])("%s left behind fails a row whose cases passed", async (_, state, name, facts) => {
  using mac = fakeMac(state)
  await kit(mac, "run", "6", "--no-person")
  expect(last(mac, "6").verdict).toBe("FAIL")
  expect(last(mac, "6").cases.find((one) => one.name === name)?.facts).toContain(facts)
  // The next row starts clean again.
  const { stdout } = Bun.spawnSync([mac.tools.ps])
  expect(stdout.toString().trim()).toBe("")
}, 20_000)

test("a held slot, a missing permission, a lost console or an unbuilt program makes a row NOT RUN", async () => {
  using mac = fakeMac({ guard: { "held-key": { lines: HELD } } })
  const desk = JSON.parse(readFileSync(join(mac.root, "state.json"), "utf8")).desk
  const why = async (state) => {
    mac.set({ desk, locks: 0, ...state })
    await kit(mac, "run", "6", "--no-person")
    expect(last(mac, "6").verdict).toBe("NOT RUN")
    return last(mac, "6").cases[0].facts
  }
  expect(await why({ locks: 1 })).toContain("control slot")
  expect(await why({ desk: { ...desk, listen: false } })).toContain("Input Monitoring")
  expect(await why({ desk: { ...desk, console: false } })).toContain("console")
  expect(await why({ desk: { ...desk, front: "Mail" }, stuckFront: true })).toContain("Finder")
}, 40_000)

test("a posted click proves a landed one only where macOS counts it", async () => {
  using mac = fakeMac({ guard: { "click-during-entry": { lines: [row("click-landed-posted")] } } })
  await kit(mac, "run", "8b", "--no-person")
  expect(last(mac, "8b").cases[0].facts).toContain("run row 8d first")
  for (const [counts, verdict] of [[false, "NOT RUN"], [true, "PASS"]]) {
    const guard = { "click-age": { lines: [row("click-age-posted", "PASS", `counts_as_hardware=${counts}`)] }, "click-during-entry": { lines: [row("click-landed-posted")] } }
    mac.set({ guard })
    await kit(mac, "run", "8d", "--no-person")
    await kit(mac, "run", "8b", "--no-person")
    expect(last(mac, "8b").verdict).toBe(verdict)
  }
  expect(readFileSync(join(mac.root, "calls"), "utf8")).toMatch(/click-during-entry landed posted 0 11 12 3 4 \d+ \S+events/)
}, 40_000)

test("a lease that ends has to give the desktop back in time", async () => {
  using mac = fakeMac({ guard: { post: {} } })
  await kit(mac, "run", "9")
  expect(last(mac, "9").verdict).toBe("PASS")
  expect(readFileSync(join(mac.root, "calls"), "utf8").trim().split("\n")).toEqual(["post key 53 0 0", "post key 1 0 0"])
  mac.set({ live: { returned: "Ok(())", ms: 120, isBack: false } })
  await kit(mac, "run", "9")
  expect(last(mac, "9").verdict).toBe("FAIL")
}, 40_000)

test("the host is killed while it types: an engine that stops passes, one that types on does not", async () => {
  using mac = fakeMac({}, SOURCE)
  await kit(mac, "run", "11")
  expect(last(mac, "11").cases.map(({ name, verdict }) => [name, verdict])).toEqual([
    ["typing-stops", "PASS"], ["engine-gone", "PASS"], ["border-gone", "PASS"], ["slot-free", "PASS"], ["desktop-back", "PASS"],
  ])
  mac.set({ engine: "deaf" })
  await kit(mac, "run", "11")
  const deaf = Object.fromEntries(last(mac, "11").cases.map(({ name, verdict }) => [name, verdict]))
  expect(deaf["typing-stops"]).toBe("FAIL")
}, 60_000)

test("the engine is killed while the helper hangs: the new helper goes, the old one stays, and a stuck new one fails", async () => {
  using mac = fakeMac({ helper: "hang" }, SOURCE)
  await kit(mac, "run", "12")
  expect(last(mac, "12").cases.map(({ name, verdict }) => [name, verdict])).toEqual([["helper-gone", "PASS"], ["old-helper-stays", "PASS"]])
  mac.set({ helper: "stuck" })
  await kit(mac, "run", "12")
  expect(last(mac, "12").verdict).toBe("FAIL")
}, 60_000)

test("a write into a web field passes only when the page holds it and nothing else changed", async () => {
  const fields = { Name: "", Quantity: "", Day: "", Clock: "", Find: "" }
  using mac = fakeMac({ fields, writes: "guarded" }, SOURCE)
  const verdicts = async (id, state) => {
    mac.set({ fields, focused: undefined, unnamed: false, ...state })
    await kit(mac, "run", id)
    return Object.fromEntries(last(mac, id).cases.map(({ name, verdict }) => [name, verdict]))
  }
  expect(await verdicts("2", {})).toEqual({ "Fakari wrong-field": "PASS", "Fakari right-field": "PASS" })
  expect(await verdicts("3", {})).toEqual({ "Fakari Name": "PASS", "Fakari Quantity": "PASS" })
  expect(new Set(Object.values(await verdicts("3b", {})))).toEqual(new Set(["PASS"]))
  expect((await verdicts("2", { writes: "astray" }))["Fakari wrong-field"]).toBe("FAIL")
  expect((await verdicts("3b", { writes: "astray" }))["Fakari Day unfocused"]).toBe("FAIL")
  expect((await verdicts("3", { writes: "guarded", unnamed: true }))["Fakari Name"]).toBe("FAIL")
}, 90_000)

test("a packaged engine passes only when the host's code placed it and both helpers run under their own names", async () => {
  using mac = fakeMac({}, SOURCE)
  const cases = async (state = {}) => {
    mac.set({ refuses: false, lacks: undefined, beside: false, ...state })
    await kit(mac, "run", "0")
    return Object.fromEntries(last(mac, "0").cases.map(({ name, verdict }) => [name, verdict]))
  }
  expect(await cases()).toEqual({ package: "NOT RUN" })
  const starts = []
  const start = (command, env) => {
    starts.push({ command, env })
    return connect(join(mac.bin, "omo-computer-engine"), env)
  }
  mac.env = { MACQA_PACKAGE: join(mac.root, "package") }
  mac.releaseHost = { platform: "darwin", arch: "arm64", release: "23.0.0", home: join(mac.root, "home"), isSigned: () => false, start }
  expect(await cases()).toEqual({ package: "NOT RUN" })
  mac.package()
  expect(await cases()).toEqual({ package: "NOT RUN" })
  expect(last(mac, "0").cases[0].facts).toContain("release signature")
  expect(starts).toEqual([])
  mac.releaseHost.isSigned = () => true
  expect(await cases()).toEqual({ placed: "PASS", "session-open": "PASS", capture: "PASS", overlay: "PASS" })
  expect(JSON.stringify(starts)).not.toContain("planted-helper")
  expect(await cases({ refuses: true })).toEqual({ placed: "PASS", "session-open": "FAIL" })
  expect(last(mac, "0").cases[1].facts).toContain("unknown seam")
  expect(await cases({ lacks: "capture" })).toMatchObject({ capture: "FAIL", overlay: "PASS" })
  expect(await cases({ lacks: "move" })).toMatchObject({ capture: "PASS", overlay: "FAIL" })
  expect(await cases({ beside: true })).toMatchObject({ capture: "FAIL", overlay: "FAIL" })
}, 90_000)

test("a benchmark keeps every value, and what the baseline cannot do reads no before", async () => {
  using mac = fakeMac({
    guard: {
      run: { lines: [row("busy-session-yield-escape", "PASS", "input_back_ms=91.5 posts=3"), row("busy-session-hold-escape", "PASS", "input_back_ms=80.0"), row("lease-yield-escape", "PASS", "ended_ms=60.1")] },
      "entry-times": { lines: ["BENCH\tenter_ms\t70.5", "BENCH\trestore_ms\t44.0", "BENCH\tenter_ms\t65.0", "BENCH\trestore_ms\t48.0"] },
    },
  }, SOURCE)
  await kit(mac, "bench", "after", "--n", "2")
  const value = (side, id) => attempts(mac.out, `bench-${side}`, id).at(-1)
  expect(value("after", "escape-yield").values).toEqual([91.5, 91.5])
  expect(value("after", "enter").values).toEqual([70.5, 65])
  expect(value("after", "cancel").values).toEqual([120, 120])
  expect(value("after", "form-fronts")).toMatchObject({ values: [], why: expect.stringContaining("MACQA_MODEL_DIR") })
  mac.set({ guard: { run: { lines: [row("busy-session-yield-escape", "PASS", "input_back_ms=99.0")] } } })
  await kit(mac, "bench", "before", "--baseline", mac.bin, "--n", "1")
  expect(value("before", "enter")).toMatchObject({ values: [], why: "no before" })
  const { said } = await kit(mac, "report")
  expect(said).toContain("| Enter a window (ms) | none | no before | 65; N=2: 70.5, 65 |")
}, 60_000)

test("the report counts what never ran, shows a failure that later passed and voids another commit", async () => {
  using mac = fakeMac({ guard: { "held-key": { lines: [row("held-key-below-the-limit", "FAIL"), HELD[1]], code: 1 } } })
  await kit(mac, "run", "6", "--no-person")
  mac.set({ guard: { "held-key": { lines: HELD } } })
  await kit(mac, "run", "6", "--no-person")
  const first = await kit(mac, "report")
  expect(first.code).toBe(3)
  expect(first.said).toContain("**1 passed, 0 failed, 29 not run, of 30 rows.**")
  expect(first.said).toContain("[attempts: FAIL, PASS]")
  const build = JSON.parse(readFileSync(join(mac.bin, "build.json"), "utf8"))
  writeFileSync(join(mac.bin, "build.json"), JSON.stringify({ ...build, sha: "b".repeat(40) }))
  expect((await kit(mac, "report")).said).toContain("**0 passed, 0 failed, 30 not run")
  expect(existsSync(join(mac.out, "report.md"))).toBe(true)
}, 20_000)

test("a field is found by its label, and its label or a heading is not taken for it", () => {
  const tree = ['- heading "Quantity" [ref=s1:e1]', '  - text "Quantity" [ref=s1:e2]', '  - spinbutton "Quantity" [ref=s1:e3]'].join("\n")
  expect(refOf(tree, "Quantity")).toBe("s1:e3")
  expect(refOf(tree, "Name")).toBeUndefined()
})
