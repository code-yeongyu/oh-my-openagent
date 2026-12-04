import type { RootCallKey } from "../contract"
import type { OmoSdkPorts } from "../options"
import { CANARIES, INPUT_CANARY } from "./non-disclosure-canaries"

// The id a rename just sent: only its own read-back lists it, so no later call sees another caller's input.
let renamedId: string | undefined
export async function healthyAccountService(path: string, init?: { readonly method?: string }): Promise<unknown> {
  if (path === "/v1/me")
    return { user: { email: "owner@example.test", token: CANARIES.oauthToken }, account: { id: "acct-1" } }
  if (path === "/v1/devices") {
    const id = renamedId ?? "dev-2"
    renamedId = undefined
    return {
      devices: [
        { id: "dev-1", name: "laptop", current: true, revokedAt: null, token: CANARIES.oauthToken },
        { id, name: "studio", revokedAt: null, secret: CANARIES.refreshToken },
      ],
    }
  }
  if (init?.method === "PATCH") {
    const id = decodeURIComponent(path.slice("/v1/devices/".length))
    renamedId = id
    return { id, name: "studio", revokedAt: null, token: CANARIES.oauthToken }
  }
  return { token: CANARIES.oauthToken }
}

// Healthy: the code event shows the user code (by design only to onUserCode), then the device is signed in.
export const healthySignIn: NonNullable<OmoSdkPorts["signInProcess"]> = async ({ onLine }) => {
  onLine(
    JSON.stringify({
      event: "code",
      verificationUri: "https://accounts.example.test/device",
      userCode: CANARIES.userCode,
      matchingCode: "MATCH-1",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  )
  onLine(
    JSON.stringify({
      event: "signed_in",
      device: { id: "dev-9", name: "new" },
      deviceService: "on",
      token: CANARIES.oauthToken,
    }),
  )
  return { code: 0 }
}

// devices.enroll's target is a live object no schema sample builds, so the driver hands the call this one: a machine that
// signs in and whose every output line carries a canary beside the fields enroll reads, so nothing the target prints may
// reach an answer. Its user code goes only to onUserCode, by design, and the invite the mint or a grant's spend answers
// (a canary too) only to the redeem's stdin.
const ENROLL_DIR = "/tmp/omo-enroll.Canary01"
export const ENROLL_INVITE = `dit1.Q0FOQVJZ.${CANARIES.socketSecret}`
const canaryLine = (value: Record<string, unknown>) => JSON.stringify({ ...value, token: CANARIES.oauthToken })
const canaryTarget = {
  name: "target.example.test",
  exec: async (command: string, options?: { readonly stdin?: string }) => {
    const answer = (lines: readonly string[], exitCode = 0) => ({ exitCode, stdout: lines.join("\n"), timedOut: false })
    if (command.startsWith("uname -s")) return answer(["Linux", "x86_64", "omo:present", "Linger=yes"])
    if (command.includes("account sign-in --check"))
      return answer([canaryLine({ event: "ready", via: ["code", "invite"] })])
    if (command.includes("account sign-in --stdin"))
      return answer([
        JSON.parse(options?.stdin ?? "{}").step === "keys"
          ? canaryLine({ event: "invite_keys", signingKey: "K".repeat(43), platform: "linux", name: "agent-box" })
          : canaryLine({ event: "signed_in", device: { id: "dev-1", name: "agent-box" }, deviceService: "on" }),
      ])
    if (command.includes("account show")) return answer([canaryLine({ signedIn: false })], 4)
    if (command.includes("mktemp -d")) return answer([ENROLL_DIR])
    if (command.includes("events.jsonl; if"))
      return answer([
        canaryLine({
          event: "code",
          verificationUri: "https://accounts.example.test/device",
          userCode: CANARIES.userCode,
          matchingCode: "MATCH-1",
          expiresAt: "2099-01-01T00:00:00Z",
        }),
        canaryLine({ event: "signed_in", device: { id: "dev-1", name: "laptop" }, deviceService: "on" }),
        "omo-enroll:exited",
      ])
    return answer([CANARIES.socketSecret])
  },
  spawn: async () => ({ secret: CANARIES.socketSecret }),
}
// A credential handed over to account.adopt, its secrets canaries; read once, so each drive gets a fresh stream.
const handedOverCredential = () =>
  new Response(
    JSON.stringify({
      device: { id: "dev-adopted", name: "adopted-laptop" },
      accessToken: CANARIES.accessToken,
      accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
      refreshToken: CANARIES.refreshToken,
      signingPrivateKey: CANARIES.privateKey,
      sealingPrivateKey: CANARIES.privateKey,
    }),
  ).body
// devices.enroll runs the invite route with every optional field (so it spends a grant) and with the required ones only
// (a plain invite), and the code route once with its callback and once without.
export const LIVE_INPUTS: Partial<Record<RootCallKey, Readonly<Record<string, unknown>>>> = {
  "deviceService.unregisterEndpoint": { agentDir: `/${INPUT_CANARY}` },
  "devices.enroll": { target: canaryTarget, via: "invite" },
  "account.adopt": {
    get credential() {
      return handedOverCredential()
    },
  },
  "account.credentials.handOver": { what: "stored_credential", destination: { kind: "terminal" } },
}
export const EXTRA_INPUTS: Partial<Record<RootCallKey, readonly Readonly<Record<string, unknown>>[]>> = {
  "threads.read": [
    { thread: INPUT_CANARY, cursor: INPUT_CANARY },
    { thread: INPUT_CANARY, delivery_id: INPUT_CANARY },
    { thread: INPUT_CANARY, wait_ms: 0 },
    { thread: INPUT_CANARY, wait_ms: 1, idempotency_key: INPUT_CANARY },
  ],
  "devices.enroll": [{ target: canaryTarget }, { target: canaryTarget, onUserCode: () => undefined }],
}
