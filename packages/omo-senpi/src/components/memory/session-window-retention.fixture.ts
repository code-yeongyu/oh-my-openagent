// Run by session-window.test.ts in a process of its own: reads a resumed session's window, drops the branch, collects, and
// prints which of the oldest entries are still alive. The collector scans the machine stack conservatively, so in the test
// process a value left behind by an earlier call could keep the whole branch alive for as long as the test ran (#18000).
import { SessionManager } from "../../senpi-test-runtime"
import { readSessionWindow } from "./session-window"
import { assistantMessage, userMessage } from "./session-window.test-support"

const root = process.argv[2]
if (root === undefined) throw new Error("usage: session-window-retention.fixture.ts <directory>")

const refs: { readonly id: string; readonly ref: WeakRef<object> }[] = []

async function readWindow(directory: string) {
  const writer = SessionManager.create(directory, `${directory}/sessions`)
  for (let index = 0; index < 115; index += 1) {
    writer.appendMessage(userMessage(`question ${index}`))
    writer.appendMessage(assistantMessage(`answer ${index}`))
  }
  const file = writer.getSessionFile()
  if (file === undefined) throw new Error("expected a persisted session file")
  writer.dispose()
  const manager = SessionManager.open(file)

  const ids: string[] = []
  let branchLength = 0
  const proxy = new Proxy(manager, {
    get(target, property) {
      if (property === "getBranch") {
        return async (...args: unknown[]) => {
          const entries = await (target.getBranch as (...a: unknown[]) => Promise<unknown[]>).apply(target, args)
          branchLength = entries.length
          for (const entry of entries) {
            if (entry === null || typeof entry !== "object") continue
            const id = (entry as { id?: unknown }).id
            if (typeof id === "string") ids.push(id)
            refs.push({ id: typeof id === "string" ? id : "", ref: new WeakRef(entry) })
          }
          return entries
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
  const window = await readSessionWindow({ sessionManager: proxy })
  if (window === undefined) throw new Error("expected a session window")
  return { manager, window, branchLength, ids }
}

const { manager, window, branchLength, ids } = await readWindow(root)
await new Promise((resolve) => setTimeout(resolve, 0))
Bun.gc(true)
Bun.gc(true)
const oldest = refs.slice(0, 30)
const alive = oldest.filter((entry) => entry.ref.deref() !== undefined).map((entry) => entry.id)
process.stdout.write(JSON.stringify({ window, branchLength, ids, checked: oldest.length, alive }))
manager.dispose()
