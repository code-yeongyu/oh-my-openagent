import { writeFileSync } from "node:fs"

import { afterEach, describe, expect, it } from "bun:test"

import { ControlledClock } from "./controlled-clock-test-support.js"
import {
  createWorkspaceEditTestHarness,
  diagnostic,
  readEvents,
  waitForEventCountBySubscription,
} from "./workspace-apply-edit-test-support.js"

const harness = createWorkspaceEditTestHarness()
const freshnessMs = 3_000
const quiescenceMs = 250
const typeScriptCommand = "typescript.tsserverRequest"

afterEach(harness.cleanup)

async function openCleanFile(
  clock: ControlledClock,
  typeScriptDiagnostics: Record<string, unknown>,
  publishTrigger?: "typeScriptDiagnosticRequest" | "didChange:3",
) {
  const context = await harness.makeClient(
    {
      capabilities: { executeCommandProvider: { commands: [typeScriptCommand] } },
      typeScriptDiagnostics,
      publishDiagnostics: [
        { trigger: "didOpen", diagnostics: [], awaitClientDelivery: true },
        ...(publishTrigger
          ? [
              {
                trigger: publishTrigger,
                version: publishTrigger === "didChange:3" ? 3 : 2,
                diagnostics: [diagnostic("current")],
              },
            ]
          : []),
      ],
    },
    { diagnosticsFreshnessTimeoutMs: freshnessMs, versionlessPublishQuiescenceMs: quiescenceMs, timerProvider: clock },
  )
  await context.client.openFile(context.source)
  const first = context.client.diagnostics(context.source)
  await clock.waitForTimer(quiescenceMs)
  clock.advanceBy(quiescenceMs)
  expect(await first).toEqual({ items: [] })
  return context
}

describe("LspClient TypeScript diagnostics confirmation", () => {
  it("confirms a newer clean document without a second publish or advancing the freshness clock", async () => {
    const clock = new ControlledClock()
    const context = await openCleanFile(clock, {})
    writeFileSync(context.source, "const before = 2;\n")

    expect(await context.client.diagnostics(context.source)).toEqual({ items: [] })
    const requests = readEvents(context.events).filter((event) => event.method === "workspace/executeCommand")
    expect(
      requests.map(({ params }) =>
        params && typeof params === "object" && "arguments" in params && Array.isArray(params.arguments)
          ? params.arguments[0]
          : undefined,
      ),
    ).toEqual(["syntacticDiagnosticsSync", "semanticDiagnosticsSync", "suggestionDiagnosticsSync"])
  })

  it("keeps the ordinary timeout rather than returning the previous clean result if a newer check finds an error", async () => {
    const clock = new ControlledClock()
    const context = await openCleanFile(clock, { semanticDiagnosticsSync: [{ code: 2322 }] })
    writeFileSync(context.source, 'const before: number = "new error";\n')

    const scheduledBefore = clock.scheduledDelays.length
    const pending = context.client.diagnostics(context.source)
    // Syntax request + race waiter + semantic request + fallback waiter.
    await clock.waitForScheduled(scheduledBefore + 4)
    clock.advanceBy(freshnessMs)

    expect((await pending).transientError?.kind).toBe("freshness_timeout")
    expect(readEvents(context.events).filter((event) => event.method === "workspace/executeCommand")).toHaveLength(2)
  })

  it("delivers the exact-version publish even if the TypeScript confirmation never responds", async () => {
    const clock = new ControlledClock()
    const context = await openCleanFile(clock, { syntacticDiagnosticsSync: "hang" }, "typeScriptDiagnosticRequest")
    writeFileSync(context.source, "const before: number = ;\n")

    expect(await context.client.diagnostics(context.source)).toEqual({ items: [diagnostic("current")] })
    expect(readEvents(context.events).filter((event) => event.method === "workspace/executeCommand")).toHaveLength(1)
  })

  it("does not return a clean check for an edit overtaken by a newer document version", async () => {
    const clock = new ControlledClock()
    const context = await openCleanFile(clock, { suggestionDiagnosticsSync: "releaseOnDidChange" }, "didChange:3")
    writeFileSync(context.source, "const before = 2;\n")
    const pending = context.client.diagnostics(context.source)
    const requests = await waitForEventCountBySubscription(
      context.events,
      (event) => event.type === "clientRequest" && event.method === "workspace/executeCommand",
      3,
    )
    expect(requests).toHaveLength(3)
    writeFileSync(context.source, "const before: number = ;\n")
    await context.client.openFile(context.source)

    expect(await pending).toEqual({ items: [diagnostic("current")] })
    const [cancel] = await waitForEventCountBySubscription(
      context.events,
      (event) => event.method === "$/cancelRequest",
      1,
    )
    expect(cancel?.params).toEqual({ id: requests[2]?.id })
  })
})
