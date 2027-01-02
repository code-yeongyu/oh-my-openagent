import { writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { FactsApplyRecovery } from "../facts/mutation-plan"
import { expect, onTestFinished } from "bun:test"
import { randomUUID } from "node:crypto"
import { GitMemoryRepo } from "../git"
import { makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { AGREEMENTS_PATH } from "./types"
import { changeLedger, readLedger } from "./ledger"
import { decideCommand, type AgreementCommand } from "./decide"

export const author = { agentId: "fixture", authorName: "Fixture" }
export const id = "1111111111"
export const date = "2026-12-01"
const sentAt = date + "T10:00:00Z"
export const initial =
  "---\ndescription: Agreements\n---\n- [project] Build <!-- id: 1111111111; by: agent; n: 2; since: 2026-10-01 -->\n"
export const note = (text: string) => ({ scope: "project" as const, text, date })
export function mixed(text: string) {
  return {
    batchId: randomUUID(),
    records: [note(text)],
    agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: text, sentAt } }],
  }
}
export const command = (repo: GitMemoryRepo, cmd: AgreementCommand) =>
  changeLedger(repo, author, (ops) => decideCommand(ops, cmd, Date.parse(sentAt)))
export async function devices(separateGitDir = false) {
  const server = new FakeSyncServer()
  const open = async (name: string) => {
    const device = await makeDevice(server, name, undefined, { realStore: true, separateGitDir })
    onTestFinished(() => device.dispose())
    return { device, repo: new GitMemoryRepo({ dir: device.repo.root, agentId: name }) }
  }
  const a = await open("a")
  const b = await open("b")
  const sync = async () => {
    for (const store of [b, a, b, a])
      expect(await store.device.engine.runCycle()).toMatchObject({ refused: 0, rejectedItems: 0, held: [] })
  }
  await a.device.write(AGREEMENTS_PATH, initial)
  await a.repo.commitWrite([AGREEMENTS_PATH], "seed", author)
  await sync()
  return { a: a.repo, b: b.repo, sync }
}

export function interrupt(repo: GitMemoryRepo, boundary: string) {
  const index = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
  const work = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
  let reached = false
  function stop(at: string) {
    if (at !== boundary) return
    reached = true
    repo.pathState.writeIndexIfIdentity = index
    repo.pathState.writeWorktreeIfIdentity = work
    throw new Error("power cut")
  }
  repo.pathState.writeIndexIfIdentity = async (...args) => {
    stop("HEAD")
    const result = await index(...args)
    stop("index")
    stop("index " + args[0])
    return result
  }
  repo.pathState.writeWorktreeIfIdentity = async (...args) => {
    const result = await work(...args)
    stop(args[0])
    return result
  }
  return () => expect(reached).toBe(true)
}

export async function killWriter(repo: GitMemoryRepo, step: string, input: object, expectedQuote?: string) {
  const script = join(import.meta.dir, "publication-kill.test-support.ts")
  const args = JSON.stringify({ dir: repo.dir, step, ...input })
  const child = spawn(process.execPath, [script, args], { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(child, "exit")
  const output = createInterface({ input: child.stdout })
  try {
    const { value, done } = await output[Symbol.asyncIterator]().next()
    if (done) throw Error("Writer exited before " + step)
    const message: { at: string; displayed?: string[]; recovery?: FactsApplyRecovery } = JSON.parse(value)
    expect(message.at).toBe(step)
    if (expectedQuote) {
      expect(message.displayed).toHaveLength(1)
      expect(message.displayed?.[0]).toContain(expectedQuote)
    }
    // The second process may read at every boundary, but cannot take the writer's place.
    expect((await readLedger(repo)).bad).toEqual([])
    await expect(command(repo, { op: "ack", id })).rejects.toMatchObject({ name: "LockContentionError" })
    return message.recovery
  } finally {
    output.close()
    child.kill("SIGKILL")
    await exited
    expect(child.signalCode).toBe("SIGKILL")
  }
}

export async function commitDraft(repo: GitMemoryRepo) {
  await writeFile(join(repo.dir, "draft"), "My draft\n")
  await repo.git.run(["add", "draft"])
  await repo.git.run([
    "-c",
    "user.name=Owner",
    "-c",
    "user.email=owner@example.org",
    "commit",
    "--only",
    "-m",
    "Draft",
    "--",
    "draft",
  ])
}

export async function unstageHeldList(repo: GitMemoryRepo, retry: () => Promise<unknown>) {
  const staged = await repo.pathState.capture(AGREEMENTS_PATH)
  const head = await repo.head()
  await expect(retry()).rejects.toThrow(AGREEMENTS_PATH)
  expect(await repo.head()).toBe(head)
  expect(await repo.pathState.capture(AGREEMENTS_PATH)).toEqual(staged)
  await repo.git.run(["restore", "--staged", "--", AGREEMENTS_PATH])
}
