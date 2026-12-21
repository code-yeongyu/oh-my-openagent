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
