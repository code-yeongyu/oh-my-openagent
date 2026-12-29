import { lstat, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import {
  makeDir,
  type OwnerOnlyPass,
  platformSecure,
  type SecureFile,
  windowsOwnerOnly,
  writeSecretFile,
} from "@oh-my-opencode/device-service-core/owner-only"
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

/**
 * One pending key set per account origin, in the account home, readable by its owner only: the dir and the empty file
 * pass the platform protection (`secure`; an exact protected DACL on Windows, where mode bits restrict nothing, #15784)
 * before the private keys are written, and a failed protection leaves no file behind.
 */
export function pendingInviteKeysFile(
  api: string,
  home: string = accountHome(),
  secure: SecureFile = platformSecure,
  pass: OwnerOnlyPass | undefined = secure === platformSecure ? windowsOwnerOnly : undefined,
): PendingInviteKeys {
  const dir = join(omoHomeDir(process.env, home), "device-invite")
  const path = join(dir, `${sha256Hex(api).slice(0, 32)}.json`)
  // Where a verified owner-only pass exists (Windows), the dir and the file go through it together, in one PowerShell
  // process, instead of one secure call each (four PowerShell starts per call, #15784); elsewhere `secure` per entry.
  const withDir = (run: OwnerOnlyPass, file: string, kind: "dir" | "file") =>
    run([
      { path: dir, kind: "dir" },
      { path: file, kind },
    ]).then(() => undefined)
  return {
    async write(keys) {
      if (pass === undefined) {
        await secure(dir, "dir", makeDir(dir))
        await writeSecretFile(path, JSON.stringify(keys), secure)
        return
      }
      makeDir(dir)
      await writeSecretFile(path, JSON.stringify(keys), (file) => withDir(pass, file, "file"))
    },
    async read() {
      if ((await lstat(path).catch(() => null)) === null) return null
      // A file an older build wrote carries only the ACL it inherited (#15784): it is re-secured in place before its
      // keys are read, and one that cannot be secured (another owner, a link) is removed, so the keys step runs again.
      try {
        if (pass === undefined) {
          await secure(dir, "dir", "existing")
          await secure(path, "file", "existing")
        } else await withDir(pass, path, "file")
      } catch {
        await rm(path, { force: true })
        return null
      }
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
