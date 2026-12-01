import { describe, expect, it } from "bun:test"
import { findAvailablePort } from "./callback-server"
import * as flowModule from "./oauth-authorization-flow"
import { runAuthorizationCodeRedirect } from "./oauth-authorization-flow"

const issuer = "https://auth.example.com"

type BrowserHit = { readonly response: Promise<Response> }

async function runFlowAndHit(callbackQuery: (state: string) => URLSearchParams) {
  const port = await findAvailablePort()
  const redirectUri = `http://127.0.0.1:${port}/callback`
  const hit: { current?: BrowserHit } = {}
  const flow = runAuthorizationCodeRedirect({
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    callbackPort: port,
    clientId: "client",
    redirectUri,
    openBrowser: (authorizationUrl) => {
      const state = new URL(authorizationUrl).searchParams.get("state") ?? ""
      hit.current = { response: fetch(`${redirectUri}?${callbackQuery(state)}`) }
    },
  })
  const outcome = await flow.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  if (!hit.current) throw new Error("the flow never opened the browser")
  return { outcome, response: await hit.current.response }
}

// omo#9979: the live sign-in flow must answer through the one hardened loopback callback server.
describe("authorization-code flow callback responses", () => {
  it("answers an error callback as plain text with nosniff and rejects the sign-in", async () => {
    const { outcome, response } = await runFlowAndHit(
      (state) => new URLSearchParams({ error: "access_denied", error_description: "<script>x</script>", state }),
    )

    expect(outcome.ok).toBe(false)
    expect(response.status).toBe(400)
    expect(response.headers.get("content-type")).toStartWith("text/plain")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
  })

  it("answers an issuer mismatch as plain text with nosniff and without the error detail", async () => {
    const { outcome, response } = await runFlowAndHit(
      (state) =>
        new URLSearchParams({
          code: "do-not-redeem",
          state,
          iss: "https://attacker.example.com",
          error_description: "untrusted",
        }),
    )

    expect(outcome.ok).toBe(false)
    expect(response.status).toBe(400)
    expect(response.headers.get("content-type")).toStartWith("text/plain")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await response.text()).not.toContain("untrusted")
  })

  it("redeems a valid callback on the registered redirect path and port", async () => {
    const { outcome, response } = await runFlowAndHit(
      (state) => new URLSearchParams({ code: "the-code", state, iss: issuer }),
    )

    expect(response.status).toBe(200)
    expect(outcome.ok && outcome.value.code).toBe("the-code")
  })

  // Architecture contract (security): one loopback callback implementation, owned by callback-server.ts.
  it("does not ship a second callback server in the flow module", () => {
    expect(Object.keys(flowModule)).not.toContain("startCallbackServer")
  })
})
