import { createHash } from "node:crypto"
import { constants, type BigIntStats } from "node:fs"
import { lstat, open, type FileHandle } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import {
  strictEd25519Key,
  strictEd25519Verify,
} from "../../../../../device-service-core/src/strict-ed25519/strict-ed25519"
import { gatewayRootDirectory } from "../gateway/paths"
import {
  base64url,
  connectorJson,
  connectorPreset,
  connectorScope,
  exactFields,
  harnessId,
  identifier,
  uniqueList,
  unsignedInteger,
} from "./connector-grant-format"

const MAX_BYTES = 65_536
const POLICY = ["binding", "realm_id", "issuer", "keys", "scopes", "harnesses", "preset_ceiling", "max_children"]
const HOST = ["bun", "cli", "home", "state_dir"] as const
const hostPath = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !value.includes("\0")

function registration(value: unknown, binding: string, realmId: string) {
  if (!exactFields(value, POLICY) && !exactFields(value, [...POLICY, ...HOST])) return undefined
  if (
    value.binding !== binding ||
    value.realm_id !== realmId ||
    !identifier(value.issuer) ||
    !uniqueList(value.scopes, connectorScope) ||
    !uniqueList(value.harnesses, harnessId) ||
    !connectorPreset(value.preset_ceiling) ||
    !unsignedInteger(value.max_children) ||
    !Array.isArray(value.keys) ||
    value.keys.length === 0 ||
    value.keys.length > 2
  )
    return undefined

  let host
  if (Object.hasOwn(value, "bun")) {
    const { bun, cli, home, state_dir } = value
    if (!hostPath(bun) || !hostPath(cli) || !hostPath(home) || !hostPath(state_dir)) return undefined
    host = { bun, cli, home, state_dir }
  }

  const keys = new Map<string, Buffer>()
  for (const key of value.keys) {
    if (
      !exactFields(key, ["kid", "public_key"]) ||
      !identifier(key.kid) ||
      keys.has(key.kid) ||
      typeof key.public_key !== "string" ||
      key.public_key.length !== 43
    )
      return undefined
    const raw = base64url(key.public_key)
    if (!raw || !strictEd25519Key(raw)) return undefined
    keys.set(key.kid, raw)
  }
  return {
    binding,
    realm_id: realmId,
    issuer: value.issuer,
    scopes: value.scopes,
    harnesses: value.harnesses,
    preset_ceiling: value.preset_ceiling,
    max_children: value.max_children,
    ...host,
    async verifySignature(kid: string, signature: Buffer, message: Buffer) {
      const key = keys.get(kid)
      return key !== undefined && (await strictEd25519Verify(key, signature, message)).ok
    },
  }
}

export type ConnectorRegistration = NonNullable<ReturnType<typeof registration>>

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW

type DescriptorStat = (file: FileHandle) => Promise<BigIntStats>
type StoreLocation = { agentDir: string; realmId: string }
type RegistrationRead =
  | { kind: "registered"; registration: ConnectorRegistration }
  | { kind: "refused"; reason: "file_owner_mismatch" | "directory_owner_mismatch" | "invalid_registration" }
const invalid = () => ({ kind: "refused", reason: "invalid_registration" }) as const

async function ownedDirectory(
  stat: DescriptorStat,
  path: string,
  uid: number,
  read: () => Promise<RegistrationRead>,
): Promise<RegistrationRead> {
  const dir = await open(path, flags | constants.O_DIRECTORY)
  try {
    const info = await stat(dir)
    if (info.uid !== BigInt(uid)) return { kind: "refused", reason: "directory_owner_mismatch" }
    if (!info.isDirectory() || (info.mode & 0o7777n) !== 0o700n) return invalid()
    const result = await read()
    const current = await lstat(path, { bigint: true })
    return info.dev === current.dev &&
      info.ino === current.ino &&
      info.mode === current.mode &&
      info.uid === current.uid
      ? result
      : invalid()
  } finally {
    await dir.close()
  }
}

async function readPolicy(path: string, file: FileHandle, info: BigIntStats) {
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    (info.mode & 0o7777n) !== 0o600n ||
    info.size === 0n ||
    info.size > BigInt(MAX_BYTES)
  )
    return undefined
  const size = Number(info.size)
  const bytes = Buffer.alloc(size + 1)
  let used = 0
  while (used < bytes.length) {
    const { bytesRead } = await file.read(bytes, used, bytes.length - used, used)
    if (!bytesRead) break
    used += bytesRead
  }
  const current = await lstat(path, { bigint: true })
  return used === size && info.dev === current.dev && info.ino === current.ino && info.ctimeNs === current.ctimeNs
    ? connectorJson(bytes.subarray(0, used))
    : undefined
}

/** The host supplies both facts from one trusted store, never from a grant, SDK call, or environment override. */
async function readRegistration(
  stat: DescriptorStat,
  store: StoreLocation,
  binding: string,
): Promise<RegistrationRead> {
  if (
    process.platform === "win32" ||
    !process.geteuid ||
    !constants.O_NOFOLLOW ||
    !constants.O_DIRECTORY ||
    !isAbsolute(store.agentDir) ||
    !identifier(store.realmId) ||
    !identifier(binding)
  )
    return invalid()
  const uid = process.geteuid()
  const gateway = gatewayRootDirectory(store.agentDir)
  const dir = join(gateway, "connector-grants")
  const path = join(dir, `${createHash("sha256").update(binding, "utf8").digest("hex")}.json`)
  try {
    // Only the owner can replace a child of either checked directory. Recheck their identities while still open
    // so a concurrent owner rotation cannot silently move the read to another directory.
    return await ownedDirectory(stat, gateway, uid, () =>
      ownedDirectory(stat, dir, uid, async () => {
        const file = await open(path, flags)
        try {
          const info = await stat(file)
          if (info.uid !== BigInt(uid)) return { kind: "refused", reason: "file_owner_mismatch" }
          const policy = registration(await readPolicy(path, file, info), binding, store.realmId)
          return policy === undefined ? invalid() : { kind: "registered", registration: policy }
        } finally {
          await file.close()
        }
      }),
    )
  } catch {
    return invalid()
  }
}

export function createConnectorRegistrationReader(stat: DescriptorStat) {
  return (store: StoreLocation, binding: string) => readRegistration(stat, store, binding)
}

export const readConnectorRegistration = createConnectorRegistrationReader((file) => file.stat({ bigint: true }))
