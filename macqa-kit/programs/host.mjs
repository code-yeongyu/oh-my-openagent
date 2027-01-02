// The host that row 11 and 12 kill, or whose engine they kill: it types a long text into a window in the foreground.
// usage: bun host.mjs <engine> <source tree> <window>

import { startEngine } from "../lib/engine.mjs"

const [command, source, target] = process.argv.slice(2)
const engine = await startEngine({ command, source, backend: process.env.MACQA_BACKEND })
const say = (fact) => console.log(JSON.stringify(fact))
say({ engine: engine.pid })
await engine.call("control.grant", { reason: "real-Mac check", confirmationId: "macqa" })
await engine.call("capture", { target })
await engine.call("move", { target, x: 20, y: 60, delivery: "foreground" })
say({ entered: true })
await engine.call("typeText", { target: "desktop", text: "a".repeat(20_000) }).then(
  () => say({ typed: "all" }),
  (error) => say({ ended: error.message }),
)
await engine.close()
