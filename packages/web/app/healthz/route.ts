// Liveness for the uptime router (#15711): a constant answer from the Worker itself. No env, no secrets, no
// dependency calls. proxy.ts's matcher leaves this path out, so the locale proxy never redirects it.
export const dynamic = "force-dynamic"

const HEALTH_BODY = JSON.stringify({ ok: true, service: "oh-my-openagent-web" })

export function GET(): Response {
  return new Response(HEALTH_BODY, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  })
}
