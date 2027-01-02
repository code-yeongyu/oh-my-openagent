/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"
import { z } from "zod"

import { parseArgs, type VerifyTools, verifyFiles } from "../.github/scripts/darwin-signature-verify"
import type { SliceFacts } from "../.github/workflows/operator-darwin-verify"

const signingScript = new URL("../.github/scripts/rcodesign-sign-and-notarize.sh", import.meta.url).pathname
const canaryPath = new URL("../.github/workflows/macos-signing-canary.yml", import.meta.url)
// The script only runs on hosted Linux; the stubbed toolchain needs POSIX bash and zip.
const posixTest = test.skipIf(
  process.platform === "win32" ||
    spawnSync("bash", ["-c", "exit 0"]).status !== 0 ||
    spawnSync("zip", ["-v"]).status !== 0,
)

const SECRETS = {
  CSC_LINK: Buffer.from("p12-bytes-canary-7c1f").toString("base64"),
  CSC_KEY_PASSWORD: "p12-password-canary-91ad",
  APPLE_API_KEY: "-----BEGIN PRIVATE KEY-----api-key-canary-44be-----END PRIVATE KEY-----",
  APPLE_API_KEY_ID: "KEYID12345",
  APPLE_API_ISSUER: "00000000-1111-2222-3333-444444444444",
}

/** A sandbox whose stub rcodesign logs every argv, checks the secret files' modes, and answers like 0.29.0. */
function sandbox(verdict = "Accepted"): { root: string; calls: string; env: NodeJS.ProcessEnv; file: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-rcodesign-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  const calls = join(root, "calls")
  writeFileSync(
    join(bin, "rcodesign"),
    `#!/bin/bash
echo "$*" >> "${calls}"
case "$1" in
  sign)
    while [ "$#" -gt 1 ]; do
      case "$1" in --pem-file) echo "mode $(stat -c %a "$2" 2>/dev/null || stat -f %Lp "$2") $(cat "$2" | tr '\\n' ' ')" >> "${calls}.files";; esac
      shift
    done
    printf 'signature' >> "$1" ;;
  verify) ;;
  encode-app-store-connect-api-key) echo "mode $(stat -c %a "$6" 2>/dev/null || stat -f %Lp "$6") $(cat "$6")" >> "${calls}.files"; echo '{}' > "$3" ;;
  notary-submit) echo "created submission ID: 3f1c2a9e-0000-4000-8000-00000000abcd" >&2 ;;
  notary-wait) echo "poll state after 4s: ${verdict}" >&2 ;;
  notary-log) echo "notary log> {}" >&2 ;;
esac
`,
  )
  chmodSync(join(bin, "rcodesign"), 0o755)
  // openssl unpacks the .p12; the stub answers each part and records that the password came from a file.
  writeFileSync(
    join(bin, "openssl"),
    `#!/bin/bash
echo "openssl $*" >> "${calls}"
out=""; part=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -out) out="$2"; shift ;;
    -nocerts) part=KEY ;;
    -clcerts) part=LEAF ;;
    -cacerts) part=CA ;;
    -passin) echo "mode $(stat -c %a "\${2#file:}" 2>/dev/null || stat -f %Lp "\${2#file:}") $(cat "\${2#file:}")" >> "${calls}.files"; shift ;;
    -subject) echo "subject=CN=\${OPENSSL_STUB_SUBJECT:-Developer ID Application: Test (523JNR86LZ)}"; exit 0 ;;
  esac
  shift
done
[ -n "$out" ] && echo "$part" > "$out"
exit 0
`,
  )
  chmodSync(join(bin, "openssl"), 0o755)
  const file = join(root, "omo-darwin-arm64")
  writeFileSync(file, "mach-o")
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, RUNNER_TEMP: root }
  for (const name of [...Object.keys(SECRETS), "MACOS_SIGNING_REQUIRED"]) delete env[name]
  return { root, calls, env, file }
}

function run(env: NodeJS.ProcessEnv, args: string[]) {
  const result = spawnSync("bash", [signingScript, ...args], { env, encoding: "utf8" })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe("rcodesign-sign-and-notarize.sh", () => {
  posixTest("signs with the Developer ID material from 0600 files, notarizes once and never exposes a secret", () => {
    const box = sandbox()
    try {
      const result = run({ ...box.env, ...SECRETS }, ["--identifier", "ai.sisyphuslabs.omo", box.file])
      expect(result.status).toBe(0)
      expect(result.output).toContain("notarization 3f1c2a9e-0000-4000-8000-00000000abcd: Accepted")
      const calls = readFileSync(box.calls, "utf8")
      expect(calls).toMatch(
        /^sign .*--for-notarization --code-signature-flags runtime --binary-identifier ai\.sisyphuslabs\.omo /m,
      )
      expect(calls.match(/^notary-submit /gm)).toHaveLength(1)
      for (const secret of [SECRETS.CSC_LINK, SECRETS.CSC_KEY_PASSWORD, SECRETS.APPLE_API_KEY]) {
        expect(calls).not.toContain(secret)
        expect(result.output).not.toContain(secret)
      }
      // The material reached rcodesign as owner-only files, and the work directory is gone afterwards.
      const files = readFileSync(`${box.calls}.files`, "utf8")
      expect(files).toContain(`mode 600 ${SECRETS.CSC_KEY_PASSWORD}`)
      // rcodesign pairs the key with the first certificate it reads: key, then leaf, then the CA chain.
      expect(files).toContain("mode 600 KEY LEAF CA ")
      expect(files).toContain(`mode 600 ${SECRETS.APPLE_API_KEY}`)
      expect(spawnSync("bash", ["-c", `ls -d "${box.root}"/rcodesign.* 2>/dev/null`]).stdout.toString()).toBe("")
      expect(readFileSync(box.file, "utf8")).toBe("mach-osignature")
    } finally {
      rmSync(box.root, { recursive: true, force: true })
    }
  })

  posixTest("refuses a .p12 whose key certificate is not a Developer ID Application certificate", () => {
    const box = sandbox()
    try {
      const env = { ...box.env, ...SECRETS, OPENSSL_STUB_SUBJECT: "Developer ID Certification Authority" }
      const result = run(env, ["--identifier", "ai.sisyphuslabs.omo", box.file])
      expect(result.status).toBe(1)
      expect(result.output).toContain("is not a Developer ID Application certificate")
      expect(readFileSync(box.calls, "utf8")).not.toMatch(/^sign /m)
    } finally {
      rmSync(box.root, { recursive: true, force: true })
    }
  })

  posixTest("fails when Apple answers Invalid, and prints the notary log", () => {
    const box = sandbox("Invalid")
    try {
      const result = run({ ...box.env, ...SECRETS }, ["--identifier", "ai.sisyphuslabs.omo", box.file])
      expect(result.status).toBe(1)
      expect(result.output).toContain("notarization was not accepted (status: Invalid)")
    } finally {
      rmSync(box.root, { recursive: true, force: true })
    }
  })

  posixTest("--sign-only signs without any notary call", () => {
    const box = sandbox()
    try {
      const result = run({ ...box.env, ...SECRETS }, ["--sign-only", "--identifier", "x.y", box.file])
      expect(result.status).toBe(0)
      expect(readFileSync(box.calls, "utf8")).not.toMatch(/^(notary|encode)/m)
    } finally {
      rmSync(box.root, { recursive: true, force: true })
    }
  })

  posixTest("missing material ad-hoc signs, unless MACOS_SIGNING_REQUIRED makes it a failure", () => {
    const box = sandbox()
    try {
      const adhoc = run(box.env, ["--identifier", "x.y", box.file])
      expect(adhoc.status).toBe(0)
      expect(adhoc.output).toContain("ad-hoc signing 1 file(s) as x.y")
      expect(readFileSync(box.calls, "utf8")).not.toContain("--pem-file")
      const required = run({ ...box.env, MACOS_SIGNING_REQUIRED: "true" }, ["--identifier", "x.y", box.file])
      expect(required.status).toBe(1)
      expect(existsSync(box.file)).toBe(true)
    } finally {
      rmSync(box.root, { recursive: true, force: true })
    }
  })
})

const slice = (overrides: Partial<SliceFacts> = {}): SliceFacts => ({
  identifier: "ai.sisyphuslabs.omo",
  team: "523JNR86LZ",
  signerTeam: "523JNR86LZ",
  runtime: true,
  cpuType: 0x0100000c,
  cpuSubtype: 0,
  requirementsSha256: "",
  entitlements: true,
  cdhash: "ab".repeat(20),
  start: 0,
  hashedEnd: 1,
  ...overrides,
})

/** Tools on a virtual clock: the ticket appears after `ticketAfterMs`; sleeping only advances the clock. */
function tools(slices: SliceFacts[], ticketAfterMs = 0): VerifyTools & { lookups: () => number } {
  let now = 0
  let lookups = 0
  return {
    inspect: () => slices,
    ticket: async () => {
      lookups++
      return now >= ticketAfterMs
    },
    sleep: async (ms) => {
      now += ms
    },
    now: () => now,
    lookups: () => lookups,
  }
}

describe("darwin-signature-verify.ts", () => {
  const options = (extra: string[] = []) => parseArgs(["--identifier", "ai.sisyphuslabs.omo", ...extra, "f"])
  const read = () => new Uint8Array([1])

  test("accepts a Developer ID, hardened-runtime signature and waits for Apple's ticket", async () => {
    const fake = tools([slice()], 40_000)
    const rows = await verifyFiles(options(["--notarized"]), read, fake)
    expect(rows[0]).toContain("ticket served")
    expect(fake.lookups()).toBe(4)
  })

  test.each([
    [{ identifier: "other" }, "identifier other"],
    [{ team: "" }, "CodeDirectory team (none)"],
    [{ signerTeam: "ZZZZZZZZZZ" }, "signed by team ZZZZZZZZZZ"],
    [{ runtime: false }, "hardened runtime flag missing"],
  ] as const)("refuses %p", async (overrides, reason) => {
    await expect(verifyFiles(options(), read, tools([slice(overrides)]))).rejects.toThrow(reason)
  })

  test("refuses a notarized file whose ticket never appears before the deadline", async () => {
    const opts = options(["--notarized", "--ticket-timeout-seconds", "60"])
    await expect(verifyFiles(opts, read, tools([slice()], Number.POSITIVE_INFINITY))).rejects.toThrow(
      "Apple serves no notarization ticket",
    )
  })

  test("--keychain-helper pins the requirement blob, both architectures and no entitlements", async () => {
    const opts = parseArgs(["--identifier", "com.mengmota.omo-keychain-helper", "--keychain-helper", "f"])
    const helper = { identifier: "com.mengmota.omo-keychain-helper", entitlements: false }
    await expect(verifyFiles(opts, read, tools([slice(helper)]))).rejects.toThrow("architectures")
  })

  test("parseArgs refuses a missing identifier or an unknown option", () => {
    expect(() => parseArgs(["f"])).toThrow("usage")
    expect(() => parseArgs(["--identifier", "x", "--bogus", "f"])).toThrow("unknown option: --bogus")
  })
})

const stepSchema = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
})
const canary = z
  .object({
    jobs: z.record(
      z.string(),
      z.object({ "runs-on": z.string(), needs: z.string().optional(), steps: z.array(stepSchema) }),
    ),
  })
  .parse(load(readFileSync(canaryPath, "utf8"))).jobs
function canaryJob(name: string) {
  const job = canary[name]
  if (!job) throw new Error(`macos-signing-canary.yml has no ${name} job`)
  return job
}

describe("macos-signing-canary.yml", () => {
  test("only the hosted Ubuntu sign job sees signing material, and it builds nothing", () => {
    expect(Object.keys(canary).filter((name) => /secrets\./.test(JSON.stringify(canaryJob(name))))).toEqual(["sign"])
    const sign = canaryJob("sign")
    expect(sign["runs-on"]).toMatch(/^ubuntu-/)
    const required = sign.steps.find((step) => step.run?.includes("rcodesign-sign-and-notarize.sh"))
    expect(required?.env?.MACOS_SIGNING_REQUIRED).toBe("true")
    for (const step of sign.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}( |$)/)
      expect(step.run ?? "").not.toMatch(/\bbun (install|test|run build)\b/)
    }
  })

  test("the keyless macOS job refuses bytes the sign job did not produce before it checks them", () => {
    const verify = canaryJob("verify-macos")
    expect(verify["runs-on"]).toBe("instabox-macos")
    expect(verify.needs).toBe("sign")
    const names = verify.steps.map((step) => step.name ?? step.uses ?? "")
    expect(names.indexOf("Refuse bytes that differ from what the signing job produced")).toBeLessThan(
      names.indexOf("Check signatures, requirement and Gatekeeper on macOS"),
    )
    const check = verify.steps.find((step) => step.name === "Check signatures, requirement and Gatekeeper on macOS")
    expect(check?.run).toContain('bash .github/scripts/await-gatekeeper.sh "${files[@]}"')
    expect(check?.run).toContain("keychain-helper-release.ts verify")
  })
})
