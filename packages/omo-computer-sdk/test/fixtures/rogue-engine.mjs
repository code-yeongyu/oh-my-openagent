// Opens like an engine, then misbehaves the way the typed text names.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

const mode = process.argv[2]
const LIMIT = 4096
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const report = {
  auditIds: ["rogue"],
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
}
const hello = {
  protocolVersion: "1",
  abi: mode === "old-abi" ? "omo-computer/2" : "omo-computer/1",
  limits: { maxRequestBytes: LIMIT, maxResponseBytes: LIMIT, maxFrameBytes: LIMIT },
}

if (mode === "ignores-eof") setInterval(() => {}, 1 << 30)

let revokes = 0
let messages = 0
const refuse = (id, data) => send({ id, error: { code: -32017, message: "Cancelled", data: { code: "Cancelled", ...data } } })
const text = {
  "not-back": (id) => refuse(id, { spaceRestoration: "failed" }),
  "key-down": (id) => refuse(id, { inputStillDown: true }),
  background: (id) => send({ id, result: { ...report, route: "background_window" } }),
  revokes: (id) => send({ id, result: { ...report, route: "background_window", note: String(revokes) } }),
  messages: (id) => send({ id, result: { ...report, note: String(messages) } }),
  hang() {},
  exit() {
    process.stderr.write("rogue gave up", () => process.exit(3))
  },
  garbage: () => process.stdout.write("not json\n"),
  "wrong-shape": (id) => send({ id, result: { ...report, effect: "invented" } }),
  "wrong-id": (id) => send({ id: id + 100, result: report }),
  endless: () => process.stdout.write("x".repeat(LIMIT + 1)),
  "at-limit": (id) => {
    const empty = JSON.stringify({ jsonrpc: "2.0", id, result: { ...report, note: "" } }).length
    send({ id, result: { ...report, note: "x".repeat(LIMIT - empty) } })
  },
  twice: (id) => {
    send({ id, result: report })
    send({ id, result: report })
  },
  grandchild: (id) => {
    // Detached, or on Windows Node ends it together with this process, and nothing holds the output open any more.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
      detached: true,
      stdio: ["ignore", "inherit", "ignore"],
      windowsHide: true,
    })
    send({ id, result: { ...report, note: String(child.pid) } })
  },
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  if (mode === "silent") return
  if (method === "engine.hello") return send({ id, result: hello })
  if (method === "observe" || method.startsWith("ax.")) {
    return send({ id, result: JSON.parse(params.target ?? params.ref) })
  }
  if (method === "control.revoke") {
    revokes += 1
    if (mode === "keeps-desktop") return
    if (mode === "holds-key") return refuse(id, { code: "InputFailed" })
    if (mode === "loses-desktop") return send({ id, error: { code: -32000, message: "FocusRestoreFailed", data: {} } })
  }
  if (method === "control.userMessage") messages += 1
  if (method === "stopPath.status") return send({ id, result: { suspended: mode === "stopped" } })
  if (method !== "typeText") return id === undefined || send({ id, result: null })
  const act = text[params.text]
  if (act) act(id)
  else send({ id, result: report })
})
