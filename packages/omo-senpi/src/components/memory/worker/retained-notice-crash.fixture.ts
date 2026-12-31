import { spyOn } from "bun:test"
import { join } from "node:path"

import * as fs from "@oh-my-opencode/memory-core/fs"
import { recordReflectionCompletion, type ReflectionLiveSession } from "./completion"
import { createRetainedSession } from "./retained-session"

// Exit the process, including while it owns the delivery lock. An exception would release it.
const [input, stop] = process.argv.slice(2)
if (!input || !stop) throw new Error("Expected a fixture and a crash checkpoint")
const { record, context, completionsDir } = JSON.parse(fs.readFileSync(input, "utf8"))
const checkpoint = (step: string) => {
  if (stop === step) process.exit(86)
}
const rename = fs.rename
let writes = 0
spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
  const step =
    to === join(completionsDir, record.runId + ".json")
      ? ++writes === 1
        ? "record"
        : "mark"
      : to === join(record.retainedFolder, "notified.json")
        ? "receipt"
        : undefined
  if (step) checkpoint("before " + step)
  await rename(from, to, admit)
  if (step) checkpoint("after " + step)
})

let leaf: unknown
const live: ReflectionLiveSession = {
  sessionId: "interrupted",
  identityContext: context,
  api: {
    registerEntryRenderer() {},
    appendEntry(customType, data) {
      checkpoint("before append")
      leaf = { type: "custom", customType, data }
      fs.writeFileSync(input + ".entries", JSON.stringify(leaf) + "\n", { flag: "a" })
      checkpoint("after append")
    },
  },
  retainedSession: createRetainedSession(
    {
      sessionManager: {
        async getLeafEntry() {
          checkpoint("read back")
          return leaf
        },
      },
    },
    () => true,
  ),
}
await recordReflectionCompletion(completionsDir, record, live)
