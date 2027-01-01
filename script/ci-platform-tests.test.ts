import { expect, test } from "bun:test"
import { checkCoverage, runRelated } from "./ci-platform-tests.mjs"

const junit = '<testsuites tests="1" skipped="0" failures="0">'
const timings = { version: 1, files: { "src\\changed.test.ts": 2 } }
const files = ["src/changed.test.ts"]
test("#given a Windows timing report #then the actual test list must equal the selection", () => {
  expect(() => checkCoverage(files, timings, junit)).not.toThrow()
  expect(() => checkCoverage([...files, "other.test.ts"], timings, junit)).toThrow("exactly")
  expect(() => checkCoverage(files, timings, junit.replace('skipped="0"', 'skipped="1"'))).toThrow("No passing")
})

test.each(["../sibling.test.ts", "a\nb.test.ts", "src/a.ts", "--help"])(
  "#given unsafe input %p #then no command starts",
  (path) => {
    const reject = () => {
      throw new Error("unexpected call")
    }
    expect(() => runRelated([path], { run: reject, read: reject, dir: "tmp" })).toThrow("Invalid platform")
  },
)

test("#given a selected file's test process fails #then the leg fails before reading records", () => {
  const run = () => {
    throw new Error("test failed")
  }
  expect(() => runRelated(files, { run, read: () => "", dir: "tmp" })).toThrow("test failed")
})

test("#given a Node test and a Bun test #then each receives its own file as an argument", () => {
  const commands: string[][] = []
  runRelated([...files, "node.test.mjs"], {
    dir: "tmp",
    run: (command: string, args: string[]) => commands.push([command, ...args]),
    read: (file: string) => {
      if (file === "node.test.mjs") return 'import test from "node:test"'
      if (file.endsWith(".tap")) return "# pass 1\n"
      if (file.endsWith(".json")) return JSON.stringify(timings)
      if (file.endsWith(".xml")) return junit
      return ""
    },
  })
  expect(commands.map((command) => [command[0], command.at(-1)])).toEqual([
    ["bun", "./src/changed.test.ts"],
    ["node", "./node.test.mjs"],
  ])
})

test("#given Bun tests #when the related leg runs them #then each gets the same time limit as in the whole suite", async () => {
  const { scripts } = await import("../package.json")
  const limit = /--timeout (\d+)/.exec(scripts.test)?.[1]
  let args: string[] = []
  runRelated(files, {
    dir: "tmp",
    run: (_command: string, given: string[]) => {
      args = given
    },
    read: (file: string) => (file.endsWith(".json") ? JSON.stringify(timings) : file.endsWith(".xml") ? junit : ""),
  })
  expect(limit).toBeDefined()
  expect(args).toContain("--timeout=" + limit)
})
