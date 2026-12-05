import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { findings, asRecord } from "./remote-import-guard.fixture"

describe("remote import guard G1 matcher", () => {
  const root = mkdtempSync(join(tmpdir(), "remote-import-guard-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const dsc = "packages/device-service-core"
  const senpi = "packages/omo-senpi"
  write(`${dsc}/package.json`, '{"name":"@oh-my-opencode/device-service-core","exports":{".":"./src/index.ts"}}')
  write(`${dsc}/src/index.ts`, 'export { connectDeviceService } from "./device-service.ts"\n')
  write(
    `${dsc}/src/device-service.ts`,
    'import { connectLocalApi } from "./local-api/client.ts"\nexport const connectDeviceService = () => connectLocalApi()\n',
  )
  write(`${dsc}/src/local-api/client.ts`, "export const connectLocalApi = () => 1\n")
  write(`${senpi}/package.json`, '{"name":"@oh-my-opencode/omo-senpi","imports":{"#dsc-runtime":"./src/runtime.ts"}}')
  write(`${senpi}/vendor/bunshin-ts-relay/index.js`, "export function createRelayTransport() {}\n")
  write(`${senpi}/src/runtime.ts`, 'export { connectDeviceService } from "@oh-my-opencode/device-service-core"\n')
  write(`${senpi}/src/alias-user.ts`, 'import { connectDeviceService } from "#dsc-runtime"\nconnectDeviceService()\n')
  write(
    `${senpi}/src/lazy-user.ts`,
    'const m = await import("@oh-my-opencode/device-service-core")\nm.connectDeviceService()\n',
  )
  write(
    `${senpi}/src/require-user.cjs`,
    'const { connectDeviceService } = require("@oh-my-opencode/device-service-core")\n',
  )
  write(
    `${senpi}/src/type-user.ts`,
    'import type { connectDeviceService } from "@oh-my-opencode/device-service-core"\nimport { type connectDeviceService as c } from "../../device-service-core/src/index.ts"\n',
  )
  write(
    `${senpi}/src/deep-l0.ts`,
    'import type { connectLocalApi } from "../../device-service-core/src/local-api/client.ts"\n',
  )
  write(`${senpi}/src/own-transport.ts`, "export function createRelayTransport() {}\n")
  write(
    `${senpi}/src/delivery.ts`,
    'import { createRelayTransport } from "./own-transport.ts"\ncreateRelayTransport()\n',
  )
  write(`${senpi}/src/machine.ts`, 'import { createRelayTransport } from "../vendor/bunshin-ts-relay/index.js"\n')
  write(
    `${senpi}/src/components/remote/client.ts`,
    'import { connectDeviceService } from "@oh-my-opencode/device-service-core"\nimport { createRelayTransport } from "../../../vendor/bunshin-ts-relay/index.js"\n',
  )
  write(
    `${senpi}/src/user.test.ts`,
    'import { connectLocalApi } from "../../device-service-core/src/local-api/client.ts"\n',
  )
  write(`${senpi}/src/dynamic.ts`, "export const load = (name: string) => import(name)\n")
  write(`${senpi}/src/components/remote/index.ts`, 'export { createRemoteClient } from "./client.ts"\n')
  write(`${senpi}/src/components/remote/sessions.ts`, "export const sessions = 1\n")
  write(`${senpi}/src/components/remote/port/device-service.ts`, "export const port = 1\n")
  write(`${senpi}/src/components/thread/tool-entry.ts`, 'import { createRemoteClient } from "../remote/index.ts"\n')
  write(`${senpi}/src/components/remote/lazy.ts`, 'export { createLazyRemoteSurface } from "./port/lazy-remote.ts"\n')
  write(`${senpi}/src/components/remote/port/lazy-remote.ts`, "export const createLazyRemoteSurface = 1\n")
  write(`${senpi}/src/components/thread/tool-lazy.ts`, 'import { createLazyRemoteSurface } from "../remote/lazy.ts"\n')
  write(
    `${senpi}/src/components/thread/tool-lazy-inner.ts`,
    'import { createLazyRemoteSurface } from "../remote/port/lazy-remote.ts"\n',
  )
  write(`${senpi}/src/components/thread/tool-member.ts`, 'import { sessions } from "../remote/sessions.ts"\n')
  write(`${senpi}/src/components/thread/tool-port.ts`, 'import type { port } from "../remote/port/device-service.ts"\n')
  write(
    `${senpi}/src/components/thread/tool-l1.ts`,
    'import type { DeviceService } from "@oh-my-opencode/device-service-core"\n',
  )
  write(`${senpi}/src/components/thread/tool.test.ts`, 'import { sessions } from "../remote/sessions.ts"\n')
  write(
    "packages/omo-native/remote-verb.ts",
    'import { sessions } from "../omo-senpi/src/components/remote/sessions.ts"\n',
  )
  write("packages/omo-native/other.ts", 'import { sessions } from "../omo-senpi/src/components/remote/sessions.ts"\n')
  // The SDK's declaration surface may name the module's types directly, type-only; any value, or another layer, is a reach.
  write(
    "packages/omo-native/remote-sdk-api.ts",
    'import type { sessions } from "../omo-senpi/src/components/remote/sessions.ts"\nimport type { DeviceService } from "@oh-my-opencode/device-service-core"\n',
  )
  write(
    "packages/omo-native/remote-sdk.ts",
    'import { sessions } from "../omo-senpi/src/components/remote/sessions.ts"\n',
  )
  write(
    `${senpi}/src/components/remote/tui/command.ts`,
    'import { sessions } from "../sessions.ts"\nimport { run } from "./run.ts"\n',
  )
  write(
    `${senpi}/src/components/remote/tui/run.ts`,
    'import type { DeviceService } from "@oh-my-opencode/device-service-core"\nexport const run = 1\n',
  )
  write(`${senpi}/src/components/remote/tui/entry.ts`, 'import { createRemoteClient } from "../index.ts"\n')
  execFileSync("git", ["init", "-q"], { cwd: root })
  execFileSync("git", ["add", "packages"], { cwd: root })
  const fixture = findings(root)

  test("#given each import shape #then S1 matches the vendored client even through a type-only import", () => {
    expect(asRecord(fixture.s1)).toEqual({
      [`${senpi}/src/deep-l0.ts`]: ["packages/device-service-core/src/local-api/"],
      [`${senpi}/src/machine.ts`]: ["packages/omo-senpi/vendor/bunshin-ts-relay/"],
    })
  })

  test("#given each import shape #then S2 matches value uses by source and exempts types, tests and L2", () => {
    expect(asRecord(fixture.s2)).toEqual({
      [`${senpi}/src/alias-user.ts`]: ["connectDeviceService"],
      [`${senpi}/src/lazy-user.ts`]: ["connectDeviceService"],
      [`${senpi}/src/machine.ts`]: ["createRelayTransport"],
      [`${senpi}/src/require-user.cjs`]: ["connectDeviceService"],
      [`${senpi}/src/runtime.ts`]: ["connectDeviceService"],
    })
    expect(Object.fromEntries(fixture.nonLiteralImports)).toEqual({
      [`${senpi}/src/dynamic.ts`]: 1,
    })
  })

  test("#given each import shape #then S3 holds surfaces to the module's three entries (index.ts, lazy.ts, admin.ts), type-only included, tests and non-surfaces exempt", () => {
    // tool-entry (index.ts) and tool-lazy (lazy.ts) pass; tool-lazy-inner reaches the same surface past its entry.
    expect(asRecord(fixture.s3)).toEqual({
      [`${senpi}/src/components/thread/tool-l1.ts`]: ["packages/device-service-core/src/"],
      [`${senpi}/src/components/thread/tool-lazy-inner.ts`]: ["packages/omo-senpi/src/components/remote/"],
      [`${senpi}/src/components/thread/tool-member.ts`]: ["packages/omo-senpi/src/components/remote/"],
      [`${senpi}/src/components/thread/tool-port.ts`]: ["packages/omo-senpi/src/components/remote/"],
      "packages/omo-native/remote-verb.ts": ["packages/omo-senpi/src/components/remote/"],
      "packages/omo-native/remote-sdk-api.ts": ["packages/device-service-core/src/"],
      "packages/omo-native/remote-sdk.ts": ["packages/omo-senpi/src/components/remote/"],
      [`${senpi}/src/components/remote/tui/command.ts`]: ["packages/omo-senpi/src/components/remote/"],
      [`${senpi}/src/components/remote/tui/run.ts`]: ["packages/device-service-core/src/"],
    })
  })
})
