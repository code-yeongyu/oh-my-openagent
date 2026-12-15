import { describe, expect, it } from "bun:test"
import { findAvailablePort } from "./callback-server"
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

  // Only the hardened server in callback-server.ts scopes the listener to the registered path; a second
  // implementation that treats every path as the callback fails here.
  it("answers any other path with a plain-text 404 and still completes on the registered path", async () => {
    const port = await findAvailablePort()
    const redirectUri = `http://127.0.0.1:${port}/callback`
    const hits: { stray?: Promise<Response>; callback?: Promise<Response> } = {}
    const flow = runAuthorizationCodeRedirect({
      issuer,
      authorizationEndpoint: `${issuer}/authorize`,
      callbackPort: port,
      clientId: "client",
      redirectUri,
      openBrowser: (authorizationUrl) => {
        const state = new URL(authorizationUrl).searchParams.get("state") ?? ""
        const stray = fetch(`http://127.0.0.1:${port}/favicon.ico`)
        hits.stray = stray
        hits.callback = stray.then(() => fetch(`${redirectUri}?${new URLSearchParams({ code: "the-code", state })}`))
      },
    })

    const result = await flow
    if (!hits.stray || !hits.callback) throw new Error("the flow never opened the browser")
    const stray = await hits.stray

    expect(stray.status).toBe(404)
    expect(stray.headers.get("content-type")).toStartWith("text/plain")
    expect(stray.headers.get("x-content-type-options")).toBe("nosniff")
    expect((await hits.callback).status).toBe(200)
    expect(result.code).toBe("the-code")
  })
})
