import "./remote-import-address.test-cases"
import "./remote-import-stale-route.test-cases"
import "./remote-import-adapter.test-cases"
import "./remote-import-matcher.test-cases"

import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { checkImports } from "./remote-import-guard-check"
import { createResolver } from "./remote-import-guard-resolve"
import { scanRepository } from "./remote-import-guard-scan"
import {
  NON_LITERAL_IMPORT_OFFENDERS,
  REMOTE_IMPORT_RULES,
  S1_OFFENDERS,
  S2_OFFENDERS,
  S3_OFFENDERS,
} from "./remote-import-guard-rules"
import { asRecord, usesOf, repoFacts, REPO_ROOT } from "./remote-import-guard.fixture"

describe("remote import guard G1 over packages/**", () => {
  const repo = checkImports(repoFacts, createResolver(REPO_ROOT), REMOTE_IMPORT_RULES)

  test("#given S1 #then the vendored local-API client and bunshin relay transport are imported only where allowed", () => {
    // A new importer fails here; a removed one must leave S1_OFFENDERS in the same PR (the list only shrinks).
    expect(asRecord(repo.s1)).toEqual(usesOf(S1_OFFENDERS))
  })

  test("#given S2 #then connection and transport factories are used as values only where allowed", () => {
    // Matched by where the value comes from, so thread delivery's own createRelayTransport is not a hit.
    expect(asRecord(repo.s2)).toEqual(usesOf(S2_OFFENDERS))
  })

  test("#given S3 #then a remote surface reaches the remote layer only through components/remote/index.ts", () => {
    // The import boundary of #13414: thread tools, the omo remote CLI and the TUI are thin callers of the one module.
    expect(asRecord(repo.s3)).toEqual(usesOf(S3_OFFENDERS))
  })

  test("#given non-literal import() outside tests #then no file gains one", () => {
    const outsideTests = [...repo.nonLiteralImports].filter(([file]) => !REMOTE_IMPORT_RULES.testFile(file))
    expect(Object.fromEntries(outsideTests)).toEqual(NON_LITERAL_IMPORT_OFFENDERS)
  })
})

// omo#13413: the omo SDK's devices.list is the remote module's devices.list, so a script has one device-service listing.
// The account service's own listing is the SDK's account view (account.devices, the fields only the account holds) and
// nothing else: devices.list reaching it, or a remote client built past the barrel, fails here.
const sdkFactsOf = (facts: ReturnType<typeof scanRepository>) =>
  facts.filter(
    (fact) =>
      (fact.file.startsWith("packages/omo-senpi/src/components/omo-sdk/") ||
        fact.file === "packages/omo-senpi/src/extension/omo-sdk.ts") &&
      !REMOTE_IMPORT_RULES.testFile(fact.file),
  )

// Value reaches only: a type-only import of the remote module is erased at build (no runtime path; the fused bundle
// carries no remote/types.ts module), so only values count. Every value reach is pinned by exact file and target.
const sdkRemoteValueReaches = (facts: ReturnType<typeof scanRepository>, resolve: ReturnType<typeof createResolver>) =>
  sdkFactsOf(facts).flatMap((fact) =>
    fact.edges
      .filter((edge) => resolve(fact.file, edge.specifier)?.startsWith("packages/omo-senpi/src/components/remote/"))
      // A type-only edge is erased. An edge with no names is a runtime path: `export * from` or a namespace import
      // ("*"), or a bare side-effect import.
      .filter((edge) => !edge.typeOnly && (edge.names.length === 0 || edge.names.some((named) => !named.typeOnly)))
      .map((edge) => ({
        file: fact.file,
        target: resolve(fact.file, edge.specifier),
        values:
          edge.names.length === 0
            ? [edge.whole ? "*" : "(side-effect)"]
            : edge.names.filter((named) => !named.typeOnly).map((named) => named.name),
      })),
  )

const SDK_REMOTE_VALUE_REACHES = [
  // The contract's code table, data only: no device or session client.
  {
    file: "packages/omo-senpi/src/components/omo-sdk/contract/code-sources.ts",
    target: "packages/omo-senpi/src/components/remote/codes.ts",
    values: ["REMOTE_CODES"],
  },
  // The listing opens the device connection alone (#15576): never the barrel's session client, whose members carry the
  // cross-device send path that only threads.js needs.
  {
    file: "packages/omo-senpi/src/components/omo-sdk/device-service/endpoints.ts",
    target: "packages/omo-senpi/src/components/remote/device-connection.ts",
    values: ["createDeviceConnection"],
  },
  {
    file: "packages/omo-senpi/src/components/omo-sdk/devices/index.ts",
    target: "packages/omo-senpi/src/components/remote/device-connection.ts",
    values: ["createDeviceConnection"],
  },
  {
    file: "packages/omo-senpi/src/components/omo-sdk/topics/index.ts",
    target: "packages/omo-senpi/src/components/remote/device-connection.ts",
    values: ["createDeviceConnection"],
  },
]

describe("the omo SDK's one device listing", () => {
  // One scan of the repository serves every case here (repoFacts, above), so no case re-scans the tree.
  const repoResolve = createResolver(REPO_ROOT)
  const sdkFiles = sdkFactsOf(repoFacts)

  test("#given the omo SDK's sources #then only the account view imports the account service's device listing", () => {
    const listings = sdkFiles.flatMap((fact) =>
      fact.edges
        .filter(
          (edge) =>
            edge.names.some((named) => named.name === "listLiveDevices") ||
            (edge.whole && edge.specifier.includes("service-auth")),
        )
        .map((edge) => `${fact.file} <- ${edge.specifier}`),
    )
    expect(listings).toEqual([
      "packages/omo-senpi/src/components/omo-sdk/account/index.ts <- @oh-my-opencode/account-core",
    ])
  })

  test("#given the omo SDK's sources #then devices.list reaches the remote module only through its device connection", () => {
    expect(sdkRemoteValueReaches(repoFacts, repoResolve)).toEqual(SDK_REMOTE_VALUE_REACHES)
  })

  test("#given a value import past the barrel, or the code table from a second file #then each is a reach the pinned list refuses; a type-only import is not one", () => {
    const root = mkdtempSync(join(tmpdir(), "sdk-remote-reach-"))
    try {
      const sdk = "packages/omo-senpi/src/components/omo-sdk"
      const remote = "packages/omo-senpi/src/components/remote"
      const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      put("packages/omo-senpi/package.json", '{"name":"@oh-my-opencode/omo-senpi"}')
      put(`${remote}/index.ts`, "export const remoteClientForSession = () => 1\n")
      put(`${remote}/device-connection.ts`, "export const createDeviceConnection = () => 1\n")
      put(`${remote}/codes.ts`, "export const REMOTE_CODES = []\n")
      put(`${remote}/types.ts`, "export type RemoteRow = { id: string }\n")
      put(`${remote}/sessions.ts`, "export const openSessions = () => 1\n")
      put(`${sdk}/devices/index.ts`, 'import { createDeviceConnection } from "../../remote/device-connection.ts"\n')
      put(
        `${sdk}/device-service/endpoints.ts`,
        'import { createDeviceConnection } from "../../remote/device-connection.ts"\n',
      )
      put(`${sdk}/topics/index.ts`, 'import { createDeviceConnection } from "../../remote/device-connection.ts"\n')
      put(`${sdk}/contract/code-sources.ts`, 'import { REMOTE_CODES } from "../../remote/codes.ts"\n')
      put(`${sdk}/contract/results/rows.ts`, 'import type { RemoteRow } from "../../../remote/types.ts"\n')
      const scan = (): ReturnType<typeof sdkRemoteValueReaches> => {
        execFileSync("git", ["add", "packages"], { cwd: root })
        return sdkRemoteValueReaches(scanRepository(root), createResolver(root))
      }
      execFileSync("git", ["init", "-q"], { cwd: root })
      // The allowed shape, type-only reach included, is exactly the pinned list.
      expect(scan()).toEqual(SDK_REMOTE_VALUE_REACHES)

      put(
        `${sdk}/devices/index.ts`,
        'import { createDeviceConnection } from "../../remote/device-connection.ts"\nimport { remoteClientForSession } from "../../remote/index.ts"\nimport { openSessions } from "../../remote/sessions.ts"\n',
      )
      put(`${sdk}/contract/other-codes.ts`, 'import { REMOTE_CODES } from "../../remote/codes.ts"\n')
      put(`${sdk}/contract/everything.ts`, 'export * from "../../remote/sessions.ts"\n')
      put(`${sdk}/contract/warm.ts`, 'import "../../remote/sessions.ts"\n')
      put(`${sdk}/contract/later.ts`, 'export const later = () => import("../../remote/sessions.ts")\n')
      put(`${sdk}/contract/required.ts`, 'export const required = require("../../remote/sessions.ts")\n')
      put(`${sdk}/contract/whole.ts`, 'import * as remote from "../../remote/sessions.ts"\nexport const all = remote\n')
      const grown = scan()
      for (const file of ["later", "required", "whole"])
        expect(grown).toContainEqual({
          file: `${sdk}/contract/${file}.ts`,
          target: `${remote}/sessions.ts`,
          values: ["*"],
        })
      expect(grown).toContainEqual({
        file: `${sdk}/contract/everything.ts`,
        target: `${remote}/sessions.ts`,
        values: ["*"],
      })
      expect(grown).toContainEqual({
        file: `${sdk}/contract/warm.ts`,
        target: `${remote}/sessions.ts`,
        values: ["(side-effect)"],
      })
      expect(grown).not.toEqual(SDK_REMOTE_VALUE_REACHES)
      expect(grown).toContainEqual({
        file: `${sdk}/devices/index.ts`,
        target: `${remote}/sessions.ts`,
        values: ["openSessions"],
      })
      // Going back to the barrel's session client is a reach again: it carries the send path #15576 cut.
      expect(grown).toContainEqual({
        file: `${sdk}/devices/index.ts`,
        target: `${remote}/index.ts`,
        values: ["remoteClientForSession"],
      })
      expect(grown).toContainEqual({
        file: `${sdk}/contract/other-codes.ts`,
        target: `${remote}/codes.ts`,
        values: ["REMOTE_CODES"],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
