// Run by omo-sdk-built-boundary.test.mjs in a child process whose credential store is the private state file: the BUILT
// root loads the BUILT enroll file through the plugin manifest's import map, as a shipped process does, and every account
// call goes through the root's own session to the fake service at OMO_SERVICE_API_URL.
import { createOmoSdk } from "../runtime/omo-sdk/sdk.js"

const json = (value) => JSON.stringify(value)
const answer = (stdout, exitCode = 0) => ({ exitCode, stdout: stdout.join("\n"), timedOut: false })

// A signed-out Linux target with omo installed that answers the invite route's keys step; the mint refusal ends the
// enroll before anything else is asked. `name` is the name it reports, which the fake service keys its answer on.
const target = (name) => ({
  name: "target.example.test",
  exec: async (command, options = {}) => {
    if (command.startsWith("uname -s")) return answer(["Linux", "x86_64", "omo:present", "Linger=yes"])
    if (command.includes("account sign-in --check")) return answer([json({ event: "ready", via: ["code", "invite"] })])
    if (command.includes("account show")) return answer([json({ signedIn: false })], 4)
    if (command.includes("account sign-in --stdin") && JSON.parse(options.stdin ?? "{}").step === "keys")
      return answer([json({ event: "invite_keys", signingKey: "K".repeat(43), platform: "linux", name })])
    throw new Error(`unscripted command ${command}`)
  },
  spawn: async () => ({}),
})

// The public entry, as a shipped caller uses it: the mint refusal ends the enroll before read_back would wait.
const sdk = createOmoSdk({ env: { OMO_SERVICE_API_URL: process.env.OMO_SERVICE_API_URL } })
const enroll = (name) => sdk.devices.enroll({ target: target(name), via: "invite", deviceName: name })
const observed = {
  invitesOff: await enroll("off"),
  rateLimited: await enroll("rate"),
  revokedConcurrently: await sdk.devices.revoke({ device: "dev-gone", confirm_name: "gone" }),
  revokeUnknown: await sdk.devices.revoke({ device: "dev-none", confirm_name: "none" }),
}
sdk.close?.()
process.stdout.write(`${json(observed)}\n`)
