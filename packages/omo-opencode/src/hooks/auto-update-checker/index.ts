export { createAutoUpdateCheckerHook } from "./hook"

export { isPrereleaseVersion, isDistTag, isPrereleaseOrDistTag, extractChannel } from "./version-channel"

export { invalidatePackage } from "./cache"
export type { UpdateCheckResult, AutoUpdateCheckerOptions } from "./types"
