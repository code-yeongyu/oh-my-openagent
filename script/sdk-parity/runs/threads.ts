import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns([
  "threads.extensions.call",
  "threads.extensions.register",
  "threads.devices",
  "threads.harnesses",
  "threads.locate",
  "threads.messages",
  "threads.release",
  "threads.adopt",
  "threads.handoff",
  "threads.follow",
  "threads.aliases.resolve",
  "threads.aliases.set",
  "threads.aliases.clear",
  "threads.rename",
  "threads.resume",
  "threads.retract",
  "threads.resolve",
  "threads.interrupt",
  "threads.setModel",
  "threads.unload",
])
