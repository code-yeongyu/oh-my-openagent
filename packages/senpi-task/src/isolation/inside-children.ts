/**
 * Children that run inside this process, by the clone they work in. They have no pid and no host session to ask, and
 * another session of the same process has no handle for them, so whether one still runs is kept here for all of them.
 */
const turns = new Set<string>()
const sessions = new Set<string>()

export const insideChildStarted = (baseDir: string): void => {
  turns.add(baseDir)
  sessions.add(baseDir)
}
export const insideTurnEnded = (baseDir: string): void => void turns.delete(baseDir)
export const insideSessionEnded = (baseDir: string): void => void sessions.delete(baseDir)

/** Its turn has not ended, or its session is still open: a command it left running can write until that closes. */
export const runsInside = (baseDir: string): boolean => turns.has(baseDir) || sessions.has(baseDir)
