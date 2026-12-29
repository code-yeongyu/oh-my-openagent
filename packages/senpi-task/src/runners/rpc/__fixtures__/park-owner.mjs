import { closeSync, openSync, unlinkSync, writeSync } from "node:fs"

// Simulate the post-abort append. An abrupt exit leaves the synthetic
// ownership marker behind. EOF lets us finish the write and release it.
const marker = process.argv[2]
const fd = openSync(marker, "wx", 0o600)
let released = false
const release = () => {
  if (released) return
  released = true
  closeSync(fd)
  unlinkSync(marker)
  writeSync(1, "released\n")
  // Bun on Windows can report pipe EOF as close without end, and a still-open
  // stdin handle keeps the loop alive; release it so EOF really ends the process.
  process.stdin.destroy()
}
process.stdin.once("end", release)
process.stdin.once("close", release)
process.stdin.once("error", release)
process.stdin.resume()
writeSync(1, "held\n")
