#!/usr/bin/env node
// Downloads one published tarball, retrying until the registry serves it whole. The release reads the payload right after
// wait-registry-versions sees its version document, and `npm pack <name>@<version>` resolves through the full packument
// instead: on 5.1.99, 5.1.108 and 5.1.111 that packument (or the tarball) was not yet on the edge seconds after the
// version document was, `npm pack --silent` exited 1 with no message, and the wrapper went unpublished (#16224). This
// reads the same version document the wait read, fetches its `dist.tarball`, and accepts the bytes only when they match
// `dist.integrity`; missing data is retried within one budget and a final miss names the URL and the registry's answer.

import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { parseSpec } from "./wait-registry-versions.mjs"

const PROBE_TIMEOUT_MS = 60_000
const NO_CACHE = { "Cache-Control": "no-cache" }

const seconds = (ms) => Math.round(ms / 1000)

/** One attempt: the tarball bytes when the registry serves them whole, otherwise why not and which URL said so. */
async function probeTarball(spec, fetchImpl = fetch) {
  const { name, version } = parseSpec(spec)
  const documentUrl = `https://registry.npmjs.org/${name}/${encodeURIComponent(version)}`
  const get = (url, accept) =>
    fetchImpl(url, {
      headers: { ...NO_CACHE, Accept: accept },
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
  try {
    const document = await get(documentUrl, "application/json")
    if (document.status !== 200) return { url: documentUrl, reason: `version document HTTP ${document.status}` }
    const { version: served, dist } = await document.json()
    if (served !== version) return { url: documentUrl, reason: `version document serves ${served ?? "no version"}` }
    const tarballUrl = dist?.tarball
    const integrity = dist?.integrity
    if (typeof tarballUrl !== "string" || typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
      return { url: documentUrl, reason: "version document has no dist.tarball with a sha512 dist.integrity" }
    }
    const tarball = await get(tarballUrl, "application/octet-stream")
    if (tarball.status !== 200) return { url: tarballUrl, reason: `tarball HTTP ${tarball.status}` }
    const bytes = new Uint8Array(await tarball.arrayBuffer())
    const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
    if (actual !== integrity)
      return { mismatch: true, url: tarballUrl, reason: `tarball integrity ${actual} differs from ${integrity}` }
    return { url: tarballUrl, bytes }
  } catch (error) {
    return { url: documentUrl, reason: `probe failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Retries probeTarball until it returns the bytes or the budget (probe time included) runs out. */
export async function fetchRegistryTarball({
  spec,
  budgetMs,
  delayMs,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const start = now()
  for (let probes = 1; ; probes++) {
    const outcome = await probeTarball(spec, fetchImpl)
    const waitedMs = now() - start
    if (outcome.bytes !== undefined) return { ok: true, url: outcome.url, bytes: outcome.bytes, probes, waitedMs }
    const remaining = budgetMs - waitedMs
    if (outcome.mismatch || remaining <= 0)
      return { ok: false, url: outcome.url, reason: outcome.reason, probes, waitedMs }
    await sleep(Math.min(delayMs, remaining))
  }
}

export function tarballFailureLine(spec, { url, reason, probes, waitedMs }) {
  return `::error::${spec} could not be downloaded whole from ${url} (last answer: ${reason}; ${probes} probes over ${seconds(waitedMs)} s).`
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [spec, output] = process.argv.slice(2)
  if (spec === undefined || output === undefined) {
    console.error("usage: node script/fetch-registry-tarball.mjs <name@version> <output.tgz>")
    process.exit(2)
  }
  const budgetMs = Number(process.env.REGISTRY_TARBALL_BUDGET_SECONDS ?? 600) * 1000
  const delayMs = Number(process.env.REGISTRY_TARBALL_DELAY_SECONDS ?? 15) * 1000
  const result = await fetchRegistryTarball({ spec, budgetMs, delayMs })
  if (!result.ok) {
    console.log(tarballFailureLine(spec, result))
    process.exit(1)
  }
  writeFileSync(output, result.bytes)
  console.log(
    `${spec}: ${result.bytes.length} bytes from ${result.url}, sha512 matches dist.integrity (probe ${result.probes}, ${seconds(result.waitedMs)} s)`,
  )
}
