import { onTestFinished } from "bun:test"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function connectorFixture() {
  const agentDir = mkdtempSync(join(tmpdir(), "connector-grant-"))
  onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }))
  const store = { agentDir, realmId: "realm-local" }
  const binding = "opaque/../binding"
  const directory = join(agentDir, "gateway", "connector-grants")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, `${createHash("sha256").update(binding).digest("hex")}.json`)
  const key = generateKeyPairSync("ed25519")
  const publicKey = key.publicKey.export({ format: "jwk" }).x
  if (!publicKey) throw new Error("test key unavailable")
  const document = {
    binding,
    realm_id: store.realmId,
    issuer: "test-issuer",
    keys: [{ kid: "first", public_key: publicKey }],
    scopes: ["threads.create", "threads.read"],
    harnesses: ["omo", "local"],
    preset_ceiling: "workspace",
    max_children: 2,
    bun: join(agentDir, "runtime"),
    cli: join(agentDir, "cli"),
    home: agentDir,
    state_dir: join(agentDir, "state"),
  }
  const write = (value: unknown) =>
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 })
  write(document)
  const header = { alg: "EdDSA", typ: "omo-connector-grant+jwt", kid: "first" }
  const claims = {
    iss: document.issuer,
    aud: `omo-thread-host:${store.realmId}`,
    sub: binding,
    lead: { id: "role", session: "session" },
    dev: "device",
    scp: ["threads.create"],
    har: ["omo"],
    pre: "read-only",
    gen: 6,
    iat: 1000,
    exp: 1300,
    jti: "audit",
  }
  function signed(payload: unknown = claims, protectedHeader: unknown = header, signer = key.privateKey) {
    const encode = (value: unknown) =>
      Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")
    const input = `${encode(protectedHeader)}.${encode(payload)}`
    return `${input}.${sign(null, Buffer.from(input), signer).toString("base64url")}`
  }
  return { store, binding, directory, file, document, write, header, claims, signed }
}
