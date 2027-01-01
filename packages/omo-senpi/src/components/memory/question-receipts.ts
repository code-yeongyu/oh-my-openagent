import type { pickAgreementQuestions } from "@oh-my-opencode/memory-core"

type Line = NonNullable<ReturnType<typeof pickAgreementQuestions>>["line"]
type Receipt = { line: Line; threshold: number }

// Session binding and the lazy commands sidecar are separate bundles in one process.
const key = Symbol.for("omo.memory.pendingQuestionReceipts")
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Receipt> }
export const pendingQuestionReceipts = (shared[key] ??= new Map<string, Receipt>())
