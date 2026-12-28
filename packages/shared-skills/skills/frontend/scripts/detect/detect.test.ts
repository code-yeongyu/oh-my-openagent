import { describe, expect, test } from "bun:test"
import { detectPage } from "./detect"

const reflowFindings = async (css: string) => {
  const html = `<!doctype html><html lang="en"><head><title>t</title><style>${css}</style></head><body><main><h1>Hello</h1></main></body></html>`
  const findings = await detectPage({ kind: "html", html }, { reflow: true, viewports: [] })
  return findings.filter((finding) => finding.ruleId === "viewport-reflow")
}

describe("detectPage with reflow", () => {
  test("#given text that cannot wrap #when the page is stressed at 320 px #then viewport-reflow is reported", async () => {
    expect(await reflowFindings("")).toHaveLength(1)
  })

  test("#given text that can wrap #when the page is stressed at 320 px #then viewport-reflow is not reported", async () => {
    expect(await reflowFindings("h1 { overflow-wrap: anywhere }")).toEqual([])
  })
})
