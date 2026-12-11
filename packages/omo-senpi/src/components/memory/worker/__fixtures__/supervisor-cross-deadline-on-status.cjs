// Preloaded into the child bootstrap: right after it reports the model's final status on fd 3, the
// injected clock reaches the hard deadline, so the deadline crosses during exit publication.
const fs = require("node:fs")
const { join } = require("node:path")

const clockDir = process.env.OMO_MEMORY_SUPERVISOR_CLOCK_PATH
const deadline = process.env.OMO_MEMORY_SUPERVISOR_TEST_CROSS_DEADLINE_AT
if (process.argv.includes("--child-bootstrap") && clockDir !== undefined && deadline !== undefined) {
  const writeSync = fs.writeSync
  fs.writeSync = function crossDeadlineAfterFinalStatus(fd, data, ...rest) {
    try {
      return writeSync.call(this, fd, data, ...rest)
    } finally {
      // With the supervisor gone the write fails with EPIPE, which the bootstrap tolerates: cross either way.
      if (fd === 3 && typeof data === "string" && !data.includes('"MODEL_PID"')) {
        const sequence = String(fs.readdirSync(clockDir).length).padStart(6, "0")
        fs.writeFileSync(join(clockDir, `${sequence}-${deadline}`), "")
      }
    }
  }
}
