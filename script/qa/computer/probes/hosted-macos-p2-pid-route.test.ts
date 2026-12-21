import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { offSpaceProof, restoredSpaceProof } from "./hosted-macos-live-pid-route.ts"

test("off-space proof rejects a missing placement receipt", () => {
  expect(offSpaceProof({ moved: true, activeSpace: 1, createdSpace: 2, onScreen: false }).proven).toBe(false)
})

test("restoration proof requires the fixture to report on-screen on its active Space", () => {
  expect(
    restoredSpaceProof({ moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }).proven,
  ).toBe(true)
  expect(
    restoredSpaceProof({ moved: true, activeSpace: 1, createdSpace: 2, onScreen: false, windowSpaces: [2] }).proven,
  ).toBe(false)
})

test("restoration proof rejects a wrong target still occupying the created Space", () => {
  expect(
    restoredSpaceProof({ moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1, 2] }).proven,
  ).toBe(false)
})

test("restoration proof rejects an unverifiable created Space identity", () => {
  expect(restoredSpaceProof({ moved: true, activeSpace: 1, onScreen: true, windowSpaces: [1] }).proven).toBe(false)
})

test("workflow never fabricates an on-restore receipt and retains only TSV artifacts", () => {
  const source = readFileSync(join(import.meta.dir, "../../../../.github/workflows/computer-p2-pid-route.yml"), "utf8")
  const probe = readFileSync(join(import.meta.dir, "hosted-macos-p2-pid-route.ts"), "utf8")
  expect(probe).not.toContain("done.on")
  expect(probe).toContain('spaceOrder(spaceFile, "on")')
  expect(source).toContain("p2-pid-route/*.tsv")
  expect(source).not.toContain("*.json")
})

test("restoration proof rejects moved false timeout receipts", () => {
  expect(
    restoredSpaceProof({
      moved: false,
      why: "timeout",
      activeSpace: 1,
      createdSpace: 2,
      onScreen: true,
      windowSpaces: [1],
    }).proven,
  ).toBe(false)
})

test("restoration proof accepts only a complete moved receipt", () => {
  expect(
    restoredSpaceProof({ moved: true, activeSpace: 7, createdSpace: 8, onScreen: true, windowSpaces: [7] }).proven,
  ).toBe(true)
  expect(
    restoredSpaceProof({ moved: false, activeSpace: 7, createdSpace: 8, onScreen: true, windowSpaces: [7] }).proven,
  ).toBe(false)
})

test("window-owner passes the parsed target window to Core Graphics", () => {
  const source = readFileSync(join(import.meta.dir, "hosted-macos-live/main.swift"), "utf8")
  expect(source).toContain("guard let target = UInt32(argument(2)), target > 0")
  expect(source).toContain("CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(target))")
  expect(source).toContain('fail("window-owner: no owner")')
  expect(source).toContain('fail("window-owner: mismatched window")')
  const windowOwner = source.slice(source.indexOf('case "window-owner":'), source.indexOf('case "activate":'))
  expect(windowOwner).not.toContain("kCGNullWindowID")
})

test("PID route command arguments remain ordered and failure text is sanitized", () => {
  const swift = readFileSync(join(import.meta.dir, "hosted-macos-live/pidroute.swift"), "utf8")
  const ts = readFileSync(join(import.meta.dir, "hosted-macos-p2-pid-route.ts"), "utf8")
  expect(swift.indexOf("let pid = pidArgument(2)")).toBeLessThan(swift.indexOf("let window = Int64(argument(3))"))
  expect(swift).toContain("let recipe = argument(6)")
  expect(ts).toContain('"pid-post",')
  expect(ts).toContain("String(rig.fixture.pid)")
  expect(ts).toContain("String(rig.fixture.windowNumber)")
  expect(ts).not.toContain("JSON.stringify(identity)")
})
