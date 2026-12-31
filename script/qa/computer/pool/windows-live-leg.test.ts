import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const root = mkdtempSync(join(tmpdir(), "windows-live-leg-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const SAMPLE = '{"cores":4,"queue":0,"busy":25}'
const PASSED =
  "running 1 test\ntest t ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"

/** Stands in for the sampler: one sample at once, one more when the leg is over. */
function run(sampler: string, name: string, command: string) {
  const dir = mkdtempSync(join(root, "leg-"))
  const powershell = join(dir, "powershell")
  writeFileSync(powershell, `#!/usr/bin/env bash\n${sampler}\n`)
  chmodSync(powershell, 0o755)
  const done = Bun.spawnSync(
    ["bash", "script/qa/computer/pool/windows-live-leg.sh", "lease-press", name, "bash", "-c", command],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env["PATH"]}`,
        RUNNER_TEMP: dir,
        LIVE_RUNNER: "windows-latest",
        ImageOS: "win25",
        ImageVersion: "1.2",
        RUNNER_ARCH: "X64",
        GITHUB_SHA: "abc",
      },
    },
  )
  const at = join(dir, "windows-live/lease-press")
  const record: unknown = existsSync(`${at}.record.json`) ? JSON.parse(readFileSync(`${at}.record.json`, "utf8")) : null
  return { exitCode: done.exitCode, record, log: readFileSync(`${at}.log`, "utf8") }
}

const SAMPLING = `stop="\${@: -1}"; printf '%s\\r\\n' '${SAMPLE}'; until [[ -e "$stop" ]]; do :; done; echo '${SAMPLE}'`

// The recorder runs in Git Bash. Linux has the same GNU tools; macOS has neither `date +%3N` nor `timeout`.
describe.skipIf(process.platform !== "linux")("windows live leg recorder", () => {
  test("records the transcript, the image and the load around one passing test", () => {
    const { exitCode, record, log } = run(SAMPLING, "t", `printf '%s\\n' '${PASSED}'`)
    expect(exitCode).toBe(0)
    expect(log).toContain("test t ... ok")
    const sample = { cores: 4, queue: 0, busy: 25 }
    expect(record).toMatchObject({
      leg: "lease-press",
      test: "t",
      runner: "windows-latest",
      image: "win25-1.2",
      processor: "X64",
      sha: "abc",
      exit: 0,
      load: [sample, sample],
    })
  })

  test("a red command and a transcript without the test both fail the step and keep the record", () => {
    const red = run(SAMPLING, "t", "echo broke >&2; exit 7")
    expect(red).toMatchObject({ exitCode: 7, record: { exit: 7 } })
    expect(red.log).toContain("broke")
    expect(run(SAMPLING, "t", "echo running 0 tests").exitCode).not.toBe(0)
  })

  test("a probe leg names no test and is left to the grader", () => {
    expect(run(SAMPLING, "-", "echo '{}'")).toMatchObject({ exitCode: 0, record: { test: "-" } })
  })

  test("a sampler that never answers leaves an empty load, not a missing record", () => {
    expect(run("exit 1", "-", "true").record).toMatchObject({ load: [] })
  })
})
