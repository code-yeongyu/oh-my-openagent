import { connect } from "node:net"

// Hold the real supervisor until cleanup releases its connection, then retain cwd/stderr for 500ms.
const exit = process.exit
process.exit = (code) => {
  if (code !== 0) return exit(code)
  const socket = connect(Number(process.env.REFLECTION_SLOT_TEST_PORT), "127.0.0.1")
  socket.once("connect", () => socket.write(`${process.env.REFLECTION_SLOT_TEST_ID}-supervisor\n`))
  socket.resume()
  socket.once("end", () => {
    socket.end()
    setTimeout(() => exit(code), 500)
  })
  socket.once("error", (error) => {
    throw error
  })
  return undefined as never
}
await import("../memory-run-supervisor")
