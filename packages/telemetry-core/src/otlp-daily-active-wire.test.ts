import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import codex from "../../omo-codex/src/telemetry/telemetry-schema.json"
import opencode from "../../omo-opencode/src/shared/telemetry-schema.json"
import { createDailyActiveCollectorTransport } from "./otlp-daily-active"
import { attributeMap, decodeLogs, logRecordsOf } from "./otlp-test-support"

for (const [product, event, artifact] of [
  ["omo-codex", "omo_codex_daily_active", codex],
  ["omo-opencode", "omo_daily_active", opencode],
] as const) {
  test(`${product} sends every required resource attribute in its collector request`, async () => {
    const root = mkdtempSync(join(tmpdir(), "edition-wire-"))
    const hash = "a".repeat(64)
    const posts: Uint8Array[] = []
    const paths: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        paths.push(path)
        if (path === "/v1/register") return Response.json({ key: `v1.${product}.${hash}.kid.mac` })
        if (path !== "/v1/logs") return new Response(null, { status: 404 })
        posts.push(new Uint8Array(await request.arrayBuffer()))
        return new Response(null, { status: 200 })
      },
    })
    const transport = createDailyActiveCollectorTransport({
      product,
      event,
      root,
      productEnvPrefix: product.toUpperCase().replace("-", "_"),
      env: { OMO_TELEMETRY_ENDPOINT: server.url.origin },
    })
    try {
      transport.capture({ distinctId: hash, event, properties: { package_version: "1.0.0" } })
      await transport.flush?.()
      expect(paths).toEqual(["/v1/register", "/v1/logs"])
      const [body] = posts
      if (!body) throw new Error("expected an OTLP log request")
      const request = decodeLogs(body)
      const resource = attributeMap(request.resourceLogs[0]?.resource?.attributes ?? [])
      for (const [key, schema] of Object.entries(artifact.resource)) {
        if (schema.required) expect(resource).toHaveProperty([key])
      }
      expect(resource["omo.install.hash"]).toBe(hash)
      expect(logRecordsOf(request).map((record) => record.eventName)).toEqual([`omo.${event}`])
    } finally {
      await transport.shutdown()
      await server.stop(true)
      rmSync(root, { recursive: true, force: true })
    }
  })
}
