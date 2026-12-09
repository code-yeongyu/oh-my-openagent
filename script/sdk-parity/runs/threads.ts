import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns([
  "threads.extensions.call",
  "threads.extensions.register",
  "threads.extensions.sessionCall",
  "threads.extensions.sessionOps",
  "threads.devices",
  "threads.harnesses",
  "threads.locate",
  "threads.release",
  "threads.rename",
  "threads.resume",
  "threads.retract",
  "threads.resolve",
  "threads.handoff",
  "threads.setModel",
  "threads.interrupt",
  "threads.close",
  "threads.setReasoning",
  "threads.read",
  "threads.archive",
  "threads.list",
])
