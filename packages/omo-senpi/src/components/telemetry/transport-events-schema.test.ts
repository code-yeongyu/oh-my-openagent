import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTreeSync } from "../../../../../test-support/remove-tree"
import { createBatchId } from "../../../../telemetry-core/src/otlp-spool-dir"
import { frame } from "../../../../telemetry-core/src/otlp-spool-file"
import {
  attributeMap,
  decodeLogs,
  logRecordsOf,
  makeTransport,
  recordingFetch,
} from "../../../../telemetry-core/src/otlp-test-support"
import { OMO_NATIVE_EVENT_SCHEMAS } from "./event-schemas"
import type { TelemetryArtifact } from "./telemetry-artifact"

const SHIPPED: TelemetryArtifact = JSON.parse(
  readFileSync(new URL("../../../plugin/telemetry-schema.json", import.meta.url), "utf8"),
)
const SENDER = new URL("../../../../telemetry-core/src/", import.meta.url)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root)
})

/** The events the transport sends on its own account, next to the captured ones: each `#emit("<name>", ...)`. */
function transportEvents(): string[] {
  return readdirSync(SENDER)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .flatMap((name) => [...readFileSync(new URL(name, SENDER), "utf8").matchAll(/#emit\(\s*["'`]([^"'`]+)/g)])
    .map((match) => match[1] ?? "")
}

// The collector refuses a record whose event the shipped schema does not declare, so its loss is never seen (#18002).
describe("every event that can be sent is declared in the shipped schema", () => {
  test("#given the captured events and the transport's own #when looked up #then none is missing", () => {
    const own = transportEvents()
    expect(own).toContain("client_dropped")
    const sent = [...Object.keys(OMO_NATIVE_EVENT_SCHEMAS), ...own].map((name) => `omo.${name}`)
    expect(sent.filter((name) => SHIPPED.events[name] === undefined)).toEqual([])
  })

  test("#given a batch that expired unsent #when the sender reports the loss #then the record fits the shipped schema", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-client-dropped-"))
    roots.push(root)
    mkdirSync(join(root, "spool"))
    const expired = createBatchId(Date.now() - 15 * 24 * 60 * 60 * 1000)
    writeFileSync(
      join(root, "spool", `batch-logs-${expired}.otlp`),
      Buffer.concat([frame(new Uint8Array([1, 1])), frame(new Uint8Array([8, 1]))]),
    )
    const { calls, fetch } = recordingFetch()
    const transport = makeTransport(join(root, "spool"), { fetch })

    transport.sweep()
    await transport.flush()

    const [report, ...others] = calls.flatMap((call) => logRecordsOf(decodeLogs(call.body)))
    expect(others).toEqual([])
    const declared = SHIPPED.events[report?.eventName ?? ""] ?? {}
    const sent = attributeMap(report?.attributes ?? [])
    expect(Object.keys(sent).sort()).toEqual(Object.keys(declared).sort())
    expect(declared["omo.dropped.cause"]?.values).toContain(String(sent["omo.dropped.cause"]))
    expect(sent["omo.dropped.count"]).toBe(1)
  })
})
