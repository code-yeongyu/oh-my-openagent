// @ts-check
import { describeReadFailure } from "./read-failure.js"

/**
 * How both editions' entries end a command that failed with an error nothing else answered (#15001): one line naming
 * it, exit 1, and the error's stack only under OMO_DEBUG.
 * @param {unknown} error
 * @param {{ env?: NodeJS.ProcessEnv, write?: (line: string) => void }} [io]
 * @returns {number} the exit code
 */
export function reportFatal(error, io = {}) {
  const env = io.env ?? process.env
  const write = io.write ?? ((line) => console.error(line))
  write(`omo: ${error instanceof Error ? error.message : String(error)}`)
  if (env.OMO_DEBUG && error instanceof Error && error.stack !== undefined) write(error.stack)
  return 1
}

/**
 * How both editions end `omo setup` when it throws: setup reads other harnesses' credential files and a runtime's error
 * text can quote them (#10983), so the line names only the failure kind, exit 1. Under OMO_DEBUG the stack's frames
 * follow, never its message line.
 * @param {unknown} error
 * @param {{ env?: NodeJS.ProcessEnv, write?: (line: string) => void }} [io]
 * @returns {number} the exit code
 */
export function reportSetupFatal(error, io = {}) {
  const env = io.env ?? process.env
  const write = io.write ?? ((line) => console.error(line))
  write(`omo setup: ${describeReadFailure(error)}`)
  if (env.OMO_DEBUG && error instanceof Error && error.stack !== undefined) {
    const frames = error.stack.split("\n").filter((line) => line.trimStart().startsWith("at "))
    if (frames.length > 0) write(frames.join("\n"))
  }
  return 1
}
