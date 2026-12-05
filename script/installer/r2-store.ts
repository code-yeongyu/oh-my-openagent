import { MirrorPlanError } from "./mirror-plan"
import { withRetry } from "./mirror-retry"
import { putVerified, type R2Credentials } from "./r2-signed-put"

export interface R2Store {
  exists(key: string): Promise<boolean>
  stream(key: string): ReadableStream<Uint8Array>
  readText(key: string): Promise<string | null>
  write(key: string, body: string, contentType: string): Promise<void>
  /**
   * One PUT attempt, no retry: for callers that must re-check state before every attempt. It stops at `deadline`
   * (its own 5-minute one when none is passed) with an error the retry loop does not retry.
   */
  writeOnce(key: string, body: string, contentType: string, deadline?: AbortSignal): Promise<void>
  listReleaseVersions(): Promise<string[]>
  deletePrefix(prefix: string): Promise<void>
  countObjects(prefix: string): Promise<number>
}

const WRITE_DEADLINE_MS = 5 * 60_000

/** Every key is relative to `prefix`; a dry run gets a scratch prefix so it can never touch real objects. */
export function createR2Store(credentials: R2Credentials, prefix: string): R2Store {
  const client = new Bun.S3Client({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    bucket: credentials.bucket,
    endpoint: `https://${credentials.accountId}.r2.cloudflarestorage.com`,
    region: "auto",
  })
  const full = (key: string) => `${prefix}${key}`

  async function listKeys(under: string): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    do {
      const page = await client.list({
        prefix: full(under),
        maxKeys: 1000,
        ...(token ? { continuationToken: token } : {}),
      })
      for (const entry of page.contents ?? []) keys.push(entry.key)
      token = page.isTruncated ? page.nextContinuationToken : undefined
    } while (token)
    return keys
  }

  async function writeOnce(
    key: string,
    body: string,
    contentType: string,
    deadline = AbortSignal.timeout(WRITE_DEADLINE_MS),
  ): Promise<void> {
    const file = new Blob([body], { type: contentType })
    const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex")
    try {
      deadline.throwIfAborted()
      await putVerified(credentials, full(key), file, hash, { "content-type": contentType }, deadline)
    } catch (error) {
      if (!deadline.aborted) throw error
      throw new MirrorPlanError(
        `Timed out writing ${full(key)}; verify the stored pointer before rerunning installer-mirror for the same tag and channel.`,
      )
    }
  }

  return {
    exists: (key) => client.exists(full(key)),
    stream: (key) => client.file(full(key)).stream(),
    async readText(key) {
      return (await client.exists(full(key))) ? client.file(full(key)).text() : null
    },
    writeOnce,
    async write(key, body, contentType) {
      // One deadline bounds every attempt of this write together.
      const deadline = AbortSignal.timeout(WRITE_DEADLINE_MS)
      await withRetry(`write ${full(key)}`, () => writeOnce(key, body, contentType, deadline))
    },
    async listReleaseVersions() {
      const versions = new Set<string>()
      for (const key of await listKeys("releases/")) {
        const match = /releases\/v([^/]+)\//.exec(key)
        if (match?.[1] !== undefined) versions.add(match[1])
      }
      return [...versions]
    },
    async deletePrefix(under) {
      if (full(under) === "" || !full(under).endsWith("/")) {
        throw new MirrorPlanError(`refusing to delete the unbounded prefix "${full(under)}"`)
      }
      for (const key of await listKeys(under)) await client.delete(key)
    },
    async countObjects(under) {
      return (await listKeys(under)).length
    },
  }
}
