// Says of its computer what the first argument holds. Anything but the handshake and a diagnosis ends it with code 9,
// so a test sees when more was asked of it. The second argument is what it answers when it is opened as a session. The
// third names a file for its process id, whether it could see a consent file, and every method it was sent. Its stop is
// taken back with the token it gave out when it was opened, and with an empty one before that.
import { existsSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [diagnosis, session, notes] = process.argv.slice(2).map((text) => JSON.parse(text))
const hasConsent = existsSync(process.env.OMO_COMPUTER_CONSENT_FILE ?? "")
const methods = []
let isStopped = diagnosis?.suspended === true
let token = ""
const LIMIT = 65_536
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const replies = {
  "engine.hello": {
    protocolVersion: "1",
    abi: "omo-computer/1",
    limits: { maxRequestBytes: LIMIT, maxResponseBytes: LIMIT, maxFrameBytes: LIMIT },
  },
  ...session,
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  methods.push(method)
  if (notes !== undefined) writeFileSync(notes, JSON.stringify({ pid: process.pid, hasConsent, methods }))
  if (method === "diagnose") {
    if (diagnosis !== null) return send({ id, result: diagnosis.reply })
    return send({ id, error: { code: -32601, message: "Method not found", data: { method } } })
  }
  if (method === "stopPath.status") return send({ id, result: { suspended: isStopped } })
  if (method === "stopPath.resume") {
    if (params.token !== token) return send({ id, error: { code: -32000, message: "PermissionDenied" } })
    isStopped = diagnosis.keepsStop === true
    return send({ id, result: { suspended: isStopped } })
  }
  if (!(method in replies)) process.exit(9)
  if (method === "session.open") token = replies[method].resumeToken ?? ""
  send({ id, result: replies[method] })
})
