import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { stripAnsi } from "./strip-ansi.mjs"
import { compileRedactions, redactEvidence } from "./web-terminal-redaction.mjs"

const LEGACY = { signingPrivateKey: "synthetic-signing-private", sealingPrivateKey: "synthetic-sealing-private" }

function stderrTail(stderr, base) {
  const roots = [base, realpathSync(base), homedir(), process.cwd()]
  const redactions = [...new Set(roots.flatMap((root) => [root, root.replaceAll("\\", "/")])), ...Object.values(LEGACY)]
  const rules = compileRedactions({ redactions, redactRegexes: [] })
  // Redact before truncating so a secret crossing the start of the tail cannot lose its label.
  return redactEvidence(stripAnsi(stderr ?? ""), rules).slice(-2000)
}

// Only an actual version answer AND removal on that first invocation prove the upgrade path (#10890).
export async function checkFirstCommand(dirs, evidence, runVersion) {
  const file = join(dirs.home, ".omo", "credentials.json")
  writeFileSync(file, JSON.stringify(LEGACY), { mode: 0o644 })
  let run
  try {
    run = await runVersion()
  } catch (error) {
    // Copying the download can fail before launch. A deadline may already have partial output.
    run = { error, stdout: error.stdout, stderr: error.stderr }
  }
  const receipt = {
    status: run.status ?? run.code ?? null,
    signal: run.signal ?? null,
    errorCode: run.error ? (run.error.code ?? "UNKNOWN") : null,
    stderrTail: stderrTail(run.stderr, dirs.base),
    versionAnswered: /^(?:omo \S+ \(engine: senpi |\S+ dev build\r?\nomo +[0-9a-f]{40} )/.test(run.stdout ?? ""),
    removed: !existsSync(file),
  }
  if (evidence) {
    mkdirSync(evidence, { recursive: true })
    writeFileSync(join(evidence, "legacy-credentials.json"), JSON.stringify(receipt, null, 2))
  }
  const { errorCode, status, signal } = receipt
  if (errorCode || signal || status !== 0) {
    throw new Error(`FAIL binary --version: error=${errorCode} status=${status} signal=${signal}`)
  }
  if (!receipt.versionAnswered) throw new Error("FAIL binary --version did not print the OmO version")
  if (!receipt.removed)
    throw new Error("FAIL the binary's first `--version` left the legacy plaintext ~/.omo/credentials.json")
}
