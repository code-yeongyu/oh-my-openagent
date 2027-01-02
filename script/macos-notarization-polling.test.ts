/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const signingScript = new URL("../.github/scripts/macos-sign-and-notarize.sh", import.meta.url)
const gatekeeperScript = new URL("../.github/scripts/await-gatekeeper.sh", import.meta.url)
const signingMaterial = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]
// The signing script only runs on macOS runners; under Windows bash the PATH stubs cannot shadow the real tools.
const bashRuns = process.platform !== "win32" && spawnSync("bash", ["-c", "exit 0"]).status === 0
const posixBashTest = test.skipIf(process.platform === "win32" || !bashRuns)

const NOTARIZED = "0 source=Notarized Developer ID"
const NOT_YET = "3 source=Unnotarized Developer ID"
const CDHASH = "6e41c30d3ce63a9635ec3463cd8790101d9caabd"
const TICKET = "0"
const NO_TICKET = "1"

/** A repo-shaped sandbox with the signing script, a stub bin dir, and no signing material in the environment. */
function sandbox(): { root: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "omo-macos-notarize-"))
  mkdirSync(join(root, ".github", "scripts"), { recursive: true })
  copyFileSync(signingScript, join(root, ".github", "scripts", "macos-sign-and-notarize.sh"))
  copyFileSync(gatekeeperScript, join(root, ".github", "scripts", "await-gatekeeper.sh"))
  mkdirSync(join(root, "bin"))
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}` }
  for (const name of [...signingMaterial, "MACOS_SIGNING_REQUIRED"]) delete env[name]
  return { root, env }
}

/** Fake macOS toolchain: a signing keychain, codesign, a notarytool whose `info` answers from a script, and spctl. */
function notarySandbox(
  infoAnswers: readonly string[],
  spctlAnswers: readonly string[] = [NOTARIZED],
  ticketAnswers: readonly string[] = [TICKET],
): { root: string; env: NodeJS.ProcessEnv; binary: string } {
  const { root, env } = sandbox()
  const bin = join(root, "bin")
  const answers = join(root, "info-answers")
  writeFileSync(answers, `${infoAnswers.join("\n")}\n`)
  const assessments = join(root, "spctl-answers")
  writeFileSync(assessments, `${spctlAnswers.join("\n")}\n`)
  writeFileSync(
    join(bin, "security"),
    `#!/bin/bash
case "$1" in
  list-keychains) echo '    "/login.keychain-db"' ;;
  find-identity) echo '  1) ABCDEF "Developer ID Application: Test (TEAM123456)"' ;;
esac
exit 0
`,
  )
  writeFileSync(
    join(bin, "codesign"),
    `#!/bin/bash
if [ "$1" = -dv ]; then echo "flags=0x10000(runtime) TeamIdentifier=TEAM123456" >&2; fi
if [ "$1" = -dvvv ]; then echo "CDHash=${CDHASH}" >&2; exit "${"$"}{CODESIGN_EXIT:-0}"; fi
exit 0
`,
  )
  writeFileSync(
    join(bin, "xcrun"),
    `#!/bin/bash
shift
case "$1" in
  submit) echo '{"id":"sub-1"}' ;;
  info)
    line=$(head -n 1 "${answers}"); sed -i.bak 1d "${answers}"
    [ "$line" = FAIL ] && { echo "The request timed out." >&2; exit 1; }
    echo "{\\"id\\":\\"sub-1\\",\\"status\\":\\"$line\\"}" ;;
  log) echo '{"issues":[]}' ;;
esac
`,
  )
  writeFileSync(
    join(bin, "spctl"),
    `#!/bin/bash
echo call >> "${root}/spctl-calls"
echo "${"$7"}" >> "${root}/spctl-files"
line=$(head -n 1 "${assessments}")
[ "$(wc -l < "${assessments}")" -gt 1 ] && sed -i.bak 1d "${assessments}"
echo "file: assessed"; echo "${"$"}{line#* }"; exit "${"$"}{line%% *}"
`,
  )
  writeFileSync(
    join(bin, "ditto"),
    `#!/bin/bash
find "\${@: -2:1}" -type f -exec cat {} \\; -exec echo \\; > "${root}/archived-files"
touch "\${@: -1}"
`,
  )
  const tickets = join(root, "ticket-answers")
  writeFileSync(tickets, `${ticketAnswers.join("\n")}\n`)
  // Stands in for notarization-ticket.ts, whose reading of Apple's answer publish-operator-darwin-services.test.ts covers.
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/bash
[ "$3" = "${CDHASH}" ] || exit 1
[ -z "${"$"}{LOOKUP_SECONDS:-}" ] || echo $(( $(cat "${root}/clock") + LOOKUP_SECONDS )) > "${root}/clock"
line=$(head -n 1 "${tickets}")
[ "$(wc -l < "${tickets}")" -gt 1 ] && sed -i.bak 1d "${tickets}"
exit "$line"
`,
  )
  for (const tool of ["security", "codesign", "xcrun", "spctl", "ditto", "bun"]) chmodSync(join(bin, tool), 0o755)
  const binary = join(root, "omo-darwin-arm64")
  writeFileSync(binary, "binary")
  const material = {
    CSC_LINK: Buffer.from("p12").toString("base64"),
    CSC_KEY_PASSWORD: "pw",
    APPLE_API_KEY: "key",
    APPLE_API_KEY_ID: "KEY",
    APPLE_API_ISSUER: "issuer",
  }
  return {
    root,
    binary,
    env: {
      ...env,
      ...material,
      RUNNER_TEMP: root,
      NOTARY_POLL_SECONDS: "0",
      NOTARY_TIMEOUT_SECONDS: "30",
      GATEKEEPER_POLL_SECONDS: "0",
      GATEKEEPER_TIMEOUT_SECONDS: "30",
    },
  }
}

function runSigning(root: string, env: NodeJS.ProcessEnv, binary: string) {
  return spawnSync(
    "bash",
    [join(root, ".github", "scripts", "macos-sign-and-notarize.sh"), "--identifier", "ai.sisyphuslabs.omo", binary],
    { cwd: root, env, encoding: "utf8" },
  )
}

function spctlCalls(root: string): number {
  return readFileSync(join(root, "spctl-calls"), "utf8").trim().split("\n").length
}

function spctlFiles(root: string): string[] {
  return readFileSync(join(root, "spctl-files"), "utf8").trim().split("\n")
}

describe("notarization polling", () => {
  posixBashTest("submits every input even when two share a basename", () => {
    const { root, env, binary } = notarySandbox(["Accepted"])
    try {
      mkdirSync(join(root, "arm64"))
      mkdirSync(join(root, "amd64"))
      const arm = join(root, "arm64", "comment-checker")
      const amd = join(root, "amd64", "comment-checker")
      writeFileSync(arm, "arm64 build")
      writeFileSync(amd, "amd64 build")
      rmSync(binary)
      const result = spawnSync(
        "bash",
        [
          join(root, ".github", "scripts", "macos-sign-and-notarize.sh"),
          "--identifier",
          "ai.sisyphuslabs.comment-checker",
          arm,
          amd,
        ],
        { cwd: root, env, encoding: "utf8" },
      )
      expect(result.status, result.stderr).toBe(0)
      const archived = readFileSync(join(root, "archived-files"), "utf8").trim().split("\n")
      expect(archived).toHaveLength(2)
      expect(archived.sort()).toEqual(["amd64 build", "arm64 build"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("keeps polling through transient notarytool errors until Apple accepts", () => {
    const { root, env, binary } = notarySandbox(["FAIL", "In Progress", "FAIL", "Accepted"])
    try {
      const result = runSigning(root, env, binary)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("notarization sub-1: Accepted")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("fails when Apple rejects the submission", () => {
    const { root, env, binary } = notarySandbox(["In Progress", "Invalid"])
    try {
      const result = runSigning(root, env, binary)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("notarization was not accepted (status: Invalid)")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Release contract: a binary Apple accepted must not fail the publish because its ticket has not reached Gatekeeper yet,
// and nothing else may be retried.
describe("Gatekeeper check after notarization", () => {
  posixBashTest("waits for the ticket while Gatekeeper still reads the binary as unnotarized", () => {
    const { root, env, binary } = notarySandbox(["Accepted"], [NOT_YET, NOT_YET, NOTARIZED])
    try {
      const result = runSigning(root, env, binary)
      expect(result.status, result.stderr).toBe(0)
      expect(spctlCalls(root)).toBe(3)
      expect(result.stdout).toContain("(attempt 3)")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("asks all files first and repeats only the file still open", () => {
    const { root, env, binary } = notarySandbox([], [NOT_YET, NOTARIZED, NOTARIZED], [TICKET])
    const second = join(root, "omo-darwin-x64")
    writeFileSync(second, "binary-x64")
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh"), binary, second], {
        cwd: root,
        env: { ...env, GATEKEEPER_POLL_SECONDS: "0" },
        encoding: "utf8",
      })
      expect(result.status, result.stderr).toBe(0)
      expect(spctlCalls(root)).toBe(3)
      expect(result.stdout.match(/Gatekeeper accepts/g)).toHaveLength(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("fails when the ticket never arrives within the window", () => {
    // given - a clock that advances one second per `date +%s` read, so the window is counted in polls, not in
    // wall-clock time: a 1 s real window with a 0.2 s poll held one poll or several depending on where the
    // start fell inside a second (`date +%s` truncates) and how loaded the runner was (#10847)
    const { root, env, binary } = notarySandbox(["Accepted"], [NOT_YET])
    const clock = join(root, "clock")
    writeFileSync(clock, "1000\n")
    writeFileSync(
      join(root, "bin", "date"),
      `#!/bin/bash
if [ "$1" = "+%s" ]; then now=$(cat "${clock}"); echo $((now + 1)) > "${clock}"; echo "$now"; else exec /bin/date "$@"; fi
`,
    )
    chmodSync(join(root, "bin", "date"), 0o755)
    try {
      // when - a three-second window: the deadline read, then one read after each unaccepted poll
      const result = runSigning(root, { ...env, GATEKEEPER_TIMEOUT_SECONDS: "3", GATEKEEPER_POLL_SECONDS: "0" }, binary)

      // then - it kept polling until the window closed, then reported the binary unaccepted
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Gatekeeper does not accept")
      expect(spctlCalls(root)).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("fails on the first check for any other Gatekeeper answer", () => {
    const { root, env, binary } = notarySandbox(["Accepted"], ["3 source=no usable signature", NOTARIZED])
    try {
      const result = runSigning(root, env, binary)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Gatekeeper does not accept")
      expect(spctlCalls(root)).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// The release checks its signed files on another Mac, minutes after the signing job (run 52735590950).
describe("await-gatekeeper.sh on its own", () => {
  posixBashTest("fails when no signed file is supplied", () => {
    const { root, env } = sandbox()
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh")], {
        cwd: root,
        env,
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("needs a signed file")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  function run(
    spctlAnswers: readonly string[],
    ticketAnswers: readonly string[],
    more: NodeJS.ProcessEnv = {},
    stopped = false,
  ) {
    const { root, env, binary } = notarySandbox([], spctlAnswers, ticketAnswers)
    if (stopped) {
      writeFileSync(join(root, "clock"), "1000\n")
      writeFileSync(join(root, "bin", "date"), `#!/bin/bash\ncat "${root}/clock"\n`)
      chmodSync(join(root, "bin", "date"), 0o755)
    }
    try {
      const script = join(root, ".github", "scripts", "await-gatekeeper.sh")
      const result = spawnSync("bash", [script, binary], { cwd: root, env: { ...env, ...more }, encoding: "utf8" })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr, asked: spctlCalls(root) }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  posixBashTest("waits out a late Gatekeeper once Apple shows the ticket for this file", () => {
    const result = run([NOT_YET, NOT_YET, NOTARIZED], [TICKET])
    expect(result.status, result.stderr).toBe(0)
    expect(result.asked).toBe(3)
    expect(result.stdout).toContain("(attempt 3)")
  })

  for (const [name, spctlAnswers, ticketAnswers, more] of [
    ["Apple has no ticket", [NOT_YET, NOTARIZED], [NO_TICKET], {}],
    ["codesign fails although it prints a hash", [NOT_YET, NOTARIZED], [TICKET], { CODESIGN_EXIT: "1" }],
    ["Gatekeeper gives any other answer", ["3 source=no usable signature", NOTARIZED], [TICKET], {}],
    [
      "Gatekeeper exits successfully but says the ticket is not visible",
      ["0 source=Unnotarized Developer ID", NOTARIZED],
      [TICKET],
      {},
    ],
    [
      "Gatekeeper gives an inexact unnotarized source",
      ["3 source=Unnotarized Developer ID (other)", NOTARIZED],
      [TICKET],
      {},
    ],
    ["spctl says notarized but does not end with 0", ["3 source=Notarized Developer ID", NOTARIZED], [TICKET], {}],
    ["the source only begins like the good one", ["0 source=Notarized Developer ID (other)", NOTARIZED], [TICKET], {}],
  ] as const)
    posixBashTest(`fails at once when ${name}`, () => {
      const result = run(spctlAnswers, ticketAnswers, more)
      expect(result.status).toBe(1)
      expect(result.asked).toBe(1)
      expect(result.stderr).toContain("Gatekeeper does not accept")
    })

  posixBashTest("looks at the clock after the lookup, not before it", () => {
    // The clock moves only through the lookup, which takes longer than the whole window.
    const result = run([NOT_YET, NOTARIZED], [TICKET], { GATEKEEPER_TIMEOUT_SECONDS: "30", LOOKUP_SECONDS: "31" }, true)
    expect(result.status).toBe(1)
    expect(result.asked).toBe(1)
    expect(
      run([NOT_YET, NOTARIZED], [TICKET], { GATEKEEPER_TIMEOUT_SECONDS: "30", LOOKUP_SECONDS: "29" }, true).status,
    ).toBe(0)
  })

  posixBashTest("shares one timeout clock across files and includes each ticket lookup", () => {
    const { root, env, binary } = notarySandbox([], [NOT_YET, NOTARIZED, NOT_YET, NOTARIZED], [TICKET])
    const second = join(root, "omo-darwin-x64")
    writeFileSync(second, "binary-x64")
    writeFileSync(join(root, "clock"), "1000\n")
    writeFileSync(
      join(root, "bin", "date"),
      `#!/usr/bin/env bash
if [ "$1" = "+%s" ]; then now=$(cat "${join(root, "clock")}"); echo $((now + 1)) > "${join(root, "clock")}"; echo "$now"; else exec /bin/date "$@"; fi
`,
    )
    chmodSync(join(root, "bin", "date"), 0o755)
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh"), binary, second], {
        cwd: root,
        env: { ...env, GATEKEEPER_TIMEOUT_SECONDS: "4", GATEKEEPER_POLL_SECONDS: "0", LOOKUP_SECONDS: "2" },
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(spctlCalls(root)).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("asks every file again and names a later file that never becomes accepted", () => {
    const { root, env, binary } = notarySandbox(
      [],
      [NOTARIZED, NOT_YET, NOT_YET, "3 source=no usable signature"],
      [TICKET],
    )
    const second = join(root, "omo-darwin-x64")
    writeFileSync(second, "binary-x64")
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh"), binary, second], {
        cwd: root,
        env: { ...env, GATEKEEPER_POLL_SECONDS: "0" },
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(spctlFiles(root)).toEqual([binary, second, second, second])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("fails immediately when a later file is rejected after the first succeeds", () => {
    const { root, env, binary } = notarySandbox([], [NOTARIZED, "3 source=no usable signature"])
    const second = join(root, "omo-darwin-x64")
    writeFileSync(second, "binary-x64")
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh"), binary, second], {
        cwd: root,
        env,
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(spctlFiles(root)).toEqual([binary, second])
      expect(result.stderr).toContain("Gatekeeper does not accept")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("does not restart the shared timeout clock for a later file", () => {
    const { root, env, binary } = notarySandbox(
      [],
      [NOT_YET, NOTARIZED, NOT_YET, "3 source=no usable signature"],
      [TICKET],
    )
    const second = join(root, "omo-darwin-x64")
    writeFileSync(second, "binary-x64")
    const clock = join(root, "clock")
    writeFileSync(clock, "1000\n")
    writeFileSync(
      join(root, "bin", "date"),
      `#!/bin/bash
if [ "$1" = "+%s" ]; then now=$(cat "${clock}"); echo $((now + 1)) > "${clock}"; echo "$now"; else exec /bin/date "$@"; fi
`,
    )
    chmodSync(join(root, "bin", "date"), 0o755)
    try {
      const result = spawnSync("bash", [join(root, ".github", "scripts", "await-gatekeeper.sh"), binary, second], {
        cwd: root,
        env: { ...env, GATEKEEPER_TIMEOUT_SECONDS: "2", GATEKEEPER_POLL_SECONDS: "0" },
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(spctlFiles(root)).toEqual([binary, second, binary])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("fails when the window is over", () => {
    const result = run([NOT_YET], [TICKET], { GATEKEEPER_TIMEOUT_SECONDS: "0" })
    expect(result.status).toBe(1)
    expect(result.asked).toBe(1)
  })
})
