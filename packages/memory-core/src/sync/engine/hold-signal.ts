// The abort signal of the memory-write lock hold a call runs inside (#16063). holdBounded runs its step inside this
// context, so every git command the sync repository starts for that step (however deep in it) is stopped when the
// step stalls, while the repository object stays the one the engine was given.

import { AsyncLocalStorage } from "node:async_hooks"

export const holdSignal = new AsyncLocalStorage<AbortSignal>()
