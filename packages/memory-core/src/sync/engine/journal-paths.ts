import { join } from "node:path"

/** The sync engine's journal directory inside a memory repository's git directory. */
export const journalDir = (gitDir: string): string => join(gitDir, "omo-sync")

/** The engine state each cycle writes into its journal directory, which a status surface reads without the engine. */
export const engineStateFile = (journal: string): string => join(journal, "state.json")
