import { type OmoPrincipal, type RootCallKey, type OmoFailure } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { PRINCIPAL_MATRIX } from "../contract/principal-matrix"
/** Called only on a denied thread read/handoff. A more specific refusal still reaches no port. */
export function preciseThreadRefusal(
  principal: OmoPrincipal,
  key: RootCallKey,
  input: Readonly<Record<string, unknown>>,
): OmoFailure["error"] | undefined {
  const slug =
    key === "threads.read" && input.thread === "self"
      ? "self-address"
      : key === "threads.handoff" && input.match === "fuzzy"
        ? "fuzzy-target"
        : undefined
  if (!slug) return undefined
  const cell = PRINCIPAL_MATRIX.find((l) => l.slug === slug)?.cells[principal.kind]
  if (cell?.outcome !== "refuse" || !Object.hasOwn(OMO_CODE_REGISTRY, cell.code)) return undefined
  const code = cell.code as keyof typeof OMO_CODE_REGISTRY
  return {
    code,
    message: `${key} does not allow that input for a ${principal.kind} principal.`,
    next_action: OMO_CODE_REGISTRY[code].next_action,
    details: { principal: principal.kind },
  }
}
