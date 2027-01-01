import { GitMemoryRepo } from "../git"
import { applyFactsBatch, type FactsBatch } from "../facts/extraction"
import type { FactsApplyRecovery } from "../facts/mutation-plan"
import { decideCommand, type AgreementCommand, type Decision } from "./decide"
import { renderChange, ledgerInput } from "./images"
import { spyOn } from "bun:test"
import { deliverAgreementQuestions } from "./question-delivery"
import * as publication from "./publication"
import { changeLedger, withLedgerLock } from "./ledger"
import { ledgerPaths } from "./types"

const {
  dir,
  step,
  batch,
  command,
  saved,
  askAt,
  save,
}: {
  dir: string
  step: string
  askAt?: number
  save?: "rule" | "recovery"
  batch?: FactsBatch
  saved?: FactsApplyRecovery
  command?: AgreementCommand
} = JSON.parse(process.argv[2] ?? "")
const repo = new GitMemoryRepo({ dir, agentId: "kill" })
const author = { agentId: "kill", authorName: "Fixture" }
const displayed: string[] = []
let recovery: FactsApplyRecovery | undefined
async function pause(at: string) {
  if (at !== step) return
  console.log(JSON.stringify({ at, recovery, displayed }))
  await Bun.stdin.text()
  throw new Error("parent closed the pipe without killing writer")
}
const result = repo.git.result.bind(repo.git)
repo.git.result = async (args, ...rest) => {
  const output = await result(args, ...rest)
  if (args.includes("update-index")) await pause("private index")
  return output
}
const git = repo.git.run.bind(repo.git)
repo.git.run = async (args, ...rest) => {
  if (args.includes("update-ref")) await pause("before HEAD")
  const result = await git(args, ...rest)
  if (args.includes("read-tree")) await pause("read tree")
  if (args.includes("write-tree")) await pause("write tree")
  if (args.includes("commit-tree")) await pause("commit tree")
  if (args.includes("update-ref")) await pause("HEAD")
  if (args.includes("commit")) await pause("facts commit")
  return result
}
const index = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
repo.pathState.writeIndexIfIdentity = async (...args) => {
  const result = await index(...args)
  await pause("index " + (ledgerPaths.includes(args[0]) ? args[0] : "note"))
  return result
}
const work = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
repo.pathState.writeWorktreeIfIdentity = async (...args) => {
  const result = await work(...args)
  await pause("work " + (ledgerPaths.includes(args[0]) ? args[0] : "note"))
  return result
}
if (askAt !== undefined) {
  const original = publication.publish
  const observer = spyOn(publication, "publish").mockImplementation((repo, author, change, released, options) =>
    original(repo, author, change, released, { ...options, after: pause }),
  )
  try {
    await deliverAgreementQuestions(repo, undefined, {
      threshold: 3,
      now: () => askAt,
      korean: false,
      show(line) {
        displayed.push(line)
        return true
      },
    })
  } finally {
    observer.mockRestore()
  }
} else if (save) {
  await withLedgerLock(repo, undefined, () =>
    publication.publish<Decision>(
      repo,
      author,
      save === "recovery"
        ? undefined
        : async (before) => {
            if (!command) throw Error("Missing test command")
            const value = decideCommand(ledgerInput(before).ops, command, 1800000000000)
            return { value, images: renderChange(before, value), message: "Record agreement" }
          },
      undefined,
      { after: pause },
    ),
  )
} else if (batch)
  await applyFactsBatch(repo, batch, author, {
    ...(saved && { recovery: saved }),
    publishRecovery: async (plan) => {
      recovery = plan
      await pause("plan")
    },
  })
else if (command) await changeLedger(repo, author, (ops) => decideCommand(ops, command, 1800000000000))
throw new Error("Did not reach write " + step)
