import { describe, expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { remainingTestTime } from "../test-support/test-deadline"
import { checkFirstCommand } from "./qa/omo-native-parity-first-command.mjs"

const answer = `console.log("omo 1.0.0 (engine: senpi fixture; scheme nodef)")`
const remove = `require("node:fs").unlinkSync(".omo/credentials.json")`

function fixture(source: string, timeout = Math.max(1, Math.floor(remainingTestTime()))) {
  const base = mkdtempSync(join(tmpdir(), "omo-first-answer-"))
  onTestFinished(() => removeTreeSync(base))
  const home = join(base, "home")
  const evidence = join(base, "evidence")
  mkdirSync(join(home, ".omo"), { recursive: true })
  const entry = join(base, "answer.cjs")
  writeFileSync(entry, source)
  const run = () =>
    checkFirstCommand({ base, home }, evidence, () =>
      spawnSync(process.execPath, [entry, "--version"], {
        cwd: home,
        env: { HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home },
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        windowsHide: true,
      }),
    )
  const receipt = () => JSON.parse(readFileSync(join(evidence, "legacy-credentials.json"), "utf8"))
  return { base, run, receipt }
}

describe("binary parity first command", () => {
  test("#given a version answer #when the file survives #then the receipt distinguishes missing cleanup from startup failure", async () => {
    const { run, receipt } = fixture(answer)
    await expect(run()).rejects.toThrow("left the legacy plaintext")
    expect(receipt()).toEqual({
      status: 0,
      signal: null,
      errorCode: null,
      stderrTail: "",
      versionAnswered: true,
      removed: false,
    })
  })

  test("#given cleanup before a crash #when the child exits #then it fails and uploads only a bounded redacted diagnostic", async () => {
    const { base, run, receipt } = fixture(`
      const content = require("node:fs").readFileSync(".omo/credentials.json", "utf8")
      ${remove}
      ${answer}
      console.error("prefix" + "x".repeat(2200), "token=" + "sensitive".repeat(300), process.cwd(), content, "dispatch failed")
      process.exitCode = 37
    `)
    await expect(run()).rejects.toThrow("status=37")
    const result = receipt()
    expect(result).toMatchObject({ status: 37, signal: null, errorCode: null, versionAnswered: true, removed: true })
    expect(result.stderrTail).toHaveLength(2000)
    expect(result.stderrTail).toContain("dispatch failed")
    expect(result.stderrTail).not.toMatch(/prefix|sensitive|synthetic-/)
    expect(result.stderrTail).not.toContain(base)
  })

  test("#given an unrelated zero exit after cleanup #when no version is answered #then the check refuses it", async () => {
    const { run, receipt } = fixture(`${remove}; console.log('usage')`)
    await expect(run()).rejects.toThrow("did not print")
    expect(receipt()).toMatchObject({ versionAnswered: false, removed: true })
  })

  test("#given a stuck first command #when its budget expires #then the evidence names the timeout", async () => {
    const { run, receipt } = fixture("for (;;) {}", 100)
    await expect(run()).rejects.toThrow("ETIMEDOUT")
    expect(receipt()).toMatchObject({ errorCode: "ETIMEDOUT", removed: false })
  })

  test("#given a clean version answer #when cleanup succeeds #then the first command leaves positive evidence", async () => {
    const { run, receipt } = fixture(`${remove}; ${answer}`)
    await run()
    expect(receipt()).toMatchObject({ status: 0, versionAnswered: true, removed: true })
  })
})
