import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { offSpaceProof, restoredSpaceProof } from "./hosted-macos-live-pid-route.ts"
import { pidRouteLedger } from "./hosted-macos-p2-ledger.ts"
import { decideOffSpaceRow, runOffSpaceLifecycle } from "./hosted-macos-p2-offspace.ts"
import { assertWindowOwner, pidPostArgs } from "./hosted-macos-p2-pid-route.ts"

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

function swiftCase(source: string, label: string): string {
  const lines = source.split("\n")
  const start = lines.findIndex((line) => line.trim() === `case "${label}":`)
  if (start < 0) throw new Error(`missing Swift case ${label}`)
  const indent = lines[start]?.match(/^(\s*)/)?.[1]?.length ?? 0
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    const lineIndent = line.match(/^(\s*)/)?.[1]?.length ?? 0
    if (line.trim() !== "" && lineIndent <= indent && /^\s*(?:case |default:|\})/.test(line)) break
    body.push(line)
  }
  return body.join("\n")
}

test("window-owner queries the parsed target window and fails closed without echoing the owner payload", () => {
  const source = readFileSync(join(import.meta.dir, "hosted-macos-live/main.swift"), "utf8")
  const windowOwner = swiftCase(source, "window-owner")
  expect(windowOwner).toContain("guard let target = UInt32(argument(2)), target > 0")
  expect(windowOwner).toContain("CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(target))")
  expect(windowOwner).toContain('fail("window-owner: no owner")')
  expect(windowOwner).toContain('fail("window-owner: mismatched window")')
  expect(windowOwner).not.toContain("kCGNullWindowID")
  const calls: (readonly string[])[] = []
  const rig = {
    invoke: (args: readonly string[]) => {
      calls.push(args)
      return { pid: 42 }
    },
    fixture: { pid: 42, windowNumber: 7, x: 1, y: 2, stateFile: "", eventFile: "" },
  }
  assertWindowOwner(rig)
  expect(calls).toEqual([["window-owner", "7"]])
  let message = ""
  try {
    assertWindowOwner({ ...rig, invoke: () => ({ pid: 99, window: 7 }) })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toBe("window owner mismatch")
})

test("pid-post arguments match the Swift command order and stay aligned across the bridge", () => {
  const swift = readFileSync(join(import.meta.dir, "hosted-macos-live/pidroute.swift"), "utf8")
  const post = swiftCase(swift, "pid-post")
  expect([...post.matchAll(/(?:pidArgument|argument)\((\d+)\)/g)].map((match) => Number(match[1]))).toEqual([
    2, 3, 4, 5, 6, 7, 8, 9,
  ])
  expect([...post.matchAll(/let (\w+) = [^\n]*?(?:pidArgument|argument)\((\d+)\)/g)].map((match) => match[1])).toEqual([
    "pid",
    "window",
    "point",
    "recipe",
    "tag",
    "local",
  ])
  const args = pidPostArgs(
    {
      fixture: { pid: 42, windowNumber: 7, x: 100, y: 200, stateFile: "", eventFile: "" },
      frame: [10, 20, 30, 40],
    },
    "stamped",
    7300000,
  )
  expect(args).toEqual(["pid-post", "42", "7", "100", "200", "stamped", "7300000", "10", "20"])
})

test("off parse failure still sends exactly one valid restore request", async () => {
  const calls: string[] = []
  await expect(
    runOffSpaceLifecycle("fixture-space", {
      order: async (_file, direction) => {
        calls.push(direction)
        if (direction === "off") throw new Error("malformed receipt")
        return { moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }
      },
      matrix: async () => [],
    }),
  ).rejects.toThrow("malformed receipt")
  expect(calls).toEqual(["off", "on"])
})

test("matrix failure restores once and does not repeat input", async () => {
  const calls: string[] = []
  await expect(
    runOffSpaceLifecycle("fixture-space", {
      order: async (_file, direction) => {
        calls.push(direction)
        return direction === "off"
          ? { moved: true, activeSpace: 1, createdSpace: 2, onScreen: false, windowSpaces: [2] }
          : { moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }
      },
      matrix: async () => {
        throw new Error("matrix failed")
      },
    }),
  ).rejects.toThrow("matrix failed")
  expect(calls).toEqual(["off", "on"])
})

test("invalid on receipt fails after exactly one restore request", async () => {
  const calls: string[] = []
  await expect(
    runOffSpaceLifecycle("fixture-space", {
      order: async (_file, direction) => {
        calls.push(direction)
        return direction === "off"
          ? { moved: true, activeSpace: 1, createdSpace: 2, onScreen: false, windowSpaces: [2] }
          : { moved: false, why: "timeout", activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }
      },
      matrix: async () => [],
    }),
  ).rejects.toThrow("restoration failed")
  expect(calls).toEqual(["off", "on"])
})

test("valid lifecycle restores once and returns measured cells", async () => {
  const calls: string[] = []
  const result = await runOffSpaceLifecycle("fixture-space", {
    order: async (_file, direction) => {
      calls.push(direction)
      return direction === "off"
        ? { moved: true, activeSpace: 1, createdSpace: 2, onScreen: false, windowSpaces: [2] }
        : { moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }
    },
    matrix: async () => [{ measured: true, recipe: "x", focus: "y", tag: 1, lines: [], note: "" }],
  })
  expect(calls).toEqual(["off", "on"])
  expect(result.cells).toHaveLength(1)
})

test("invalid off proof restores once without sending duplicate input", async () => {
  const calls: string[] = []
  await expect(
    runOffSpaceLifecycle("fixture-space", {
      order: async (_file, direction) => {
        calls.push(direction)
        return direction === "off"
          ? { malformed: true }
          : { moved: true, activeSpace: 1, createdSpace: 2, onScreen: true, windowSpaces: [1] }
      },
      matrix: async () => [],
    }),
  ).rejects.toThrow("move was not proven")
  expect(calls).toEqual(["off", "on"])
})

const reachedControl = { reached: true, note: "global click reached" }

test("an unproven off-Space receipt records an UNMEASURED row and still writes all three TSV lines", async () => {
  const answer = await decideOffSpaceRow(
    "fixture-space",
    {
      order: async (_file, direction) =>
        direction === "off"
          ? { activeSpace: 1, createdSpace: 7, moved: true, onScreen: false, windowSpaces: [] }
          : { activeSpace: 1, createdSpace: 7, moved: true, onScreen: true, windowSpaces: [1] },
      matrix: async () => [],
    },
    reachedControl,
  )
  expect(answer.verdict).toBe("UNMEASURED")
  expect(answer.evidence).toContain('"windowSpaces":[]')
  const ledger = pidRouteLedger(
    "macos-15",
    "https://github.com/validated/repo/actions/runs/1/attempts/1",
    { verdict: "UNMEASURED", evidence: "echo missing" },
    answer,
  )
  const lines = ledger.trimEnd().split("\n")
  expect(lines).toHaveLength(3)
  expect(lines[2]).toContain("post-to-pid-off-space\tmacos-15\tUNMEASURED\t")
  expect(lines[2]).toContain('"windowSpaces":[]')
})

test("a failed restore records an UNMEASURED off-Space row with the restore evidence", async () => {
  const answer = await decideOffSpaceRow(
    "fixture-space",
    {
      order: async (_file, direction) =>
        direction === "off"
          ? { activeSpace: 1, createdSpace: 7, moved: true, onScreen: false, windowSpaces: [7] }
          : { moved: false, why: "timeout", activeSpace: 1, createdSpace: 7, onScreen: true, windowSpaces: [1] },
      matrix: async () => [{ measured: true, recipe: "stamped", focus: "isolated", tag: 10, lines: [], note: "" }],
    },
    reachedControl,
  )
  expect(answer.verdict).toBe("UNMEASURED")
  expect(answer.evidence).toContain("restoration failed")
  expect(answer.evidence).toContain('"moved":false')
})
