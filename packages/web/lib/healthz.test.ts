// Next's runtime installs globalThis.AsyncLocalStorage before loading any server module. The matcher helper
// loads server modules without it, which would cache Next's fake storage for every later test file in this run.
import "next/dist/server/node-environment-baseline"

import { describe, expect, test } from "bun:test"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"

import { GET } from "../app/healthz/route"
import { config } from "../proxy"

// Uptime router contract (#15711): /healthz answers a constant from the Worker, never a localized page.
describe("/healthz liveness route", () => {
  test("#given GET /healthz #when handled #then it returns the constant liveness body, uncached", async () => {
    const response = GET()

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("application/json")
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.text()).toBe('{"ok":true,"service":"oh-my-openagent-web"}')
  })

  test("#given the locale proxy matcher #when /healthz is requested #then the proxy does not run", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: "https://omo.dev/healthz" })).toBe(false)
    expect(unstable_doesMiddlewareMatch({ config, url: "https://omo.dev/docs" })).toBe(true)
  })
})
