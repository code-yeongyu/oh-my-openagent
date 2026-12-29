import { validatePluginConfig } from "../../../config/validate"
import type { OmoConfig } from "./model-resolution-types"

export function loadOmoConfig(): OmoConfig {
  const { agents, categories } = validatePluginConfig(process.cwd()).config
  return { agents, categories }
}
