// The entry of the SDK root's config runtime file (its lazily loaded row "config", next to threads): only what the root
// takes across the boundary, as functions, so the routing, catalog and model-chain code the config core reaches loads on
// the first config call and never with the root.
export { RUNTIME_STAMP } from "../runtime-stamp"
export { installedEngineVersion } from "./engine"
export { explainConfig } from "./explain"
export { readModelSwaps, sessionFileFor } from "./model-swaps"
export { checkPolicy } from "./policy"
export { configStatus } from "./status"
