import {
  GitMemoryRepo,
  MemoryStaleReadError,
  MemoryToolError,
  parseClaimReceipt,
  runMemoryTool,
  type MemoryToolProvenance,
  type MemoryToolResult,
  type RunMemoryToolOptions,
} from "@oh-my-opencode/memory-core"

interface MemoryWriteInput extends Omit<RunMemoryToolOptions, "repo"> {
  readonly repoDir: string
  readonly provenanceInput: unknown
}

type MemoryWriteOutcome =
  | { readonly kind: "written"; readonly result: MemoryToolResult }
  | { readonly kind: "failed"; readonly message: string; readonly errorCode?: "stale_read" }

export async function runMemoryWrite({ repoDir, provenanceInput, ...input }: MemoryWriteInput): Promise<MemoryWriteOutcome> {
  try {
    const provenance = readToolProvenance(provenanceInput)
    // Git errors must originate in the same bundle as the write engine's instanceof checks.
    const repo = new GitMemoryRepo({ dir: repoDir, agentId: input.params.author.agentId })
    const result = await runMemoryTool({
      ...input,
      repo,
      params: { ...input.params, ...(provenance === undefined ? {} : { provenance }) },
    })
    return { kind: "written", result }
  } catch (error) {
    // The bundled sidecar and main entry have separate copies of the memory-core classes.
    if (error instanceof MemoryStaleReadError) return { kind: "failed", message: error.message, errorCode: "stale_read" }
    if (error instanceof MemoryToolError) return { kind: "failed", message: error.message }
    throw error
  }
}

function readToolProvenance(value: unknown): MemoryToolProvenance | undefined {
  if (!isRecord(value) || !isRecord(value.provenance)) return undefined
  const provenance = value.provenance
  if (
    typeof provenance.sessionId !== "string" ||
    provenance.sessionId.length === 0 ||
    typeof provenance.userTurns !== "number" ||
    !Number.isSafeInteger(provenance.userTurns) ||
    provenance.userTurns < 0
  )
    return undefined
  const claim = parseClaimReceipt(provenance.claim)
  return { sessionId: provenance.sessionId, userTurns: provenance.userTurns, ...(claim === undefined ? {} : { claim }) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
