import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildRuntimeManifest, runtimeManifestFileContent } from "../../../script/build-omo-binary"
import { removeTree } from "../../../test-support/remove-tree"
import { credentialId } from "../../account-core/src/keystore"
import { startFakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner"
import { OFFLINE_PEER } from "../../device-service-core/test/local-api/conformance/world"
import { owners, privateDir, signedInCredential, useRemoteCliCleanup } from "./remote-cli-harness"
import { commandTargets, NEW_KEY, PEER, personWorld } from "./remote-person-world"

// The suite preload installs the refusal table. Only fresh launcher processes exercise the first address lookup
// without it (#17333). Linux's private state file lets both launchers read a synthetic account without any OS store.
const native = join(import.meta.dir, "..")
const sidecar = "plugin/extensions/omo-thread-client.js"
const api = "http://127.0.0.1:1"

function stage(root: string): void {
  mkdirSync(join(root, "plugin/extensions"), { recursive: true })
  cpSync(join(native, "package.json"), join(root, "package.json"))
  cpSync(join(native, "../omo-senpi", sidecar), join(root, sidecar))
}

async function open(launcher: string[], device: string) {
  const home = privateDir()
  const omo = join(home, "omo")
  const account = join(omo, "account-state")
  mkdirSync(account, { recursive: true, mode: 0o700 })
  writeFileSync(join(account, `omo-cli-${credentialId(api)}.json`), JSON.stringify(signedInCredential()), {
    mode: 0o600,
  })
  const owner = await startFakeOwner({ stateDir: privateDir(), world: personWorld() })
  owners.push(owner)
  const child = Bun.spawn([...launcher, "remote", "open", device, "--project", "/tmp", "--json"], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OMO_HOME: omo,
      OMO_RUNTIME: "node",
      OMO_DEVICE_SERVICE_STATE_DIR: owner.stateDir,
      OMO_SERVICE_API_URL: api,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/absent.sock`,
      DO_NOT_TRACK: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited])
  expect(stderr).toBe("")
  return { code, answer: JSON.parse(stdout), targets: commandTargets(owner.state.bindings) }
}

useRemoteCliCleanup()
describe.skipIf(process.platform !== "linux")("cold remote open launchers", () => {
  let root: string
  let npm: string
  let binary: string
  beforeAll(async () => {
    // Bun collects skipped suites too, but does not run their cleanup hooks.
    root = mkdtempSync(join(tmpdir(), "remote-open-"))
    npm = join(root, "node_modules/omo-ai")
    binary = join(root, "omo")
    stage(npm)
    cpSync(join(native, "bin"), join(npm, "bin"), { recursive: true })
    const payload = join(root, "omo-runtime")
    stage(payload)
    const manifest = await buildRuntimeManifest(payload, { omoAiVersion: "0.0.0-test", enginePin: "fixture" })
    writeFileSync(join(payload, "runtime-manifest.json"), runtimeManifestFileContent(manifest, `linux-${process.arch}`))
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        "--compile",
        `--asset=${payload}`,
        join(native, "compile-entry.ts"),
        "--outfile",
        binary,
      ],
      { stdout: "ignore", stderr: "pipe" },
    )
    const [stderr, code] = await Promise.all([build.stderr.text(), build.exited])
    if (code !== 0) throw new Error(`compiled launcher build failed: ${stderr}`)
  }, 300_000)
  afterAll(() => removeTree(root))

  for (const kind of ["npm", "standalone"]) {
    describe(kind, () => {
      const launcher = () => (kind === "npm" ? ["node", join(npm, "bin/omo.js")] : [binary])
      test.each([
        ["nonexistent-device-check-only", "not_found"],
        [OFFLINE_PEER, "device_offline"],
      ])("#given a cold launcher #when opening %s #then it refuses with %s and sends nothing", async (target, code) => {
        expect(await open(launcher(), target)).toMatchObject({
          code: 1,
          answer: { kind: "error", code, message: expect.stringContaining(target), next_action: expect.any(String) },
          targets: [],
        })
      })
      test("#given an online device #when opening it #then one command opens the requested session", async () => {
        const result = await open(launcher(), PEER)
        expect(result).toMatchObject({ code: 0, answer: { thread: `${PEER}/${NEW_KEY}` } })
        expect(result.targets).toEqual([expect.stringMatching(/^dev-peer-1\/endpoint\//)])
      })
    })
  }

  test.each(["export const REFUSAL_TEXTS = {}", "throw new Error('private launcher path')"])(
    "#given a broken runtime (%s) #when opening a peer #then no path leaks and nothing is sent",
    async (source) => {
      const broken = privateDir()
      cpSync(npm, broken, { recursive: true })
      writeFileSync(join(broken, sidecar), source)
      expect(await open(["node", join(broken, "bin/omo.js")], PEER)).toEqual({
        code: 1,
        answer: {
          kind: "error",
          code: "internal_error",
          message: "The thread client of this omo installation could not be loaded.",
          next_action: "Reinstall omo, then call it again.",
        },
        targets: [],
      })
    },
  )
})
