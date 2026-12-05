import { presetWithin, type PermissionPreset } from "../contracts/permission-presets"
import {
  base64url,
  connectorJson,
  connectorPreset,
  connectorScope,
  exactFields,
  harnessId,
  identifier,
  type ConnectorScope,
  uniqueList,
  unsignedInteger,
} from "./connector-grant-format"
import type { ConnectorRegistration } from "./connector-registration"

const CLAIMS = ["iss", "aud", "sub", "lead", "dev", "scp", "har", "pre", "gen", "iat", "exp", "jti"]
const invalid = () => ({ kind: "refused", reason: "invalid_grant" }) as const

type Verification = {
  readonly registration: ConnectorRegistration
  readonly grant: string
  readonly scope: ConnectorScope
  readonly harness?: string
  readonly preset?: PermissionPreset
  /** Snapshot from the trusted store, zero for a known absent floor. Unknown is not zero. */
  readonly minGeneration: number
  /** Verifier clock in epoch milliseconds, like GatewayStore.now. */
  readonly now: () => number
}

/**
 * Verification has no store effects. Before acting, the host must recheck the floor, child custody and limits in
 * its admission transaction. Only that transaction may advance the floor on fully authorized admission.
 */
export async function verifyConnectorGrant(request: Verification) {
  const { grant, registration, minGeneration } = request
  try {
    if (typeof grant !== "string" || grant.length > 16_384) return invalid()
    const parts = grant.split(".")
    if (parts.length !== 3) return invalid()
    const [protectedText, payloadText, signatureText] = parts
    if (protectedText.length > 2048 || signatureText.length !== 86) return invalid()
    const headerBytes = base64url(protectedText)
    const signature = base64url(signatureText)
    if (!headerBytes || !signature) return invalid()
    const header = connectorJson(headerBytes)
    if (
      !exactFields(header, ["alg", "typ", "kid"]) ||
      header.alg !== "EdDSA" ||
      header.typ !== "omo-connector-grant+jwt" ||
      !identifier(header.kid)
    )
      return invalid()
    const payload = base64url(payloadText)
    if (
      !payload ||
      !(await registration.verifySignature(header.kid, signature, Buffer.from(`${protectedText}.${payloadText}`)))
    )
      return invalid()

    const c = connectorJson(payload)
    if (
      !exactFields(c, CLAIMS) ||
      c.iss !== registration.issuer ||
      c.aud !== `omo-thread-host:${registration.realm_id}` ||
      c.sub !== registration.binding ||
      !exactFields(c.lead, ["id", "session"]) ||
      !identifier(c.lead.id) ||
      !identifier(c.lead.session) ||
      !identifier(c.dev) ||
      !identifier(c.jti) ||
      !uniqueList(c.scp, connectorScope) ||
      !uniqueList(c.har, harnessId) ||
      !connectorPreset(c.pre) ||
      !unsignedInteger(c.gen) ||
      !unsignedInteger(c.iat) ||
      !unsignedInteger(c.exp) ||
      c.exp <= c.iat ||
      c.exp - c.iat > 600
    )
      return invalid()
    const ms = request.now()
    if (!unsignedInteger(ms) || !unsignedInteger(minGeneration)) return invalid()
    const now = Math.floor(ms / 1000)
    if (c.iat - now > 60 || now - c.exp >= 60) return invalid()

    if (
      !c.scp.every((scope) => registration.scopes.includes(scope)) ||
      !c.har.every((harness) => registration.harnesses.includes(harness)) ||
      !presetWithin(c.pre, registration.preset_ceiling) ||
      !c.scp.includes(request.scope) ||
      (request.harness !== undefined && !c.har.includes(request.harness)) ||
      (request.preset !== undefined && !presetWithin(request.preset, c.pre))
    )
      return invalid()
    if (c.gen < minGeneration) return { kind: "refused", reason: "generation_below_floor", minGeneration } as const
    return {
      kind: "verified",
      binding: registration.binding,
      lead: { id: c.lead.id, session: c.lead.session },
      device: c.dev,
      generation: c.gen,
      scopes: c.scp,
      harnesses: c.har,
      preset: c.pre,
      expiresAt: c.exp,
      auditId: c.jti,
    } as const
  } catch {
    return invalid()
  }
}
