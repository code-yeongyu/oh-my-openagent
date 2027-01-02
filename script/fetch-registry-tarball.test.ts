import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"

import { fetchRegistryTarball, tarballFailureLine } from "./fetch-registry-tarball.mjs"
import type { RegistryFetch } from "./wait-registry-versions.mjs"

const SPEC = "oh-my-opencode@5.1.111"
const DOCUMENT_URL = "https://registry.npmjs.org/oh-my-opencode/5.1.111"
const TARBALL_URL = "https://registry.npmjs.org/oh-my-opencode/-/oh-my-opencode-5.1.111.tgz"
const BYTES = new TextEncoder().encode("payload tarball")
const INTEGRITY = `sha512-${createHash("sha512").update(BYTES).digest("base64")}`

/** A registry whose version document is live but whose tarball answers 404 for the first `missesBeforeServed` reads,
 * as on the 5.1.99, 5.1.108 and 5.1.111 releases (#16224). */
function registry({ missesBeforeServed = 0, body = BYTES, documentStatus = 200 } = {}) {
  const reads: string[] = []
  let tarballReads = 0
  const fetchImpl: RegistryFetch = async (url) => {
    reads.push(url)
    if (url === DOCUMENT_URL) {
      if (documentStatus !== 200) return new Response("not found", { status: documentStatus })
      return Response.json({
        name: "oh-my-opencode",
        version: "5.1.111",
        dist: { tarball: TARBALL_URL, integrity: INTEGRITY },
      })
    }
    if (url !== TARBALL_URL) return new Response("unexpected", { status: 500 })
    tarballReads++
    return tarballReads <= missesBeforeServed ? new Response("not found", { status: 404 }) : new Response(body)
  }
  return { fetchImpl, reads }
}

/** Virtual time: each sleep moves the clock, so the budget is spent without waiting. */
function virtualClock() {
  let now = 0
  return { now: () => now, sleep: async (ms: number) => void (now += ms) }
}

describe("fetch-registry-tarball", () => {
  test("#given a tarball that 404s twice after its version document is live #when fetched #then it retries and returns the verified bytes", async () => {
    const { fetchImpl, reads } = registry({ missesBeforeServed: 2 })
    const result = await fetchRegistryTarball({
      spec: SPEC,
      budgetMs: 600_000,
      delayMs: 15_000,
      fetchImpl,
      ...virtualClock(),
    })
    expect(result).toEqual({ ok: true, url: TARBALL_URL, bytes: BYTES, probes: 3, waitedMs: 30_000 })
    expect(reads.filter((url) => url === TARBALL_URL)).toHaveLength(3)
  })

  test("#given a tarball that never appears #when the budget runs out #then it fails naming the tarball URL and its answer", async () => {
    const { fetchImpl } = registry({ missesBeforeServed: Number.POSITIVE_INFINITY })
    const result = await fetchRegistryTarball({
      spec: SPEC,
      budgetMs: 45_000,
      delayMs: 15_000,
      fetchImpl,
      ...virtualClock(),
    })
    expect(result).toEqual({ ok: false, url: TARBALL_URL, reason: "tarball HTTP 404", probes: 4, waitedMs: 45_000 })
    if (result.ok) throw new Error("unreachable")
    expect(tarballFailureLine(SPEC, result)).toBe(
      `::error::${SPEC} could not be downloaded whole from ${TARBALL_URL} (last answer: tarball HTTP 404; 4 probes over 45 s).`,
    )
  })

  test("#given a tarball whose bytes differ from dist.integrity #when fetched #then it refuses them", async () => {
    const { fetchImpl } = registry({ body: new TextEncoder().encode("truncated") })
    const result = await fetchRegistryTarball({
      spec: SPEC,
      budgetMs: 600_000,
      delayMs: 15_000,
      fetchImpl,
      ...virtualClock(),
    })
    expect(result.probes).toBe(1)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("unreachable")
    expect(result.url).toBe(TARBALL_URL)
    expect(result.reason).toStartWith("tarball integrity sha512-")
    expect(result.reason).toEndWith(`differs from ${INTEGRITY}`)
  })

  test("#given a version document npm does not serve yet #when fetched #then it never reads a tarball and names the document", async () => {
    const { fetchImpl, reads } = registry({ documentStatus: 404 })
    const result = await fetchRegistryTarball({ spec: SPEC, budgetMs: 0, delayMs: 0, fetchImpl, ...virtualClock() })
    expect(result).toEqual({
      ok: false,
      url: DOCUMENT_URL,
      reason: "version document HTTP 404",
      probes: 1,
      waitedMs: 0,
    })
    expect(reads).toEqual([DOCUMENT_URL])
  })
})
