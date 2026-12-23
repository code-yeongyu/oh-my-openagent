// A compiled account command with a local test issuer and a throwaway keychain. No login keychain or live credentials.
import { dirname, join } from "node:path"
import { createCredentialStore } from "../../../../account-core/src/keystore"
import { resolveHelperAccess } from "../../../../account-core/src/keychain-helper/access"
import { pinVerifiedCopy } from "../../../../account-core/src/keychain-helper/pin"
import { createSignatureChecker } from "../../../../account-core/src/keychain-helper/signature"
import { runAccountVerb } from "../../../account-cli"

const dir = dirname(process.execPath)
const api = process.env.FIXTURE_API ?? ""
if (process.env.OMO_TEST_RUN !== "1" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(api)) throw new Error("test issuer required")
const home = process.env.HOME
if (!home || !home.includes("/.omo-keychain-home-")) throw new Error("isolated test home required")
const keychain = join(dir, "throwaway.keychain-db")
const verbs: string[] = []
const never = async (): Promise<never> => { throw new Error("no fallback to a user keychain") }
// The test helper is ad hoc signed, not a release build. Verify both the test identifier and the exact build we shipped.
const check = createSignatureChecker(undefined, 'identifier "org.example.omo-keychain-test"')
const access = await resolveHelperAccess([join(dir, "omo-keychain")], {
  port: "compiled account test",
  pin: pinVerifiedCopy,
  verify: async (path) => {
    if ((await check(path)) !== "valid") return "invalid"
    return new Bun.CryptoHasher("sha256").update(await Bun.file(path).bytes()).digest("hex") === process.env.FIXTURE_DIGEST ? "valid" : "invalid"
  },
  spawn: (path) => {
    const child = Bun.spawn([path, "--keychain", keychain, "--no-ui"], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {},
    })
    return {
      pid: child.pid,
      send: (line) => {
        verbs.push(JSON.parse(line).verb)
        child.stdin.write(line)
        child.stdin.flush()
      },
      reply: (async () => {
        const reader = child.stdout.getReader()
        const decoder = new TextDecoder()
        let text = ""
        while (!text.includes("\n")) {
          const { done, value } = await reader.read()
          if (done) return null
          text += decoder.decode(value, { stream: true })
        }
        return text.trim()
      })(),
      close: () => { child.stdin.end() },
    }
  },
})
if (access.kind !== "ready") throw new Error(`test helper: ${access.kind}`)
const store = createCredentialStore(api, {
  home, secrets: { get: never, set: never, delete: never },
  keychainHelper: { home, access: async () => access, silently: (run) => run(), noDialog: true },
})
const args = process.argv.slice(2)
if (args[0] !== "account" || !["sign-in --stdin", "show"].includes(args.slice(1).join(" "))) throw new Error("unexpected command")
const lines: string[] = []
const code = await runAccountVerb({
  api, home, store, pinDir: () => home, sleep: async () => {},
  readStdin: () => Bun.stdin.text(), output: line => lines.push(line), error: () => {},
}, args.slice(1))
const last = JSON.parse(lines.at(-1) ?? "{}")
console.log(JSON.stringify({build: process.env.FIXTURE_BUILD, code, verbs, path: access.path, signedIn: last.signedIn, event: last.event, deviceId: last.device?.id}))
