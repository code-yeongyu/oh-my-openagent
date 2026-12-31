import { expect, onTestFinished } from "bun:test"
import { randomUUID } from "node:crypto"
import { GitMemoryRepo } from "../git"
import { makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { AGREEMENTS_PATH } from "./types"
import { changeLedger } from "./ledger"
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
export async function devices() {
  const server = new FakeSyncServer()
  const open = async (name: string) => {
    const device = await makeDevice(server, name, undefined, { realStore: true })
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
  const git = repo.git.run.bind(repo.git)
  const index = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
  const work = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
  function stop(at: string) {
    if (at !== boundary) return
    repo.git.run = git
    repo.pathState.writeIndexIfIdentity = index
    repo.pathState.writeWorktreeIfIdentity = work
    throw new Error("power cut")
  }
  repo.git.run = async (args, ...options) => {
    const result = await git(args, ...options)
    if (args.includes("update-ref") && boundary === "HEAD") {
      const status = repo.statusAfterSwapRecovery.bind(repo)
      repo.statusAfterSwapRecovery = async () => {
        repo.statusAfterSwapRecovery = status
        stop("HEAD")
        return status()
      }
    }
    return result
  }
  repo.pathState.writeIndexIfIdentity = async (...args) => {
    const result = await index(...args)
    stop("index")
    return result
  }
  repo.pathState.writeWorktreeIfIdentity = async (...args) => {
    const result = await work(...args)
    stop(args[0])
    return result
  }
}
