import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns([
  "threads.extensions.call",
  "threads.extensions.register",
  "threads.extensions.sessionCall",
  "threads.extensions.sessionOps",
  "threads.locate",
  "threads.release",
  "threads.receipt",
  "threads.rename",
  "threads.resume",
  "threads.resolve",
  "threads.handoff",
  "threads.setModel",
  "threads.interrupt",
  "threads.close",
  "threads.setReasoning",
  "threads.readAfterWait",
  "threads.read",
  "threads.archive",
  "threads.list",
])
