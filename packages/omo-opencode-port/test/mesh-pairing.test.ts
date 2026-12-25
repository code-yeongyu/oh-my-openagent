// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { saveRegistry } from "../src/daemon/registry.ts"
import {
  createMeshPairingFeature,
  formatFingerprint,
  MESH_HOST_BINARY,
  MESH_HOST_VERSION_ARGS,
  MESH_PAIR_GUIDANCE,
  MESH_PAIR_REFUSAL,
  MESH_PAIRING_TOOLS,
  MESH_REVOKE_GUIDANCE,
  MESH_REVOKE_REFUSAL,
  meshRosterPath,
  parseRosterJsonl,
  type MeshHostProbe,
  type MeshPairingDeps,
  type MeshRefusalResult,
  type MeshStatus,
} from "../src/features/mesh-pairing.ts"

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

const absentHost: MeshHostProbe = () => ({ present: false })
const presentHost: MeshHostProbe = () => ({ present: true, path: "/fake/bin/doriface-host", version: "doriface-host 9.9.9" })

async function setup(deps: MeshPairingDeps, agentDir: string) {
  const feature = createMeshPairingFeature(deps)
  const ctx = makeFeatureContext(agentDir)
  const registration = await feature.init(ctx)
  const tools = registration.tools as Record<string, V1ToolDefinition>
  return { feature, ctx, tools }
}

function writeRoster(agentDir: string, text: string): string {
  const path = meshRosterPath(agentDir)
  mkdirSync(join(agentDir, "mesh"), { recursive: true })
  writeFileSync(path, text, "utf8")
  return path
}

describe("mesh-pairing feature registration", () => {
  test("#given the factory #when inspected #then it provides mesh-roster, requires sync and device-bootstrap, and claims the three mesh tools", () => {
    // given
    const feature = createMeshPairingFeature()
    // when / then
    expect(feature.name).toBe("mesh-pairing")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["mesh-roster"])
    expect(feature.requires).toEqual(["sync", "device-bootstrap"])
    expect(feature.claims?.tools).toEqual(["mesh_status", "mesh_pair", "mesh_revoke"])
    expect(MESH_PAIRING_TOOLS).toEqual(["mesh_status", "mesh_pair", "mesh_revoke"])
    expect(MESH_HOST_BINARY).toBe("doriface-host")
  })

  test("#given the feature #when initialized #then it registers the three tools and publishes the roster service", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    // when
    const { ctx, tools } = await setup({ hostProbe: absentHost }, agentDir)
    // then
    expect(Object.keys(tools)).toEqual(["mesh_status", "mesh_pair", "mesh_revoke"])
    const service = ctx.services.get("mesh-roster") as { status: () => Promise<MeshStatus> }
    expect(typeof service.status).toBe("function")
  })
})

describe("mesh pair and revoke refusals", () => {
  test("#given mesh_pair with secret-looking args #when the tool runs #then it refuses with omo-port mesh pair guidance and echoes no secret material", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    const secretValue = "pairing-secret-value-123"
    // when
    const result = (await tools["mesh_pair"]!.execute(
      { deviceID: "dev-1", token: secretValue, phrase: secretValue, secret: secretValue },
      makeToolCtx(),
    )) as MeshRefusalResult
    // then
    expect(result.ok).toBe(false)
    expect(result.refused).toBe(true)
    expect(result.error).toBe(MESH_PAIR_REFUSAL)
    expect(result.error).toContain("omo-port mesh pair")
    expect(result.guidance).toBe(MESH_PAIR_GUIDANCE)
    expect(result.guidance).toContain("TTY")
    expect(JSON.stringify(result)).not.toContain(secretValue)
  })

  test("#given mesh_revoke with secret-looking args #when the tool runs #then it refuses with omo-port mesh revoke guidance and echoes no secret material", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    const secretValue = "revoke-secret-value-456"
    // when
    const result = (await tools["mesh_revoke"]!.execute(
      { deviceID: "dev-1", token: secretValue, secret: secretValue },
      makeToolCtx(),
    )) as MeshRefusalResult
    // then
    expect(result.ok).toBe(false)
    expect(result.refused).toBe(true)
    expect(result.error).toBe(MESH_REVOKE_REFUSAL)
    expect(result.error).toContain("omo-port mesh revoke")
    expect(result.guidance).toBe(MESH_REVOKE_GUIDANCE)
    expect(result.guidance).toContain("TTY")
    expect(JSON.stringify(result)).not.toContain(secretValue)
  })

  test("#given mesh_pair and mesh_revoke with no args #when the tools run #then both still refuse with only guidance fields", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: absentHost }, agentDir)
    // when
    const pair = (await tools["mesh_pair"]!.execute({}, makeToolCtx())) as MeshRefusalResult
    const revoke = (await tools["mesh_revoke"]!.execute({}, makeToolCtx())) as MeshRefusalResult
    // then
    expect(Object.keys(pair).sort()).toEqual(["error", "guidance", "ok", "refused"])
    expect(Object.keys(revoke).sort()).toEqual(["error", "guidance", "ok", "refused"])
    expect(pair.error).not.toBe(revoke.error)
  })
})

describe("mesh_status host probe", () => {
  test("#given the measured doriface-host 0.1.54 grammar #when the probe version args are inspected #then they are the --version flag (stdout doriface-host 0.1.54, exit 0), not a version subcommand", () => {
    // given / when / then
    expect(MESH_HOST_VERSION_ARGS).toEqual(["--version"])
  })

  test("#given an absent doriface-host probe #when mesh_status runs non-TTY #then it is ok with degraded:true naming the missing binary, not an error", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: absentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(true)
    expect(result.host.present).toBe(false)
    expect(result.hostPresent).toBe(false)
    expect(result.host.binary).toBe("doriface-host")
    expect(result.degradedReasons.join("\n")).toContain("doriface-host")
    expect(result.lines.join("\n")).toContain("degraded: doriface-host binary not found on PATH")
    expect("error" in result).toBe(false)
  })

  test("#given a present doriface-host probe #when mesh_status runs #then it reports path and version with degraded:false", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(false)
    expect(result.degradedReasons).toEqual([])
    expect(result.host).toEqual({ binary: "doriface-host", present: true, path: "/fake/bin/doriface-host", version: "doriface-host 9.9.9" })
    expect(result.lines.join("\n")).toContain("doriface-host: present at /fake/bin/doriface-host")
  })

  test("#given a throwing host probe #when mesh_status runs #then the binary reads absent and degraded names it, never a throw", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const throwing: MeshHostProbe = () => {
      throw new Error("spawn exploded")
    }
    const { tools } = await setup({ hostProbe: throwing }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(true)
    expect(result.hostPresent).toBe(false)
    expect(result.degradedReasons.join("\n")).toContain("doriface-host")
    expect(result.degradedReasons.join("\n")).toContain("spawn exploded")
  })
})

describe("mesh_status registry and roster reads", () => {
  test("#given a fake agentDir with a daemon registry #when mesh_status runs #then devices surface without pubkeys", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    saveRegistry(agentDir, [
      {
        deviceID: "dev-1",
        name: "laptop",
        host: "laptop.local",
        pubkey: "pubkey-secret-looking-value",
        enrolledAt: "2026-12-13T00:00:00.000Z",
        lastSeenAt: "2026-12-13T01:00:00.000Z",
      },
      { deviceID: "dev-2", enrolledAt: "2026-12-13T02:00:00.000Z" },
    ])
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.registryPresent).toBe(true)
    expect(result.deviceCount).toBe(2)
    expect(result.devices).toEqual([
      {
        deviceID: "dev-1",
        name: "laptop",
        host: "laptop.local",
        enrolledAt: "2026-12-13T00:00:00.000Z",
        lastSeenAt: "2026-12-13T01:00:00.000Z",
      },
      { deviceID: "dev-2", enrolledAt: "2026-12-13T02:00:00.000Z" },
    ])
    expect(JSON.stringify(result)).not.toContain("pubkey-secret-looking-value")
    expect(JSON.stringify(result)).not.toContain("pubkey")
  })

  test("#given no registry and no roster under agentDir #when mesh_status runs #then both read empty and rosterPresent is false", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.registryPresent).toBe(false)
    expect(result.devices).toEqual([])
    expect(result.deviceCount).toBe(0)
    expect(result.rosterPresent).toBe(false)
    expect(result.roster).toEqual([])
    expect(result.rosterCount).toBe(0)
    expect(result.rosterPath).toBe(join(agentDir, "mesh", "records.jsonl"))
    expect(result.degraded).toBe(false)
  })

  test("#given a roster file with valid and corrupt lines #when mesh_status runs #then valid records surface grouped-only and corrupt lines are skipped", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const rawFingerprint = "a1b2c3d4e5f60718"
    writeRoster(
      agentDir,
      [
        JSON.stringify({ deviceID: "dev-1", name: "laptop", fingerprint: rawFingerprint, status: "paired", token: "roster-secret-value" }),
        "{not json",
        "",
        JSON.stringify({ deviceID: "dev-2", fingerprint: "00112233" }),
        "42",
      ].join("\n") + "\n",
    )
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.rosterPresent).toBe(true)
    expect(result.rosterCount).toBe(2)
    expect(result.roster[0]).toEqual({
      deviceID: "dev-1",
      name: "laptop",
      fingerprint: "a1b2 c3d4 e5f6 0718",
      fingerprintDisplay: "a1b2 c3d4 e5f6 0718",
      status: "paired",
    })
    expect(result.roster[1]?.fingerprint).toBe("0011 2233")
    expect(JSON.stringify(result)).not.toContain(rawFingerprint)
    expect(JSON.stringify(result)).not.toContain("roster-secret-value")
    expect(result.lines.join("\n")).toContain("fingerprint a1b2 c3d4 e5f6 0718")
    expect(result.degradedReasons.join("\n")).toContain("unreadable line")
  })

  test("#given a corrupt daemon registry file #when mesh_status runs #then it degrades with a generic unreadable reason and no devices", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    writeFileSync(join(agentDir, "devices.json"), "{corrupt-secret-content", "utf8")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(true)
    expect(result.registryError).toBe("device registry unreadable")
    expect(result.devices).toEqual([])
    expect(result.degradedReasons.join("\n")).toContain("device registry unreadable")
    expect(JSON.stringify(result)).not.toContain("corrupt-secret-content")
  })

  test("#given a fresh agentDir #when all three tools run #then no mesh directory is written by the tools", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: absentHost }, agentDir)
    // when
    await tools["mesh_status"]!.execute({}, makeToolCtx())
    await tools["mesh_pair"]!.execute({ deviceID: "dev-1" }, makeToolCtx())
    await tools["mesh_revoke"]!.execute({ deviceID: "dev-1" }, makeToolCtx())
    // then
    expect(existsSync(join(agentDir, "mesh"))).toBe(false)
  })
})

describe("mesh_status soft service probes", () => {
  test("#given no sync or device-bootstrap services at init #when mesh_status runs #then both read absent without affecting the ok result", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.ok).toBe(true)
    expect(result.syncPresent).toBe(false)
    expect(result.deviceBootstrapPresent).toBe(false)
    expect(result.degraded).toBe(false)
  })

  test("#given services registered after init #when mesh_status runs again #then the probed-at-call-time presence flips to true", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const { ctx, tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const before = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    ctx.services.set("sync.engine", { status: async () => ({}) })
    ctx.services.set("device-bootstrap", { status: async () => ({}) })
    const after = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(before.syncPresent).toBe(false)
    expect(before.deviceBootstrapPresent).toBe(false)
    expect(after.syncPresent).toBe(true)
    expect(after.deviceBootstrapPresent).toBe(true)
  })
})

describe("formatFingerprint", () => {
  test("#given fingerprint strings #when formatFingerprint runs #then separators strip and groups of four join with single spaces", () => {
    // given
    const cases: Array<[string, string]> = [
      ["a1b2c3d4e5f60718", "a1b2 c3d4 e5f6 0718"],
      ["a1b2 c3d4 e5f6 0718", "a1b2 c3d4 e5f6 0718"],
      ["a1b2-c3d4:e5f6_0718", "a1b2 c3d4 e5f6 0718"],
      ["abcd1234ef", "abcd 1234 ef"],
      ["abcde", "abcd e"],
      ["ab", "ab"],
      ["", ""],
      ["   ", ""],
      ["----", ""],
    ]
    // when / then
    for (const [input, expected] of cases) {
      expect(formatFingerprint(input)).toBe(expected)
    }
  })

  test("#given a grouped fingerprint #when formatFingerprint runs twice #then formatting is idempotent", () => {
    // given / when / then
    const once = formatFingerprint("a1b2c3d4e5f60718")
    expect(formatFingerprint(once)).toBe(once)
  })
})

describe("parseRosterJsonl", () => {
  test("#given roster records #when serialized to JSONL and parsed back #then the records round-trip", () => {
    // given
    const records = [
      { deviceID: "dev-1", name: "laptop", fingerprint: "a1b2 c3d4 e5f6 0718", fingerprintDisplay: "a1b2 c3d4 e5f6 0718", status: "paired" },
      { deviceID: "dev-2", host: "nas.local", enrolledAt: "2026-12-13T00:00:00.000Z" },
    ]
    const text = records.map((record) => JSON.stringify(record)).join("\n") + "\n"
    // when
    const parsed = parseRosterJsonl(text)
    // then
    expect(parsed).toEqual(records)
    expect(parseRosterJsonl(parsed.map((record) => JSON.stringify(record)).join("\n"))).toEqual(records)
  })

  test("#given corrupt and blank lines #when parseRosterJsonl runs #then only valid object records survive, normalized and grouped", () => {
    // given
    const text = [
      "",
      "{not json",
      "42",
      "\"just a string\"",
      JSON.stringify({ token: "only-secret-fields" }),
      JSON.stringify({ id: "dev-9", fp: "001122334455", state: "revoked", pairedAt: "2026-12-13T00:00:00.000Z", secret: "drop-me" }),
      "   ",
    ].join("\n")
    // when
    const parsed = parseRosterJsonl(text)
    // then
    expect(parsed).toEqual([
      {
        deviceID: "dev-9",
        fingerprint: "0011 2233 4455",
        fingerprintDisplay: "0011 2233 4455",
        status: "revoked",
        pairedAt: "2026-12-13T00:00:00.000Z",
      },
    ])
    expect(JSON.stringify(parsed)).not.toContain("drop-me")
    expect(JSON.stringify(parsed)).not.toContain("only-secret-fields")
  })

  test("#given empty text #when parseRosterJsonl runs #then it returns no records", () => {
    // given / when / then
    expect(parseRosterJsonl("")).toEqual([])
    expect(parseRosterJsonl("\n\n")).toEqual([])
  })

  test("#given a roster file written in a tmp agentDir #when read back through mesh_status #then parse and file agree", async () => {
    // given
    const agentDir = makeTempDir("omo-mesh-")
    const text = `${JSON.stringify({ deviceID: "dev-3", fingerprint: "deadbeefcafe" })}\nbroken line\n`
    writeRoster(agentDir, text)
    const { tools } = await setup({ hostProbe: presentHost }, agentDir)
    // when
    const result = (await tools["mesh_status"]!.execute({}, makeToolCtx())) as MeshStatus
    // then
    expect(result.roster).toEqual(parseRosterJsonl(text))
    expect(result.roster[0]?.fingerprint).toBe("dead beef cafe")
  })
})
