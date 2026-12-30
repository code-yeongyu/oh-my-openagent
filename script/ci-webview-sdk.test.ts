import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { load } from "js-yaml"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY, runWorkflowBashAsync } from "./fixtures/workflow-shell"

const workflow = new URL("../.github/workflows/computer-fixtures.yml", import.meta.url)
const { jobs } = load(readFileSync(workflow, "utf8")) as {
  jobs: Record<string, { steps: { id?: string; run?: string }[] }>
}
const sdk = jobs["webview-windows"].steps.find((step) => step.id === "sdk")?.run
if (!sdk) throw new Error("Missing WebView2 SDK fetch step")

// Run the actual step without a network, a real retry delay or any external Unix utilities (#16864).
const commands = `
PATH=''
GITHUB_OUTPUT="$RUNNER_TEMP/output"
trap 'if [[ -f "$GITHUB_OUTPUT" ]]; then echo "$(<"$GITHUB_OUTPUT")"; fi' EXIT
curl() { echo fetch; }
sleep() { echo wait; }
sha256sum() { read -r digest file; echo "check $digest"; return "$HASH_STATUS"; }
pwsh() { echo "extract $*"; return "$EXTRACT_STATUS"; }
`

function runSdk(hashStatus: number, extractStatus: number) {
  const env = hermeticBashEnv(tmpdir(), { HASH_STATUS: String(hashStatus), EXTRACT_STATUS: String(extractStatus) })
  return runWorkflowBashAsync(tmpdir(), process.cwd(), commands + sdk, env)
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("Windows WebView2 SDK fetch step with a simulated runner PATH", () => {
  test("a verified archive can be unpacked without unzip", async () => {
    const { status, output } = await runSdk(0, 0)
    expect(status).toBe(0)
    expect(output).toContain("check 90778deb1b77e36292828b4b5833c9255c27533f40e0ddd55891ae718944edc4\nextract ")
    expect(output).toContain("Expand-Archive")
    expect(output).toContain("result=WebView2 SDK 1.0.4314.35 fetched and verified on attempt 1")
  })

  test("a digest mismatch exhausts three attempts without extracting", async () => {
    const { status, output } = await runSdk(1, 0)
    expect(status).toBe(1)
    expect(output.match(/^fetch$/gm)).toHaveLength(3)
    expect(output.match(/^wait$/gm)).toHaveLength(2)
    expect(output).not.toContain("extract ")
    expect(output).toContain("result=ENVIRONMENT failure")
  })

  test("an extractor failure stops the step before it reports success", async () => {
    const { status, output } = await runSdk(0, 17)
    expect(status).toBe(17)
    expect(output).not.toContain("result=")
    expect(output).not.toContain("wait")
  })
})
