import { recordHostExits } from "../../host-exit-record"

// Stands in for a compiled host process: the recorder is armed at boot exactly as the compiled entry arms it, then the
// engine's own exit path (or none) decides how the process ends. "ready" on stdout tells the test it may act.
const [agentDir, mode] = process.argv.slice(2)
if (agentDir === undefined || mode === undefined) process.exit(2)
recordHostExits({
  role: "supervisor",
  args: ["--internal-rpc-host-supervisor", "--socket", "/tmp/fixture.sock"],
  agentDir,
  version: "9.9.9",
})
// The engine's handlers: senpi's supervisor and socket host end a SIGTERM with 143 and a SIGHUP with 129.
if (mode === "engine") {
  process.on("SIGTERM", () => process.exit(143))
  process.on("SIGHUP", () => process.exit(129))
}
process.stdout.write("ready\n")
if (mode === "crash") setTimeout(() => {
  throw new Error("forced host crash")
}, 0)
else if (mode === "exit0") process.exit(0)
else setInterval(() => {}, 60_000)
