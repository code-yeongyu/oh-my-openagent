import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

import { THREAD_ERROR_CODES } from "../../thread/errors"
import { REMOTE_CODES } from "../../remote/codes"
import { BOUNDARY_CODES } from "./code-boundary"
import { CODE_NAMESPACES } from "./code-namespaces"
import { SOURCE_CODES } from "./code-sources"
import { HELD_CODES, OMO_CODE_REGISTRY } from "./codes"

// #16509: a device that cannot serve a call answers FAP's `device_unavailable`. The retired name is built here so this
// file does not match its own scan. senpi-task's task start-failure kind of the same spelling is a different value (the
// local task host, persisted in task records) and lives outside every directory scanned below.
const RETIRED = ["host", "unavailable"].join("_")
const COMPONENTS = join(import.meta.dir, "..", "..")
const REPO = join(COMPONENTS, "..", "..", "..", "..")
const EMITTER_ROOTS = [
  join(COMPONENTS, "thread"),
  join(COMPONENTS, "remote"),
  join(COMPONENTS, "omo-sdk"),
  join(REPO, "packages", "thread-address-core", "src"),
  join(REPO, "packages", "omo-native", "bin", "lib", "thread.js"),
  join(REPO, "packages", "omo-native", "bin", "lib", "daemon-adopt.js"),
]
// A frozen build of an earlier gateway store, kept byte-for-byte for the cross-version tests.
const FROZEN = join(COMPONENTS, "thread", "gateway", "testing", "v14")

function sourceFiles(path: string): string[] {
  if (/\.(ts|js|mjs)$/.test(path)) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name)
    if (child === FROZEN) return []
    if (entry.isDirectory()) return sourceFiles(child)
    return /\.(ts|js|mjs)$/.test(entry.name) ? [child] : []
  })
}

describe("the device-facing unavailable code", () => {
  test("#given every public code table #then it names device_unavailable and never the retired host code", () => {
    const tables: Record<string, readonly string[]> = {
      THREAD_ERROR_CODES,
      REMOTE_CODES,
      OMO_CODE_REGISTRY: Object.keys(OMO_CODE_REGISTRY),
      BOUNDARY_CODES: Object.keys(BOUNDARY_CODES),
      CODE_NAMESPACES: Object.keys(CODE_NAMESPACES),
      HELD_CODES: Object.keys(HELD_CODES),
      SOURCE_CODES,
    }
    expect(
      Object.entries(tables)
        .filter(([, codes]) => codes.includes(RETIRED))
        .map(([name]) => name),
    ).toEqual([])
    expect(THREAD_ERROR_CODES).toContain("device_unavailable")
    expect(REMOTE_CODES).toContain("device_unavailable")
    expect(Object.keys(OMO_CODE_REGISTRY)).toContain("device_unavailable")
  })

  test("#given the thread, remote and SDK emitters #then none of them emits the retired host code", () => {
    const offenders = EMITTER_ROOTS.flatMap(sourceFiles)
      .filter((file) => readFileSync(file, "utf8").includes(RETIRED))
      .map((file) => relative(REPO, file))
    expect(offenders).toEqual([])
  })
})
