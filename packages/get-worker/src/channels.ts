import { isQaInstall, recordDownload, requestCountry } from "./datapoint"
import type { RequestContext } from "./env"
import { type Channel, channelPointerKey, isReleaseVersion } from "./release-names"

const POINTER_TTL_SECONDS = 60
// Clients must revalidate every time: a channel pointer kept stale downstream installs an old release.
// The zone's Browser Cache TTL raises any shorter browser-facing max-age (14400 s on get.omo.dev), so
// the one-minute TTL is kept only on the Worker's own edge-cache copy, never on the response.
const CLIENT_CACHE_CONTROL = "no-cache"

// The R2 pointer moves only after a verified mirror. Without it the channel answers 503: any other source could name an
// older release, and an installer would take it.
async function versionOf(ctx: RequestContext, channel: Channel): Promise<string | null> {
  try {
    const object = await ctx.env.RELEASES.get(channelPointerKey(channel))
    if (object === null) return null
    const version = (await object.text()).trim()
    return isReleaseVersion(version) ? version : null
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

export async function serveChannel(request: Request, ctx: RequestContext, channel: Channel): Promise<Response> {
  const cacheKey = new Request(`https://get.omo.dev/channels/${channel}`, { method: "GET" })
  const cached = await ctx.cache.match(cacheKey)
  const response =
    cached ??
    (await (async () => {
      const version = await versionOf(ctx, channel)
      if (version === null) {
        return new Response("channel unavailable\n", { status: 503, headers: { "Cache-Control": "no-store" } })
      }
      const fresh = new Response(`${version}\n`, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": `public, max-age=${POINTER_TTL_SECONDS}`,
          "X-Omo-Source": "r2",
        },
      })
      ctx.waitUntil(ctx.cache.put(cacheKey, fresh.clone()))
      return fresh
    })())
  const headers = new Headers(response.headers)
  if (response.ok) headers.set("Cache-Control", CLIENT_CACHE_CONTROL)
  const served = new Response(response.body, { status: response.status, headers })
  if (request.method === "GET" && served.ok) {
    const version = (await served.clone().text()).trim()
    recordDownload(ctx.env, {
      kind: "channel",
      source: "worker",
      version,
      asset: channel,
      country: requestCountry(request),
      qa: isQaInstall(request),
    })
  }
  return served
}
