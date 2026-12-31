import { GitMemoryRepo } from "../git"
import { applyFactsRecovery } from "../facts/recovery"
import { decideCommand } from "./decide"
import { changeLedger } from "./ledger"

const { dir, step, plan, command } = JSON.parse(process.argv[2] ?? "")
const repo = new GitMemoryRepo({ dir, agentId: "kill" })
const author = { agentId: "kill", authorName: "Fixture" }
let writes = 0
const stop = () => {
  if (++writes === step) process.kill(process.pid, "SIGKILL")
}
const git = repo.git.run.bind(repo.git)
repo.git.run = async (args, ...rest) => {
  const result = await git(args, ...rest)
  if (args.includes("update-ref")) stop()
  return result
}
const index = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
repo.pathState.writeIndexIfIdentity = async (...args) => {
  const result = await index(...args)
  stop()
  return result
}
const work = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
repo.pathState.writeWorktreeIfIdentity = async (...args) => {
  const result = await work(...args)
  stop()
  return result
}
if (plan) await applyFactsRecovery(repo, plan, 2, author)
else await changeLedger(repo, author, (ops) => decideCommand(ops, command, 1800000000000))
throw new Error("Did not reach write " + step)
