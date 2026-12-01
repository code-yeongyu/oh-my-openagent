import { createConnection } from "node:net"

// Stands in for the engine CLI: it hands its argv and the host-ensure env vars to the test's control socket,
// prints the JSON line the test answers with, and exits with the code the test names.
const control = process.env.FAKE_ENGINE_CLI_CONTROL
if (control === undefined) process.exit(2)
const socket = createConnection(control)
socket.on("connect", () =>
  socket.write(
    `${JSON.stringify({
      argv: process.argv.slice(2),
      env: {
        OMO_AGENT_DIR: process.env.OMO_AGENT_DIR,
        SENPI_RPC_HOST_IDLE_EXIT_MS: process.env.SENPI_RPC_HOST_IDLE_EXIT_MS,
        SENPI_RPC_HOST_COLD_START: process.env.SENPI_RPC_HOST_COLD_START,
        OMO_CONTEXT_FILES_AGENT_DIR_ONLY: process.env.OMO_CONTEXT_FILES_AGENT_DIR_ONLY,
        OMO_CONTEXT_FILES_STOP_AT: process.env.OMO_CONTEXT_FILES_STOP_AT,
        FAKE_ENGINE_CLI_ROLE: process.env.FAKE_ENGINE_CLI_ROLE,
      },
    })}\n`,
  ),
)
let buffer = ""
socket.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8")
  const newline = buffer.indexOf("\n")
  if (newline < 0) return
  const reply = JSON.parse(buffer.slice(0, newline)) as { readonly line: unknown; readonly exit: number }
  process.stdout.write(`${JSON.stringify(reply.line)}\n`)
  process.exitCode = reply.exit
  socket.end()
})
