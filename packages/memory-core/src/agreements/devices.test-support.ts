import { join } from "node:path"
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
export const sentAt = date + "T10:00:00Z"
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
    return result
  }
  repo.pathState.writeWorktreeIfIdentity = async (...args) => {
    const result = await work(...args)
    stop(args[0])
    return result
  }
  return () => expect(reached).toBe(true)
}

export async function killWriter(repo: GitMemoryRepo, step: string, input: object) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "publication-kill.test-support.ts"),
      JSON.stringify({ dir: repo.dir, step, ...input }),
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  )
  try {
    const { value } = await child.stdout.getReader().read()
    const message: { at: string; recovery?: FactsApplyRecovery } = JSON.parse(new TextDecoder().decode(value))
    expect(message.at).toBe(step)
    // The second process may read at every boundary, but cannot take the writer's place.
    expect((await readLedger(repo)).bad).toEqual([])
    await expect(command(repo, { op: "ack", id })).rejects.toMatchObject({ name: "LockContentionError" })
    return message.recovery
  } finally {
    child.kill("SIGKILL")
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
  }
}
