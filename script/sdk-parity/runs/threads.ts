import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns([
  "threads.extensions.call",
  "threads.extensions.register",
  "threads.locate",
  "threads.messages",
  "threads.read",
  "threads.release",
  "threads.rename",
  "threads.resume",
  "threads.resolve",
])
