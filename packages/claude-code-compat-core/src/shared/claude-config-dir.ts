import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join } from "node:path"

export function getClaudeConfigDir(): string {
  const envConfigDir = process.env.CLAUDE_CONFIG_DIR
  if (envConfigDir) {
    return envConfigDir
  }

  return join(process.env.HOME || process.env.USERPROFILE || userHomeDir(), ".claude")
}
