import { closeSync, openSync, unlinkSync, writeSync } from "node:fs"

// Simulate the post-abort append. An abrupt exit leaves the synthetic
// ownership marker behind. EOF lets us finish the write and release it.
const marker = process.argv[2]
const fd = openSync(marker, "wx", 0o600)
process.stdin.on("end", () => {
  closeSync(fd)
  unlinkSync(marker)
  writeSync(1, "released\n")
})
process.stdin.resume()
writeSync(1, "held\n")
