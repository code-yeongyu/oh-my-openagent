import { join } from "node:path"
import { writeRunJsonAtomic } from "../run-artifacts"
import { connect } from "node:net"

const runDir = process.env.REFLECTION_SLOT_TEST_RUN_DIR
if (runDir === undefined) throw new Error("slot fixture run directory is required")
await writeRunJsonAtomic(join(runDir, "child-started.json"), { pid: process.pid })

const socket = connect(Number(process.env.REFLECTION_SLOT_TEST_PORT), "127.0.0.1")
socket.once("connect", () => socket.write(`${process.env.REFLECTION_SLOT_TEST_ID}\n`))
socket.resume()
socket.once("end", () => socket.end())
socket.once("error", (error) => {
  throw error
})
