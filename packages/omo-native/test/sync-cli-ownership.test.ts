import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { AccountHttp, PairingHttp } from "../../memory-core/src/sync/account/index.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { DECISION_FILE, UNDECIDED_FILE } from "../../memory-core/src/sync/engine/ownership-decision.ts"
import { Command } from "commander"

import { temporaryHome } from "../../omo-opencode/src/cli/service-auth/test-support"
import { deviceOwnership } from "../sdk-sync-core"
import { configureSyncCommands } from "../sync-cli"
import type { SyncContext } from "../sync-context"

const initialExitCode = process.exitCode
afterEach(() => {
  process.exitCode = initialExitCode ?? 0
})

async function memoryWith(notices: Readonly<Record<string, number>>) {
  const root = await temporaryHome()
  const repo = (id: string) => join(root, "agents", id, "repo")
  for (const [id, files] of Object.entries(notices)) {
    await mkdir(join(repo(id), ".git"), { recursive: true })
    await writeFile(join(repo(id), ".git", UNDECIDED_FILE), JSON.stringify({ account: "acct", files, at: 1 }))
  }
  return { root, repo }
}

const decision = async (repo: string): Promise<unknown> =>
  JSON.parse(await readFile(join(repo, ".git", DECISION_FILE), "utf8").catch(() => "null"))

async function ownership(
  args: string[],
  root: string,
  options: { readonly confirm?: boolean; readonly interactive?: boolean } = {},
) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const context = {
    account: "acct",
    serviceDeviceId: "dev_svc",
    keyring: createInMemoryDeviceKeyring("p"),
    pinDir: join(root, "sync-device"),
    chain: {} as AccountHttp,
    pairing: {} as PairingHttp,
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
  } satisfies SyncContext
  const program = new Command("omo").exitOverride()
  configureSyncCommands(program, {
    context: async () => context,
    clock: { now: () => 0, sleep: async () => undefined },
    output: (line) => out.push(line),
    error: (line) => err.push(line),
    confirm: async (question) => {
      asked.push(question)
      return options.confirm ?? false
    },
    interactive: options.interactive ?? true,
    env: {},
    ownership: deviceOwnership(root),
  })
  await program.parseAsync(["sync", "ownership", ...args], { from: "user" })
  return { out, err, asked, exit: process.exitCode }
}

describe("omo sync ownership", () => {
  test("lists each memory waiting for the signed-in account with its file count", async () => {
    const memory = await memoryWith({ a: 3 })
    const { out, exit } = await ownership([], memory.root)
    expect(exit).toBe(0)
    expect(out).toEqual([`${memory.repo("a")}: 3 memory files wait for a choice for the signed-in account`])
  })

  test("set-aside with two memories waiting names both and records nothing", async () => {
    const memory = await memoryWith({ a: 3, b: 5 })
    const { err, exit } = await ownership(["set-aside"], memory.root)
    expect(exit).toBe(1)
    expect(err).toEqual([
      "More than one memory is waiting for this choice; name one with --repo:",
      `  ${memory.repo("a")} (3 memory files)`,
      `  ${memory.repo("b")} (5 memory files)`,
    ])
    expect(await decision(memory.repo("a"))).toBeNull()
  })

  test("set-aside --repo records the choice for that memory", async () => {
    const memory = await memoryWith({ a: 3, b: 5 })
    const { out, exit } = await ownership(["set-aside", "--repo", memory.repo("b")], memory.root)
    expect(exit).toBe(0)
    expect(out).toEqual(["Recorded. Memory sync sets this memory aside at its next run; nothing leaves this device."])
    expect(await decision(memory.repo("b"))).toEqual({ account: "acct", decision: "set_aside", files: 0 })
  })
})
