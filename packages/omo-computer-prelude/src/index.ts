import { helperNames, preludeJs, preludePython } from "./assets.generated.ts"

/** Generated JS and Python kernel globals of the computer-use v3 SDK. */
export const packageName = "@oh-my-opencode/omo-computer-prelude" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [] as const

/** What a host registers as the `computer` tool's kernel prelude: one source per eval kernel language. */
export const computerPreludeAssets = { js: preludeJs, python: preludePython, helpers: helperNames } as const
