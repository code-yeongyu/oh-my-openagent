import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"

import type { ConfigFiles } from "./types"

/**
 * The production port. It supplies every stat the config core uses, so the no-link fallback of an optional stat can
 * only ever apply to a test's fake port: a symlink that leaves the sessions tree is always seen and refused here.
 */
export const NODE_CONFIG_FILES: Required<ConfigFiles> = { existsSync, readFileSync, lstatSync, realpathSync }
