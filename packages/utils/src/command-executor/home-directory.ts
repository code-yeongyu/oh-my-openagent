import { userHomeDir } from "../home-directory"

export function getHomeDirectory(): string {
  return process.env.HOME || process.env.USERPROFILE || userHomeDir()
}
