// Verifies Developer ID signatures and notarization of Darwin release files on any OS (#16569), with the same
// pinned-CA parser the operator-darwin path uses (#13921): every slice's code pages and special slots must hash to
// its CodeDirectory, exactly one CMS signer must chain to Apple's Developer ID CA and root, the CodeDirectory and
// the certificate must name the expected team, the hardened runtime flag must be set, and (with --notarized)
// Apple's ticket service must serve a notarization ticket for every slice's cdhash, which is the lookup Gatekeeper
// makes for a bare Mach-O. Gatekeeper's OCSP revocation check is the one thing this cannot replay.
//
//   bun .github/scripts/darwin-signature-verify.ts --identifier <id> [--notarized] [--keychain-helper]
//     [--ticket-timeout-seconds <n>] [--summary <markdown file>] <file>...
//
// --keychain-helper also pins the helper's exact designated requirement blob, its two architectures and the
// absence of entitlements (the contract script/keychain-helper-release.ts checks with codesign on macOS).
// Prints one row per file; any failure prints `::error::<file>: <reason>` and exits 1.
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import { Refusal } from "../workflows/operator-darwin-macho.ts"
import { ticketLookup } from "../workflows/operator-darwin-services.ts"
import { ARTIFACTS, inspectSignatures, type SliceFacts, TEAM_ID } from "../workflows/operator-darwin-verify.ts"

export type VerifyOptions = {
  readonly identifier: string
  readonly notarized: boolean
  readonly keychainHelper: boolean
  readonly ticketTimeoutSeconds: number
  readonly summary?: string
  readonly files: readonly string[]
}

export type VerifyTools = {
  readonly inspect: (bytes: Uint8Array) => SliceFacts[]
  /** True when Apple serves a notarization ticket for the cdhash. */
  readonly ticket: (cdhash: string) => Promise<boolean>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
}

export function parseArgs(argv: readonly string[]): VerifyOptions {
  let identifier = ""
  let notarized = false
  let keychainHelper = false
  let ticketTimeoutSeconds = 600
  let summary: string | undefined
  const files: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      return next
    }
    if (arg === "--identifier") identifier = value()
    else if (arg === "--notarized") notarized = true
    else if (arg === "--keychain-helper") keychainHelper = true
    else if (arg === "--ticket-timeout-seconds") ticketTimeoutSeconds = Number(value())
    else if (arg === "--summary") summary = value()
    else if (arg?.startsWith("-")) throw new Error(`unknown option: ${arg}`)
    else if (arg !== undefined) files.push(arg)
  }
  if (identifier === "" || files.length === 0)
    throw new Error("usage: darwin-signature-verify.ts --identifier <id> [--notarized] [--keychain-helper] <file>...")
  if (!Number.isInteger(ticketTimeoutSeconds) || ticketTimeoutSeconds < 0)
    throw new Error("--ticket-timeout-seconds must be a non-negative integer")
  return { identifier, notarized, keychainHelper, ticketTimeoutSeconds, summary, files }
}

const KEYCHAIN = ARTIFACTS["omo-keychain-darwin-universal"]?.keychain
const hexArch = ([type, subtype]: readonly [number, number]) => `${type.toString(16)}/${subtype}`

/** Apple publishes a ticket a little after the notary service answers Accepted; wait for it up to the deadline. */
async function awaitTicket(cdhash: string, options: VerifyOptions, tools: VerifyTools): Promise<boolean> {
  const deadline = tools.now() + options.ticketTimeoutSeconds * 1000
  for (;;) {
    if (await tools.ticket(cdhash)) return true
    if (tools.now() >= deadline) return false
    await tools.sleep(15_000)
  }
}

/** Returns one markdown row per file; throws a Refusal naming the file on the first failure. */
export async function verifyFiles(
  options: VerifyOptions,
  read: (file: string) => Uint8Array,
  tools: VerifyTools,
): Promise<string[]> {
  const rows: string[] = []
  for (const file of options.files) {
    const name = basename(file)
    const fail = (reason: string): never => {
      throw new Refusal(`${name}: ${reason}`)
    }
    const bytes = read(file)
    let slices: SliceFacts[]
    try {
      slices = tools.inspect(bytes)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
    for (const slice of slices) {
      if (slice.identifier !== options.identifier)
        fail(`identifier ${slice.identifier}, expected ${options.identifier}`)
      if (slice.team !== TEAM_ID) fail(`CodeDirectory team ${slice.team || "(none)"}, expected ${TEAM_ID}`)
      if (slice.signerTeam !== TEAM_ID) fail(`signed by team ${slice.signerTeam}, expected ${TEAM_ID}`)
      if (!slice.runtime) fail("hardened runtime flag missing")
    }
    if (options.keychainHelper) {
      if (!KEYCHAIN) fail("no keychain helper contract to compare against")
      const architectures = slices.map((slice) => hexArch([slice.cpuType, slice.cpuSubtype])).sort()
      const expected = (KEYCHAIN?.architectures ?? []).map(hexArch).sort()
      if (architectures.join(",") !== expected.join(","))
        fail(`architectures ${architectures.join(",")}, expected ${expected.join(",")}`)
      for (const slice of slices) {
        if (slice.requirementsSha256 !== KEYCHAIN?.requirementsSha256)
          fail(`designated requirement blob ${slice.requirementsSha256} differs from the keychain helper contract`)
        if (slice.entitlements) fail("carries entitlements; the keychain helper contract has none")
      }
    }
    if (options.notarized) {
      for (const slice of slices) {
        if (!(await awaitTicket(slice.cdhash, options, tools)))
          fail(`Apple serves no notarization ticket for cdhash ${slice.cdhash}`)
      }
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const cdhashes = slices.map((slice) => slice.cdhash).join(", ")
    rows.push(
      `| \`${name}\` | \`${sha256}\` | ${slices.length} | \`${cdhashes}\` | ${options.notarized ? "ticket served" : "not notarized (sign-only)"} |`,
    )
  }
  return rows
}

async function main(argv: readonly string[]): Promise<number> {
  let options: VerifyOptions
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
  const tools: VerifyTools = {
    inspect: (bytes) => inspectSignatures(bytes),
    ticket: ticketLookup(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  }
  try {
    const rows = await verifyFiles(options, (file) => new Uint8Array(readFileSync(file)), tools)
    const table = [
      `Developer ID team \`${TEAM_ID}\`, identifier \`${options.identifier}\`, hardened runtime on every slice.`,
      "",
      "| File | sha256 | Slices | cdhash | Notarization |",
      "| --- | --- | --- | --- | --- |",
      ...rows,
    ].join("\n")
    console.log(table)
    if (options.summary) appendFileSync(options.summary, `${table}\n\n`)
    return 0
  } catch (error) {
    if (error instanceof Refusal) {
      console.log(`::error::${error.message}`)
      return 1
    }
    throw error
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
