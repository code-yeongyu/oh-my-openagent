import { InProcessRunner } from "../../in-process"
import type { ChildSession } from "../child-handle"
import {
  acceptsConnections,
  createBuiltinChildMachine,
  loopbackPort,
  openBoundSession,
  watchHttpServers,
} from "./builtin-child"
import { markIdleStart, recordBridgeTimeline, timeline } from "./bridge-timeline"

// #9413, run in its own process so no other test file's module state can hide the bridge: start an
// in-process child that loads the builtin extensions (codemode included), note the bridge ports it
// opened, tear it down the way the runner does, and report which of those ports still accept a
// connection. "ac1" disposes a settled child; "ac3" makes handle construction fail, so the runner
// discards the session unstarted.
// Codemode starts its bridge server lazily, on the first cell of a subprocess (Python) kernel, so each
// child runs one real Python eval cell through its own session before the teardown under test.
const scenario = process.argv[2] === "ac3" ? "ac3" : "ac1"
await recordBridgeTimeline()
const watch = watchHttpServers()
const machine = await createBuiltinChildMachine()
const listening = (): number[] => watch.servers.filter((server) => server.listening).map(loopbackPort)
let bridges: number[] = []
let startError: string | undefined
// The child has no UI to answer a permission ask, so its own approval mode allows the one eval it runs.
const bridgeSpec = (taskId: string) => ({
  ...machine.spec(taskId, "succeeds"),
  ownApprovalMode: { allowTools: ["eval"] },
})
async function openSessionWithBridge(options: Parameters<typeof openBoundSession>[0]) {
  const session = await openBoundSession(options)
  const cell = await session.executeTool("eval", { language: "py", code: "1", summary: "open the codemode bridge" })
  if (cell.isError === true) throw new Error(`the bridge-opening eval cell failed: ${JSON.stringify(cell.content)}`)
  return session
}
if (scenario === "ac1") {
  const runner = new InProcessRunner({ createSession: openSessionWithBridge })
  const handle = await runner.start(bridgeSpec("ac1-child"))
  markIdleStart()
  await handle.waitForIdle()
  bridges = listening()
  timeline(`waitForIdle end, listening bridges=${bridges.length}`)
  await handle.dispose()
  timeline("dispose end")
} else {
  const runner = new InProcessRunner({
    createSession: async (options): Promise<ChildSession> => {
      const session = await openSessionWithBridge(options)
      bridges = listening()
      // The real session with only handle construction made to fail: every other member is bound to it.
      return new Proxy(session, {
        get(target, property) {
          if (property === "subscribe") {
            return () => {
              throw new Error("handle construction failed")
            }
          }
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  })
  startError = await runner.start(bridgeSpec("ac3-child")).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
}
const stillListening = listening()
const stillOpen = (
  await Promise.all(bridges.map(async (port) => ((await acceptsConnections(port)) ? [port] : [])))
).flat()
for (const server of watch.servers) {
  server.closeAllConnections()
  server.close()
}
watch.stop()
machine.cleanup()
// Exit only once the line is flushed: on Windows a write to a pipe completes asynchronously, and
// process.exit() would drop it. The explicit exit still ends the run if a leaked handle would keep it alive.
process.stdout.write(
  `${JSON.stringify({ bridges: bridges.length, stillListening: stillListening.length, stillOpen: stillOpen.length, startError })}\n`,
  () => process.exit(0),
)
