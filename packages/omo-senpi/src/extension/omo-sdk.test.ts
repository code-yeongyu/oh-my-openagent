import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rootPrincipalKind, smuggledOptions } from "../components/omo-sdk/smuggled-options.test-support"
import { createOmoSdk, SDK_VERSION } from "./omo-sdk"

// The source entry the runtime bundle is built from: its exported names are the eval cells' API.
// Security contract (design 3, 4.2): a cell builds its root here, so the entry takes no ports and no principal from it.
test("#given the source entry #when a caller passes ports or a principal #then it refuses them, and the version is dev", () => {
  const credentialStore = { read: async () => null }
  expect(() => createOmoSdk({ ports: { credentialStore } } as never)).toThrow(
    new TypeError("createOmoSdk: ports are this package's own, not a caller's"),
  )
  expect(() => createOmoSdk({ principal: { kind: "person", uid: 0 } } as never)).toThrow(
    new TypeError("createOmoSdk: the principal is the root's default, not a caller's"),
  )
  expect(SDK_VERSION).toBe("dev")
})

// A session reaches this entry by importing it in an eval cell and calling createOmoSdk() with no principal: the root
// is the OS user's script principal (design lane, default-deny ruling), so a session's cell keeps every call it had.
// config.status is the row that tells the two apart: the script is admitted, a session principal is refused.
test("#given the entry as a session's eval cell builds it #when it reads the configuration and the device service and warms the daemon #then each answers as before default deny, none is refused", async () => {
  const home = mkdtempSync(join(tmpdir(), "omo-sdk-session-cell-"))
  const sdk = createOmoSdk({
    env: {
      HOME: home,
      OMO_CODING_AGENT_DIR: home,
      OMO_SESSION_ID: "s-1",
      OMO_SERVICE_API_URL: "https://accounts.invalid",
    },
    cwd: home,
    home,
    agentDir: home,
  })
  const codeOf = (answer: { readonly kind: string; readonly error?: { readonly code: string } }) =>
    answer.kind === "error" ? answer.error?.code : answer.kind
  expect(codeOf(await sdk.config.status())).toBe("ok")
  expect(codeOf(await sdk.deviceService.status())).toBe("ok")
  expect(codeOf(await sdk.daemon.warm({}, { deadline_ms: 50 }))).not.toBe("sender_not_allowed")
  await sdk.dispose()
  rmSync(home, { recursive: true, force: true })
})
test.each(smuggledOptions({ env: { OMO_SERVICE_API_URL: "https://accounts.invalid" }, cwd: tmpdir() }))(
  "#given options whose ports and principal are %s #when the entry builds a root #then neither reaches it and the root acts as the script",
  async (_shape, options) => {
    expect(await rootPrincipalKind(createOmoSdk(options as never))).toBe("script")
  },
)
