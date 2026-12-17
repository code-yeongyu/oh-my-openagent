import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { windowsTreeKillArgs, windowsTreeKillArgsAsync } from "./windows-process-tree.mjs"

afterEach(() => mock.restore())

type ListingCallback = (error: Error | null, stdout: string) => void

function mockListing(reply: (options: childProcess.ExecFileOptions, callback: ListingCallback) => void): void {
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    _args: string[],
    options: childProcess.ExecFileOptions,
    callback: ListingCallback,
  ) => {
    if (command !== "powershell.exe") throw new Error(`unexpected execFile ${command}`)
    reply(options, callback)
  }) as unknown as typeof childProcess.execFile)
}

const argsFor = (rows: string, selfPid = 900) => windowsTreeKillArgs(100, () => ({ status: 0, stdout: rows }), selfPid)

test("#given recycled parent PIDs #when selecting a tree #then older unrelated processes are excluded at every edge", () => {
  const rows = [
    "104 101 220 child.exe",
    "102 100 50 unrelated.exe",
    "103 101 150 unrelated.exe",
    "101 100 210 node.exe",
    "100 1 200 bun.exe",
  ].join("\n")
  expect(argsFor(rows)).toEqual(["/F", "/PID", "100", "/PID", "101", "/PID", "104"])
})

test("#given missing creation times #when selecting descendants #then unknown edges are not traversed", () => {
  expect(argsFor("100 1 200 bun.exe\n101 100 0 child.exe")).toEqual(["/F", "/PID", "100"])
  expect(argsFor("100 1 0 bun.exe\n101 100 210 child.exe")).toEqual(["/F", "/PID", "100"])
})

test("#given protected images or own ancestors #when selecting the tree #then they are never killed", () => {
  expect(argsFor("100 1 200 bun.exe\n101 100 210 svchost.exe")).toEqual(["/F", "/PID", "100"])
  expect(argsFor("100 1 200 bun.exe\n101 100 210 node.exe\n900 101 220 test.exe")).toEqual([])
  expect(argsFor("100 1 200 svchost.exe")).toEqual([])
})

test("#given a missing root or malformed listing #when selecting a tree #then no unchecked descendants are killed", () => {
  expect(argsFor("101 1 210 child.exe")).toEqual([])
  expect(windowsTreeKillArgs(100, () => ({ status: 0, stdout: "bad output" }))).toEqual(["/F", "/PID", "100"])
})

test.each([
  {
    name: "live descendants after root exit",
    rows: "102 101 220 child.exe\n101 100 210 node.exe",
    rootStartedAt: 200n,
    expected: ["/F", "/PID", "101", "/PID", "102"],
  },
  { name: "missing spawn time", rows: "101 100 210 node.exe", rootStartedAt: undefined, expected: [] },
  { name: "unknown spawn time", rows: "101 100 210 node.exe", rootStartedAt: 0n, expected: [] },
  { name: "child older than the spawned root", rows: "101 100 199 unrelated.exe", rootStartedAt: 200n, expected: [] },
  {
    name: "child at the spawn boundary",
    rows: "101 100 200 child.exe",
    rootStartedAt: 200n,
    expected: ["/F", "/PID", "101"],
  },
  { name: "unknown child creation time", rows: "101 100 0 child.exe", rootStartedAt: 200n, expected: [] },
  {
    name: "recycled intermediate pid",
    rows: "101 100 210 node.exe\n102 101 205 unrelated.exe",
    rootStartedAt: 200n,
    expected: ["/F", "/PID", "101"],
  },
  {
    name: "live root with checked descendants",
    rows: "100 1 200 bun.exe\n101 100 210 child.exe",
    rootStartedAt: undefined,
    expected: ["/F", "/PID", "100", "/PID", "101"],
  },
  {
    name: "own ancestor below a missing root",
    rows: "101 100 210 node.exe\n900 101 220 test.exe",
    rootStartedAt: 200n,
    expected: [],
  },
  { name: "protected image below a missing root", rows: "101 100 210 SVCHOST.EXE", rootStartedAt: 200n, expected: [] },
  { name: "own live ancestor", rows: "100 1 200 bun.exe\n900 100 220 test.exe", rootStartedAt: 200n, expected: [] },
  { name: "protected live root", rows: "100 1 200 services.exe", rootStartedAt: 200n, expected: [] },
])(
  "#given $name #when selecting a tree #then only proven descendants are selected",
  ({ rows, rootStartedAt, expected }) => {
    expect(windowsTreeKillArgs(100, () => ({ status: 0, stdout: rows }), 900, rootStartedAt)).toEqual([...expected])
  },
)

test.each([
  { name: "failed", result: { status: 1 } },
  { name: "timed out", result: { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) } },
  { name: "unavailable", result: { status: null, error: new Error("unavailable") } },
])("#given a $name process listing #when killing an owned root #then taskkill walks its live tree", ({ result }) => {
  expect(windowsTreeKillArgs(100, () => result, 900)).toEqual(["/F", "/T", "/PID", "100"])
})

test("#given a process listing #when planned asynchronously #then the plan matches the synchronous form and the listing is bounded", async () => {
  // given
  const rows = "100 1 200 bun.exe\n101 100 210 node.exe\n102 100 150 unrelated.exe"
  let listingOptions: childProcess.ExecFileOptions = {}
  mockListing((options, callback) => {
    listingOptions = options
    callback(null, rows)
  })

  // when
  const args = await windowsTreeKillArgsAsync(100, 900)

  // then
  expect(args).toEqual(windowsTreeKillArgs(100, () => ({ status: 0, stdout: rows }), 900))
  expect(args).toEqual(["/F", "/PID", "100", "/PID", "101"])
  expect(listingOptions.timeout).toBe(5_000)
})

test.each([
  {
    name: "timed out",
    reply: (_options: childProcess.ExecFileOptions, callback: ListingCallback) =>
      callback(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), ""),
  },
  {
    name: "unspawnable",
    reply: () => {
      throw new Error("spawn powershell.exe ENOENT")
    },
  },
])(
  "#given a $name asynchronous listing #when planning #then it resolves to the synchronous fallback",
  async ({ reply }) => {
    mockListing(reply)
    expect(await windowsTreeKillArgsAsync(100, 900)).toEqual(["/F", "/T", "/PID", "100"])
  },
)

test("#given an invalid or own root #when selecting a tree #then no process probe executes", async () => {
  mockListing(() => {
    throw new Error("unexpected probe")
  })
  for (const pid of [0, -1, Number.NaN, process.pid]) expect(await windowsTreeKillArgsAsync(pid)).toEqual([])
  for (const pid of [0, -1, Number.NaN, process.pid]) {
    expect(
      windowsTreeKillArgs(pid, () => {
        throw new Error("unexpected probe")
      }),
    ).toEqual([])
  }
})
