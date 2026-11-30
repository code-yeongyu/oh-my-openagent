import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"

import type { ConfigFiles } from "./types"

export const NODE_CONFIG_FILES: ConfigFiles = { existsSync, readFileSync, lstatSync, realpathSync }
