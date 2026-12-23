// Says of its computer what the first argument holds. Anything but the handshake and a diagnosis ends it with code 9,
// so a test sees when more was asked of it. The second argument is what it answers when it is opened as a session.
import { createInterface } from "node:readline"

const [diagnosis, session] = process.argv.slice(2).map((text) => JSON.parse(text))
const LIMIT = 65_536
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const replies = {
  "engine.hello": {
    protocolVersion: "1",
    abi: "omo-computer/1",
    limits: { maxRequestBytes: LIMIT, maxResponseBytes: LIMIT, maxFrameBytes: LIMIT },
  },
  "stopPath.status": { suspended: diagnosis?.suspended === true },
  ...session,
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line)
  if (method === "diagnose") {
    if (diagnosis !== null) return send({ id, result: diagnosis.reply })
    return send({ id, error: { code: -32601, message: "Method not found", data: { method } } })
  }
  if (!(method in replies)) process.exit(9)
  send({ id, result: replies[method] })
})
