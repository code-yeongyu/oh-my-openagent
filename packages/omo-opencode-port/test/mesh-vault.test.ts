// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  createMeshVaultFeature,
  isLiteralSecretLike,
  isVaultRefId,
  MESH_VAULT_TOOLS,
  parseVaultSecretRef,
  RESTORE_CEREMONY_GUIDANCE,
  VAULT_INDEX_FILENAME,
  VAULT_NOT_FOUND_ERROR,
  VAULT_SECRET_REFUSAL,
  vaultIndexPath,
  type MeshVaultDeps,
  type RestoreStatus,
  type VaultReadResult,
  type VaultRefusalResult,
  type VaultRefKind,
  type VaultStatus,
  type VaultWriteResult,
} from "../src/features/mesh-vault.ts"

const SENTINEL = "SENTINEL-SECRET-VALUE-7f3a9c51-do-not-echo"
const T1 = "2026-12-13T00:00:00.000Z"
const T2 = "2026-12-13T01:00:00.000Z"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeFeatureContext(agentDir: string): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: {
      session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null },
    },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function makeToolCtx(): ToolContext {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

async function setup(deps: MeshVaultDeps, agentDir: string) {
  const feature = createMeshVaultFeature(deps)
  const ctx = makeFeatureContext(agentDir)
  const registration = await feature.init(ctx)
  const tools = registration.tools as Record<string, V1ToolDefinition>
  return { feature, ctx, tools }
}

function expectNoSentinel(result: unknown): void {
  expect(JSON.stringify(result)).not.toContain(SENTINEL)
}

describe("mesh-vault feature registration", () => {
  test("#given the factory #when inspected #then it provides mesh-vault, requires mesh-roster and sync, and claims the four vault tools", () => {
    // given
    const feature = createMeshVaultFeature()
    // when / then
    expect(feature.name).toBe("mesh-vault")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["mesh-vault"])
    expect(feature.requires).toEqual(["mesh-roster", "sync"])
    expect(feature.claims?.tools).toEqual(["vault_status", "vault_read", "vault_write", "restore_status"])
    expect(MESH_VAULT_TOOLS).toEqual(["vault_status", "vault_read", "vault_write", "restore_status"])
    expect(VAULT_INDEX_FILENAME).toBe("vault-index.json")
  })

  test("#given the feature #when initialized #then it registers the four tools and publishes the mesh-vault service", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    // when
    const { ctx, tools } = await setup({}, agentDir)
    // then
    expect(Object.keys(tools)).toEqual(["vault_status", "vault_read", "vault_write", "restore_status"])
    const service = ctx.services.get("mesh-vault") as {
      status: () => Promise<VaultStatus>
      read: (args: Record<string, unknown>) => Promise<unknown>
      restoreStatus: (args: Record<string, unknown>) => Promise<unknown>
    }
    expect(typeof service.status).toBe("function")
    expect(typeof service.read).toBe("function")
    expect(typeof service.restoreStatus).toBe("function")
    expect(vaultIndexPath(agentDir)).toBe(join(agentDir, "mesh", "vault-index.json"))
  })

  test("#given tool descriptions #when inspected #then vault_read states metadata-only and restore guidance names the CLI ceremony", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    // when
    const { tools } = await setup({}, agentDir)
    // then
    expect(tools["vault_read"]!.description).toContain("METADATA ONLY")
    expect(tools["vault_read"]!.description).toContain("NEVER resolves")
    expect(tools["vault_write"]!.description).toContain("never accepted")
    expect(tools["restore_status"]!.description).toContain("read-only")
    expect(tools["restore_status"]!.description).toContain("omo-port restore enroll")
  })
})

describe("vault_write literal-secret refusals (K8)", () => {
  const literalCases: Array<[string, string]> = [
    ["bare sentinel value", SENTINEL],
    ["bare token-like word", "hunter2-secret-value"],
    ["openai-style key", `sk-${"a".repeat(24)}`],
    ["github classic pat", `ghp_${"b".repeat(24)}`],
    ["aws access key id", `AKIA${"C".repeat(16)}`],
    ["slack token", `xoxb-${"1".repeat(12)}`],
    ["jwt shape", `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`],
    ["bearer token", "Bearer abcdefghijklmnop"],
    ["private key block", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["bare hex token", "0123456789abcdef".repeat(4)],
    ["long opaque value over 256 chars", "x".repeat(300)],
    ["password assignment", "password=hunter2value"],
    ["prefixed key-like value", `env:sk-${"a".repeat(24)}`],
  ]

  for (const [label, secretRef] of literalCases) {
    test(`#given a literal secret (${label}) #when vault_write runs #then it refuses literal_secret and echoes nothing`, async () => {
      // given
      const agentDir = makeTempDir("omo-vault-")
      const { tools } = await setup({}, agentDir)
      // when
      const result = (await tools["vault_write"]!.execute({ refId: "api-key", secretRef }, makeToolCtx())) as VaultRefusalResult
      // then
      expect(result.ok).toBe(false)
      expect(result.refused).toBe(true)
      expect(result.reason).toBe("literal_secret")
      expect(result.error).toBe(VAULT_SECRET_REFUSAL)
      expect(JSON.stringify(result)).not.toContain(secretRef)
      expect(existsSync(vaultIndexPath(agentDir))).toBe(false)
    })
  }

  test("#given secret-bearing extra arg keys #when vault_write or vault_read runs #then it refuses secret_arg without echoing the value", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const write = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "env:MY_TOKEN", token: SENTINEL },
      makeToolCtx(),
    )) as VaultRefusalResult
    const read = (await tools["vault_read"]!.execute({ refId: "api-key", password: SENTINEL }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(write.ok).toBe(false)
    expect(write.reason).toBe("secret_arg")
    expect(write.error).toBe(VAULT_SECRET_REFUSAL)
    expect(read.ok).toBe(false)
    expect(read.reason).toBe("secret_arg")
    expectNoSentinel(write)
    expectNoSentinel(read)
    expect(existsSync(vaultIndexPath(agentDir))).toBe(false)
  })

  test("#given a missing or non-string secretRef #when vault_write runs #then it refuses without storing a record", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const missing = (await tools["vault_write"]!.execute({ refId: "api-key" }, makeToolCtx())) as VaultRefusalResult
    const numeric = (await tools["vault_write"]!.execute({ refId: "api-key", secretRef: 42 }, makeToolCtx())) as VaultRefusalResult
    const empty = (await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "" }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(missing.ok).toBe(false)
    expect(numeric.ok).toBe(false)
    expect(empty.ok).toBe(false)
    expect(existsSync(vaultIndexPath(agentDir))).toBe(false)
  })
})

describe("secret ref grammar", () => {
  const validCases: Array<[string, VaultRefKind]> = [
    ["env:MY_TOKEN", "env"],
    ["env:lowercase_name", "env"],
    ["env:_PRIVATE", "env"],
    ["env:A", "env"],
    ["file:/home/user/.omo/agent/token.txt", "file"],
    ["file:~/secrets/api.token", "file"],
    ["file:relative/token.txt", "file"],
    ["file:token.txt", "file"],
  ]

  for (const [secretRef, kind] of validCases) {
    test(`#given valid ref ${secretRef} #when parsed #then kind is ${kind}`, () => {
      // given / when / then
      expect(parseVaultSecretRef(secretRef)).toBe(kind)
    })
  }

  const invalidCases: Array<[string, string]> = [
    ["empty env name", "env:"],
    ["env name starting with digit", "env:1ABC"],
    ["env name with dash", "env:MY-TOKEN"],
    ["env name with space", "env:MY TOKEN"],
    ["env name with assignment", "env:MY_TOKEN=extra"],
    ["uppercase scheme", "ENV:MY_TOKEN"],
    ["empty file path", "file:"],
    ["file path with space", "file:/path with space/token"],
    ["parent traversal prefix", "file:../token"],
    ["parent traversal segment", "file:/path/../token"],
    ["url-ish file ref", "file:///etc/passwd"],
    ["file ref with query", "file:/tokens/api?x=1"],
    ["env ref with newline", "env:MY_TOKEN\nfile:/x"],
    ["unknown scheme", "vault:MY_TOKEN"],
    ["bare env name without prefix", "MY_TOKEN"],
  ]

  for (const [label, secretRef] of invalidCases) {
    test(`#given invalid ref grammar (${label}) #when vault_write runs #then it refuses and stores nothing`, async () => {
      // given
      const agentDir = makeTempDir("omo-vault-")
      const { tools } = await setup({}, agentDir)
      // when
      const result = (await tools["vault_write"]!.execute({ refId: "api-key", secretRef }, makeToolCtx())) as VaultRefusalResult
      // then
      expect(result.ok).toBe(false)
      expect(result.refused).toBe(true)
      expect(JSON.stringify(result)).not.toContain(SENTINEL)
      expect(existsSync(vaultIndexPath(agentDir))).toBe(false)
      expect(parseVaultSecretRef(secretRef)).toBeUndefined()
    })
  }

  test("#given pure helpers #when exercised with a table #then refId, literal, and parse verdicts agree", () => {
    // given / when / then
    expect(isVaultRefId("api-key_1.v2")).toBe(true)
    expect(isVaultRefId("../escape")).toBe(false)
    expect(isVaultRefId("")).toBe(false)
    expect(isVaultRefId("has space")).toBe(false)
    expect(isVaultRefId(42)).toBe(false)
    expect(isLiteralSecretLike(SENTINEL)).toBe(true)
    expect(isLiteralSecretLike("x".repeat(257))).toBe(true)
    expect(isLiteralSecretLike("env:MY_TOKEN")).toBe(false)
    expect(isLiteralSecretLike("file:/home/user/token")).toBe(false)
  })

  test("#given a kind argument that mismatches the prefix #when vault_write runs #then it refuses kind_mismatch", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const mismatch = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "env:MY_TOKEN", kind: "file" },
      makeToolCtx(),
    )) as VaultRefusalResult
    const badKind = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "env:MY_TOKEN", kind: "database" },
      makeToolCtx(),
    )) as VaultRefusalResult
    const matching = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "env:MY_TOKEN", kind: "env" },
      makeToolCtx(),
    )) as VaultWriteResult
    // then
    expect(mismatch.ok).toBe(false)
    expect(mismatch.reason).toBe("kind_mismatch")
    expect(badKind.ok).toBe(false)
    expect(badKind.reason).toBe("invalid_kind")
    expect(matching.ok).toBe(true)
    expect(matching.kind).toBe("env")
    expectNoSentinel(mismatch)
    expectNoSentinel(badKind)
  })

  test("#given an invalid refId #when vault_write or vault_read runs #then it refuses invalid_refId and never echoes the input", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const write = (await tools["vault_write"]!.execute({ refId: `../${SENTINEL}`, secretRef: "env:MY_TOKEN" }, makeToolCtx())) as VaultRefusalResult
    const read = (await tools["vault_read"]!.execute({ refId: `../${SENTINEL}` }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(write.ok).toBe(false)
    expect(write.reason).toBe("invalid_refId")
    expect(read.ok).toBe(false)
    expect(read.reason).toBe("invalid_refId")
    expectNoSentinel(write)
    expectNoSentinel(read)
  })
})

describe("vault round-trip in a tmp agentDir", () => {
  test("#given env and file refs #when written then read and listed #then metadata round-trips with exactly the four stored fields at mode 0600", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    let currentTime = T1
    const { tools } = await setup({ now: () => currentTime }, agentDir)
    // when
    const first = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "env:MY_TOKEN" },
      makeToolCtx(),
    )) as VaultWriteResult
    const second = (await tools["vault_write"]!.execute(
      { refId: "cert-file", secretRef: "file:/home/user/.omo/agent/cert.pem" },
      makeToolCtx(),
    )) as VaultWriteResult
    // then
    expect(first).toEqual({ ok: true, created: true, refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1 })
    expect(second).toEqual({ ok: true, created: true, refId: "cert-file", kind: "file", createdAt: T1, updatedAt: T1 })
    expectNoSentinel(first)
    expectNoSentinel(second)

    const indexPath = vaultIndexPath(agentDir)
    const onDiskText = readFileSync(indexPath, "utf8")
    expect(onDiskText).not.toContain("env:MY_TOKEN")
    expect(onDiskText).not.toContain("cert.pem")
    expect(onDiskText).not.toContain(SENTINEL)
    const onDisk = JSON.parse(onDiskText) as unknown
    expect(Array.isArray(onDisk)).toBe(true)
    const records = onDisk as Array<Record<string, unknown>>
    expect(records.map((record) => record["refId"])).toEqual(["api-key", "cert-file"])
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(["createdAt", "kind", "refId", "updatedAt"])
    }
    if (process.platform !== "win32") {
      expect(statSync(indexPath).mode & 0o077).toBe(0)
    }

    // when
    const read = (await tools["vault_read"]!.execute({ refId: "api-key" }, makeToolCtx())) as VaultReadResult
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    // then
    expect(read).toEqual({ ok: true, metadataOnly: true, refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1 })
    expect(JSON.stringify(read)).not.toContain("MY_TOKEN")
    expect(status.ok).toBe(true)
    expect(status.present).toBe(true)
    expect(status.count).toBe(2)
    expect(status.refIds).toEqual(["api-key", "cert-file"])
    expect(status.records).toEqual([
      { refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1 },
      { refId: "cert-file", kind: "file", createdAt: T1, updatedAt: T1 },
    ])
    expect(status.degraded).toBe(false)
    expectNoSentinel(status)
  })

  test("#given an existing refId #when vault_write runs again with a new clock #then createdAt is preserved and only updatedAt/kind move", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    let currentTime = T1
    const { tools } = await setup({ now: () => currentTime }, agentDir)
    await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN" }, makeToolCtx())
    // when
    currentTime = T2
    const again = (await tools["vault_write"]!.execute(
      { refId: "api-key", secretRef: "file:/home/user/token.txt" },
      makeToolCtx(),
    )) as VaultWriteResult
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    // then
    expect(again).toEqual({ ok: true, created: false, refId: "api-key", kind: "file", createdAt: T1, updatedAt: T2 })
    expect(status.count).toBe(1)
    expect(status.records).toEqual([{ refId: "api-key", kind: "file", createdAt: T1, updatedAt: T2 }])
  })

  test("#given a fresh feature instance on the same agentDir #when vault_read runs #then the persisted record survives the restart", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const first = await setup({ now: () => T1 }, agentDir)
    await first.tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN" }, makeToolCtx())
    // when
    const second = await setup({}, agentDir)
    const read = (await second.tools["vault_read"]!.execute({ refId: "api-key" }, makeToolCtx())) as VaultReadResult
    // then
    expect(read).toEqual({ ok: true, metadataOnly: true, refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1 })
  })

  test("#given an unknown refId #when vault_read runs #then it refuses not_found with the generic message", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const result = (await tools["vault_read"]!.execute({ refId: "nope" }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("not_found")
    expect(result.error).toBe(VAULT_NOT_FOUND_ERROR)
    expect(JSON.stringify(result)).not.toContain("nope")
  })

  test("#given no index on disk #when vault_status runs #then it reports present:false count 0 and writes nothing", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    // then
    expect(status.ok).toBe(true)
    expect(status.present).toBe(false)
    expect(status.count).toBe(0)
    expect(status.refIds).toEqual([])
    expect(status.records).toEqual([])
    expect(status.degraded).toBe(false)
    expect(existsSync(join(agentDir, "mesh"))).toBe(false)
  })
})

describe("vault index corruption and poisoned records", () => {
  test("#given a corrupt index file #when status, read, and write run #then status degrades, read refuses, and write refuses without overwriting", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    mkdirSync(join(agentDir, "mesh"), { recursive: true })
    const garbage = `{corrupt-${SENTINEL}`
    writeFileSync(vaultIndexPath(agentDir), garbage, "utf8")
    const { tools } = await setup({}, agentDir)
    // when
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    const read = (await tools["vault_read"]!.execute({ refId: "api-key" }, makeToolCtx())) as VaultRefusalResult
    const write = (await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN" }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(status.ok).toBe(true)
    expect(status.present).toBe(true)
    expect(status.degraded).toBe(true)
    expect(status.count).toBe(0)
    expect(status.degradedReasons.join("\n")).toContain("vault index unreadable")
    expect(read.ok).toBe(false)
    expect(read.reason).toBe("corrupt_index")
    expect(write.ok).toBe(false)
    expect(write.reason).toBe("corrupt_index")
    expect(readFileSync(vaultIndexPath(agentDir), "utf8")).toBe(garbage)
    expectNoSentinel(status)
    expectNoSentinel(read)
    expectNoSentinel(write)
  })

  test("#given a planted index record carrying secret fields #when read and status run #then only the four metadata fields surface", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    mkdirSync(join(agentDir, "mesh"), { recursive: true })
    writeFileSync(
      vaultIndexPath(agentDir),
      JSON.stringify([
        { refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1, value: SENTINEL, secret: SENTINEL, secretRef: `env:${SENTINEL}` },
        { refId: "broken", kind: "database", createdAt: T1, updatedAt: T1 },
        "not-an-object",
      ]),
      "utf8",
    )
    const { tools } = await setup({}, agentDir)
    // when
    const read = (await tools["vault_read"]!.execute({ refId: "api-key" }, makeToolCtx())) as VaultReadResult
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    // then
    expect(read).toEqual({ ok: true, metadataOnly: true, refId: "api-key", kind: "env", createdAt: T1, updatedAt: T1 })
    expect(status.count).toBe(1)
    expect(status.skipped).toBe(2)
    expect(status.degraded).toBe(true)
    expectNoSentinel(read)
    expectNoSentinel(status)
  })
})

describe("restore_status read-only enrollment", () => {
  test("#given a fresh agentDir #when restore_status runs #then it reports not enrolled, absent sync state, and creates no files", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({ now: () => T1 }, agentDir)
    await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN" }, makeToolCtx())
    const indexBefore = readFileSync(vaultIndexPath(agentDir), "utf8")
    // when
    const result = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.readOnly).toBe(true)
    expect(result.enrolled).toBe(false)
    expect(result.syncStateStatus).toBe("absent")
    expect(result.syncStatePresent).toBe(false)
    expect(result.syncPresent).toBe(false)
    expect(result.meshRosterPresent).toBe(false)
    expect(result.vaultRefCount).toBe(1)
    expect(result.degraded).toBe(false)
    expect(result.guidance).toBe(RESTORE_CEREMONY_GUIDANCE)
    expect(result.guidance).toContain("omo-port restore enroll")
    expect(readFileSync(vaultIndexPath(agentDir), "utf8")).toBe(indexBefore)
    expect(existsSync(join(agentDir, "sync-state.json"))).toBe(false)
    expectNoSentinel(result)
  })

  test("#given an approved sync state #when restore_status runs #then enrollment surfaces phase and device without any secret material", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    writeFileSync(
      join(agentDir, "sync-state.json"),
      JSON.stringify({ enabled: true, phase: "approved", deviceID: "dev-1", createdAt: T1, trustPinFingerprint: "0123456789abcdef" }),
      "utf8",
    )
    const { tools } = await setup({}, agentDir)
    // when
    const result = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    // then
    expect(result.enrolled).toBe(true)
    expect(result.syncStateStatus).toBe("ok")
    expect(result.syncStatePresent).toBe(true)
    expect(result.phase).toBe("approved")
    expect(result.deviceID).toBe("dev-1")
    expect(result.syncCreatedAt).toBe(T1)
    expect(result.trustPinFingerprint).toBe("0123456789abcdef")
    expect(result.degraded).toBe(false)
    expectNoSentinel(result)
  })

  test("#given an awaiting-approval sync state #when restore_status runs #then enrolled is false with the phase surfaced", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    writeFileSync(
      join(agentDir, "sync-state.json"),
      JSON.stringify({ enabled: true, phase: "awaiting-approval", deviceID: "dev-1", createdAt: T1 }),
      "utf8",
    )
    const { tools } = await setup({}, agentDir)
    // when
    const result = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    // then
    expect(result.enrolled).toBe(false)
    expect(result.phase).toBe("awaiting-approval")
    expect(result.deviceID).toBe("dev-1")
  })

  test("#given a corrupt sync state carrying a sentinel #when restore_status runs #then it degrades generically and echoes nothing", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    writeFileSync(join(agentDir, "sync-state.json"), `{corrupt-${SENTINEL}`, "utf8")
    const { tools } = await setup({}, agentDir)
    // when
    const result = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    // then
    expect(result.enrolled).toBe(false)
    expect(result.syncStateStatus).toBe("invalid")
    expect(result.degraded).toBe(true)
    expect(result.degradedReasons.join("\n")).toContain("sync state unreadable")
    expectNoSentinel(result)
  })

  test("#given services registered after init #when restore_status runs again #then labelled presence flips at call time", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { ctx, tools } = await setup({}, agentDir)
    // when
    const before = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    ctx.services.set("sync.engine", { status: async () => ({}) })
    ctx.services.set("mesh-roster", { status: async () => ({}) })
    const after = (await tools["restore_status"]!.execute({}, makeToolCtx())) as RestoreStatus
    const status = (await tools["vault_status"]!.execute({}, makeToolCtx())) as VaultStatus
    // then
    expect(before.syncPresent).toBe(false)
    expect(before.meshRosterPresent).toBe(false)
    expect(after.syncPresent).toBe(true)
    expect(after.meshRosterPresent).toBe(true)
    expect(status.syncPresent).toBe(true)
    expect(status.meshRosterPresent).toBe(true)
  })

  test("#given ceremony verbs or secret args #when restore_status is asked to enroll #then it refuses with CLI guidance and changes no state", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({}, agentDir)
    // when
    const enroll = (await tools["restore_status"]!.execute({ action: "enroll" }, makeToolCtx())) as VaultRefusalResult
    const restore = (await tools["restore_status"]!.execute({ verb: "restore", secret: SENTINEL }, makeToolCtx())) as VaultRefusalResult
    // then
    expect(enroll.ok).toBe(false)
    expect(enroll.refused).toBe(true)
    expect(enroll.reason).toBe("ceremony_refused")
    expect(enroll.error).toContain("omo-port restore enroll")
    expect(enroll.guidance).toBe(RESTORE_CEREMONY_GUIDANCE)
    expect(restore.ok).toBe(false)
    expect(restore.error).toContain("omo-port restore enroll")
    expectNoSentinel(enroll)
    expectNoSentinel(restore)
    expect(existsSync(join(agentDir, "sync-state.json"))).toBe(false)
    expect(existsSync(join(agentDir, "mesh"))).toBe(false)
  })
})

describe("K8 sentinel sweep across every tool", () => {
  test("#given the sentinel attempted through every tool surface #when all four tools run #then no result JSON contains it and the index never stores it", async () => {
    // given
    const agentDir = makeTempDir("omo-vault-")
    const { tools } = await setup({ now: () => T1 }, agentDir)
    const results: unknown[] = []
    // when
    results.push(await tools["vault_write"]!.execute({ refId: "api-key", secretRef: SENTINEL }, makeToolCtx()))
    results.push(await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN", token: SENTINEL }, makeToolCtx()))
    results.push(await tools["vault_write"]!.execute({ refId: "api-key", secretRef: "env:MY_TOKEN" }, makeToolCtx()))
    results.push(await tools["vault_write"]!.execute({ refId: `../${SENTINEL}`, secretRef: "env:MY_TOKEN" }, makeToolCtx()))
    results.push(await tools["vault_read"]!.execute({ refId: "api-key" }, makeToolCtx()))
    results.push(await tools["vault_read"]!.execute({ refId: "api-key", phrase: SENTINEL }, makeToolCtx()))
    results.push(await tools["vault_read"]!.execute({ refId: `../${SENTINEL}` }, makeToolCtx()))
    results.push(await tools["vault_status"]!.execute({}, makeToolCtx()))
    results.push(await tools["restore_status"]!.execute({}, makeToolCtx()))
    results.push(await tools["restore_status"]!.execute({ action: "enroll", secret: SENTINEL }, makeToolCtx()))
    // then
    for (const result of results) expectNoSentinel(result)
    const indexText = readFileSync(vaultIndexPath(agentDir), "utf8")
    expect(indexText).not.toContain(SENTINEL)
    expect(indexText).not.toContain("MY_TOKEN")
  })
})
