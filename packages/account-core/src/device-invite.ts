import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto"
import type { Platform } from "./protocol"

// The device invite's wire rules (#14368, the account service's contract `device-invite.ts` and its decision record
// `device-invite.md`, decisions 1, 2 and 4): the two transcripts a device signs, the hashes they name, and the jti. Each
// transcript is fixed lines of printable ASCII joined by one `\n`, with no trailing newline.

const MINT_DOMAIN = "omo-device-invite-mint/v1"
const REDEEM_DOMAIN = "omo-device-invite-redeem/v1"
// The enrollment grant's spend (the service's contract `enrollment-grant-spend.ts`, agent-skills#309).
const GRANT_SPEND_DOMAIN = "omo-enrollment-grant-spend/v1"

/** `dit1.<account segment>.<32 random bytes, base64url>`: the only shape an invite is ever passed on in. */
export const DEVICE_INVITE = /^dit1\.[A-Za-z0-9_-]{1,172}\.[A-Za-z0-9_-]{43}$/

/**
 * The session issuer a transcript names: an https URL, or http://127.0.0.1:<port> for a local test service. The service
 * sets it to its API base URL, the same value its discovery document publishes as `apiBaseUrl`.
 */
export const INVITE_ISSUER =
  /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[\x21-\x7e]*)?$|^http:\/\/127\.0\.0\.1:\d{1,5}(\/[\x21-\x7e]*)?$/

export type InviteMintBody = { readonly signingKey: string; readonly platform: Platform; readonly name: string }

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

function transcript(domain: string, issuer: string, fields: readonly string[]): string {
  const lines = [domain, issuer, ...fields]
  if (lines.some((line) => !/^[\x20-\x7e]*$/.test(line)))
    throw new RangeError("a transcript line holds printable ASCII only")
  return lines.join("\n")
}

/** The seven lines the inviting device signs with its registered key. */
export const inviteMintTranscript = (
  issuer: string,
  claims: { readonly acc: string; readonly dev: string; readonly iat: number; readonly jti: string },
  body: InviteMintBody,
): string =>
  transcript(MINT_DOMAIN, issuer, [
    claims.acc,
    claims.dev,
    String(claims.iat),
    claims.jti,
    sha256Hex(`${body.signingKey}\n${body.platform}\n${body.name}`),
  ])

/** What a grant spend signs beyond the mint's body: the grant, the spending session and the provider, if any. */
export type GrantSpendBody = InviteMintBody & {
  readonly grant: string
  readonly session: string
  readonly provider?: string
}

/** The seven lines the spending device signs with its registered key; no provider is an empty line in the digest. */
export const grantSpendTranscript = (
  issuer: string,
  claims: { readonly acc: string; readonly dev: string; readonly iat: number; readonly jti: string },
  body: GrantSpendBody,
): string =>
  transcript(GRANT_SPEND_DOMAIN, issuer, [
    claims.acc,
    claims.dev,
    String(claims.iat),
    claims.jti,
    sha256Hex([body.signingKey, body.platform, body.name, body.grant, body.session, body.provider ?? ""].join("\n")),
  ])

/** The eight lines the new machine signs with the key the invite names; no digest is an empty line. */
export const inviteRedeemTranscript = (
  issuer: string,
  claims: {
    readonly invite: string
    readonly iat: number
    readonly jti: string
    readonly machineDigest?: string
    readonly signingKey: string
    readonly sealingKey: string
  },
): string =>
  transcript(REDEEM_DOMAIN, issuer, [
    sha256Hex(claims.invite),
    String(claims.iat),
    claims.jti,
    claims.machineDigest ?? "",
    claims.signingKey,
    claims.sealingKey,
  ])

/** 24 random bytes as unpadded base64url: 32 URL-safe characters, inside the contract's 16 to 128. */
export const newJti = (): string => randomBytes(24).toString("base64url")

/** An Ed25519 signature by a pkcs8-DER base64 private key, as unpadded base64url (86 characters). */
export const signWithDeviceKey = (privateKeyPkcs8: string, text: string): string =>
  sign(
    null,
    Buffer.from(text, "utf8"),
    createPrivateKey({ key: Buffer.from(privateKeyPkcs8, "base64"), format: "der", type: "pkcs8" }),
  ).toString("base64url")

export const epochSeconds = (now: number): number => Math.floor(now / 1000)

/** The access token's issuer, account and device, read from its payload; undefined for a claim it does not carry. */
export function accessTokenClaims(token: string): {
  readonly iss?: string
  readonly acc?: string
  readonly dev?: string
} {
  const payload = token.split(".")[1]
  if (payload === undefined) return {}
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return {}
  }
  if (typeof claims !== "object" || claims === null) return {}
  const text = (key: string): string | undefined => {
    const value: unknown = Reflect.get(claims, key)
    return typeof value === "string" && value !== "" ? value : undefined
  }
  const [iss, acc, dev] = [text("iss"), text("acc"), text("dev")]
  return {
    ...(iss === undefined ? {} : { iss }),
    ...(acc === undefined ? {} : { acc }),
    ...(dev === undefined ? {} : { dev }),
  }
}
