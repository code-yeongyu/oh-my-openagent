import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { accountHome } from "./account-home"
import { epochSeconds, inviteRedeemTranscript, newJti, sha256Hex, signWithDeviceKey } from "./device-invite"
import type { generateDeviceKeys } from "./device-keys"
import { deviceTokenGrantSchema, jsonRequest, nonempty, parseReply } from "./protocol"
import type { Session } from "./session"

// The new machine's half (#14368): its device keys wait in an owner-only file between the step that reports the public
// key and the step that redeems the invite minted for it; the redeem proves possession of that key (decision 4).

export type InviteKeys = ReturnType<typeof generateDeviceKeys>

const keysSchema = z.object({
  public: z.object({ signingKey: nonempty, sealingKey: nonempty }),
  private: z.object({ signingPrivateKey: nonempty, sealingPrivateKey: nonempty }),
})

export type PendingInviteKeys = {
  readonly write: (keys: InviteKeys) => Promise<void>
  readonly read: () => Promise<InviteKeys | null>
  readonly remove: () => Promise<void>
}

/** One pending key set per account origin, in the account home, readable by its owner only. */
export function pendingInviteKeysFile(api: string, home: string = accountHome()): PendingInviteKeys {
  const dir = join(home, ".omo", "device-invite")
  const path = join(dir, `${sha256Hex(api).slice(0, 32)}.json`)
  return {
    async write(keys) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
      const staged = `${path}.${process.pid}.tmp`
      await writeFile(staged, JSON.stringify(keys), { mode: 0o600 })
      await rename(staged, path)
    },
    async read() {
      let text: string
      try {
        text = await readFile(path, "utf8")
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return null
        throw error
      }
      const parsed = keysSchema.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : null
    },
    remove: () => rm(path, { force: true }),
  }
}

/** `POST /v1/device-invites/redeem`: no bearer; the proof under the invited key is the authority. */
export async function redeemDeviceInvite(
  session: Pick<Session, "request">,
  redeem: {
    readonly invite: string
    readonly issuer: string
    readonly keys: InviteKeys
    readonly machineDigest?: string
    readonly now: number
  },
) {
  const iat = epochSeconds(redeem.now)
  const jti = newJti()
  const { signingKey, sealingKey } = redeem.keys.public
  const digest = redeem.machineDigest === undefined ? {} : { machineDigest: redeem.machineDigest }
  const proof = signWithDeviceKey(
    redeem.keys.private.signingPrivateKey,
    inviteRedeemTranscript(redeem.issuer, { invite: redeem.invite, iat, jti, signingKey, sealingKey, ...digest }),
  )
  const { replacedDeviceId: _ignored, ...grant } = parseReply(
    deviceTokenGrantSchema,
    await session.request(
      "/v1/device-invites/redeem",
      jsonRequest({ invite: redeem.invite, signingKey, sealingKey, iat, jti, proof, ...digest }),
    ),
  )
  return grant
}
