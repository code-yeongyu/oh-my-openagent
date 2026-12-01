import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns([
  "threads.extensions.call",
  "threads.extensions.register",
  "threads.devices",
  "threads.harnesses",
  "threads.locate",
  "threads.messages",
  "threads.read",
  "threads.models",
  "threads.release",
  "threads.rename",
  "threads.resume",
  "threads.retract",
  "threads.resolve",
  "threads.interrupt",
  "threads.setModel",
  "threads.unload",
])
