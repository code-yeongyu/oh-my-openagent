import type { OmoPrincipal } from "../contract"
import type { OmoFailure, RootCallKey } from "../contract"
import { type MatrixLine, PRINCIPAL_MATRIX } from "../contract/principal-matrix"
import { agentMarkerSet } from "../terminal-check/agent-markers"

// The agent-session gate (the r3 LEAD's ruling on the principal table, 2026-11-29): a root keeps the principal it was
// built for, and a row that needs a person's intent is refused even to a script while the process runs under an agent
// session marker (5.1's markers, read from the process environment the public entry passes, never from a caller option).

type Input = Readonly<Record<string, unknown>>
type Applies = (input: Input, facts: GateFacts) => boolean

export type GateFacts = { readonly callerOrigin: boolean }

const ALWAYS: Applies = () => true

const DEFAULT_SECTIONS: readonly string[] = ["4.2", "4.3", "4.4"]

/**
 * A default line whose cell depends on an input or a root fact applies only when that holds; the lines below say how
 * to read it. A conditioned default line without one is gated for every call of its rows, the stricter answer.
 */
const CONDITIONS: Readonly<Record<string, Applies>> = {
  "sign-in-replace": (input) => input["replace"] === true,
  origin: (_input, facts) => facts.callerOrigin,
  // devices.enroll's routes, one line each; a call without `via` takes the code route. An invite that spends a person's
  // enrollment grant is the enroll-grant line's, which the r3 LEAD exempted below.
  enroll: (input) => input["via"] !== "invite",
  "enroll-invite": (input) => input["via"] === "invite" && input["grant"] === undefined,
}

/** Calls a default line covers beyond its rows: every account call carries this device's credentials to the origin. */
const EXTRA_ROWS: Readonly<Record<string, readonly RootCallKey[]>> = {
  origin: ["account.devices", "devices.rename"],
}

const NAMED_LINES: Readonly<Record<string, { readonly rows: readonly RootCallKey[]; readonly applies: Applies }>> = {
  // Wider than the caller's own approval mode: an agent session's own mode is not known to the root, so any mode but
  // the narrowest is treated as wider.
  "create-wider-mode": {
    rows: ["threads.create"],
    applies: (input) => input["permission_preset"] !== undefined && input["permission_preset"] !== "ask",
  },
  // Registering loads a module into the host; calling a public op of a registered extension stays open.
  extension: { rows: ["threads.extensions.register"], applies: ALWAYS },
}

/**
 * Default lines the r3 LEAD exempted from the gate; each needs that ruling. enroll-grant: an enroll via invite that spends
 * a person's enrollment grant is admitted in an agent session, the person-minted, bounded grant being the authorization
 * and the service enforcing its bounds; enroll without one and devices.revoke stay a person's.
 */
export const GATE_EXCEPTIONS: readonly string[] = ["enroll-grant"]

const needsPerson = (line: MatrixLine): boolean =>
  line.cells.script.outcome === "allow" && line.cells.session.outcome === "refuse"

export const GATED_LINES: readonly {
  readonly line: MatrixLine
  readonly rows: readonly RootCallKey[]
  readonly applies: Applies
}[] = PRINCIPAL_MATRIX.flatMap((line) => {
  const named = NAMED_LINES[line.slug]
  if (named !== undefined) return [{ line, ...named }]
  if (!DEFAULT_SECTIONS.includes(line.section) || !needsPerson(line) || GATE_EXCEPTIONS.includes(line.slug)) return []
  const rows = [...(line.rows as readonly RootCallKey[]), ...(EXTRA_ROWS[line.slug] ?? [])]
  return [{ line, rows, applies: CONDITIONS[line.slug] ?? ALWAYS }]
})

const refusal = (call: RootCallKey, line: MatrixLine): OmoFailure["error"] => ({
  code: "sender_not_allowed",
  message: `${call} needs a person's intent and is refused in an agent session (security design ${line.section}).`,
  next_action: "Run it yourself in a terminal, outside an agent session.",
  details: { reason: "agent_session" },
})

export type CallGate = (input: Input) => OmoFailure["error"] | undefined | Promise<OmoFailure["error"] | undefined>

export function agentGates(
  markerEnv: Readonly<Record<string, string | undefined>>,
  facts: GateFacts,
): ReadonlyMap<RootCallKey, CallGate> {
  const gates = new Map<RootCallKey, CallGate>()
  if (!agentMarkerSet(markerEnv)) return gates
  for (const { line, rows, applies } of GATED_LINES)
    for (const call of rows) {
      const before = gates.get(call)
      gates.set(call, (input) => before?.(input) ?? (applies(input, facts) ? refusal(call, line) : undefined))
    }
  return gates
}

/** X1b supplies the trusted connector sender. This guard can only refuse; a permitted request still reaches the unbuilt call. */
export function connectorCreateGate(
  principal: OmoPrincipal,
  readMode: (() => string | undefined) | undefined,
  gates: ReadonlyMap<RootCallKey, CallGate> = new Map(),
): ReadonlyMap<RootCallKey, CallGate> {
  if (principal.kind !== "connector") return gates
  const out = new Map(gates),
    prior = gates.get("threads.create")
  out.set("threads.create", async (input) => {
    const blocked = await prior?.(input)
    if (blocked) return blocked
    if (input.permission_preset === undefined) return undefined
    const file = await import("#omo-thread-session-runtime").then(
      ({ threadOperations }) => threadOperations,
      () => undefined,
    )
    if (!file)
      return {
        code: "scope_denied",
        message: "The trusted connector preset is unavailable.",
        next_action: "Restore the installation and retry.",
        details: { reason: "permission_preset_unavailable" },
      }
    const threadOperations = file
    return threadOperations.checkConnectorPreset(input.permission_preset, readMode)
  })
  return out
}
