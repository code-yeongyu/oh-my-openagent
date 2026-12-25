// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  generateCapabilityKeyPair,
  MAX_INLINE_RESULT_BYTES,
  verifyCapability,
} from "../src/features/bunshin-core.ts"
import {
  BUNSHIN_POLICY,
  BUNSHIN_TOOLS,
  createBunshinFeature,
  type BunshinConfig,
  type BunshinDeps,
  type BunshinFanoutResult,
  type BunshinMintResult,
  type BunshinPolicyResult,
  type BunshinResultResult,
} from "../src/features/bunshin.ts"
import type { FleetExecutorInput, FleetExecutorPort, FleetExecutorResult } from "../src/features/fleet.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = 1_700_000_000_000
const SENTINEL = "OVERSIZE-SENTINEL-DO-NOT-STORE"

interface Keys {
  dir: string
  publicKeyPem: string
  privateKeyPem: string
  privateKeyRef: string
  publicKeyRef: string
}

function makeKeys(): Keys {
  const dir = makeTempDir("omo-bunshin-keys-")
  const pair = generateCapabilityKeyPair()
  const privatePath = join(dir, "private.pem")
  const publicPath = join(dir, "public.pem")
  writeFileSync(privatePath, pair.privateKeyPem, { mode: 0o600 })
  chmodSync(privatePath, 0o600)
  writeFileSync(publicPath, pair.publicKeyPem, { mode: 0o600 })
  chmodSync(publicPath, 0o600)
  return {
    dir,
    publicKeyPem: pair.publicKeyPem,
    privateKeyPem: pair.privateKeyPem,
    privateKeyRef: `file:${privatePath}`,
    publicKeyRef: `file:${publicPath}`,
  }
}

interface ExecCall {
  remote: string
  argv: string[]
  timeoutMs?: number
}

function makeExecutor(
  behavior: (input: FleetExecutorInput) => FleetExecutorResult | Promise<FleetExecutorResult> = (input) => ({
    ok: true,
    exitStatus: 0,
    stdout: `out:${input.remote}:${input.argv[0] ?? ""}`,
  }),
) {
  const calls: ExecCall[] = []
  const executorPort: FleetExecutorPort = async (input) => {
    calls.push({
      remote: input.remote,
      argv: [...input.argv],
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    return behavior(input)
  }
  return { calls, executorPort }
}

function makeFeatureContext(agentDir: string, config: BunshinConfig = {}): FeatureContext<BunshinConfig> {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config,
    client: {
      session: {
        prompt: async () => null,
        promptAsync: async () => null,
        messages: async () => null,
        abort: async () => null,
      },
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

async function initTools(deps: BunshinDeps, agentDir: string, config: BunshinConfig = {}) {
  const feature = createBunshinFeature(deps)
  const ctx = makeFeatureContext(agentDir, config)
  const registration = await feature.init(ctx)
  return {
    feature,
    ctx,
    tools: registration.tools as Record<string, V1ToolDefinition>,
  }
}

function depsFor(
  agentDir: string,
  keys: Keys,
  executorPort?: FleetExecutorPort,
  extra: Partial<BunshinDeps> = {},
): BunshinDeps {
  return {
    ...(executorPort !== undefined ? { executorPort } : {}),
    privateKeyRef: keys.privateKeyRef,
    publicKeyPem: keys.publicKeyPem,
    journalDir: join(agentDir, "journal"),
    now: NOW,
    ...extra,
  }
}

async function mintViaTool(
  tools: Record<string, V1ToolDefinition>,
  args: Record<string, unknown>,
): Promise<BunshinMintResult> {
  return (await tools["bunshin_mint_capability"]!.execute(args, makeToolCtx())) as BunshinMintResult
}

async function fanoutViaTool(
  tools: Record<string, V1ToolDefinition>,
  args: Record<string, unknown>,
): Promise<BunshinFanoutResult> {
  return (await tools["bunshin_fanout"]!.execute(args, makeToolCtx())) as BunshinFanoutResult
}

async function resultViaTool(
  tools: Record<string, V1ToolDefinition>,
  args: Record<string, unknown>,
): Promise<BunshinResultResult> {
  return (await tools["bunshin_result"]!.execute(args, makeToolCtx())) as BunshinResultResult
}

async function policyViaTool(tools: Record<string, V1ToolDefinition>): Promise<BunshinPolicyResult> {
  return (await tools["bunshin_policy"]!.execute({}, makeToolCtx())) as BunshinPolicyResult
}

function tamperToken(token: string): string {
  const parts = token.split(".")
  const signature = parts[1] as string
  const first = signature[0] as string
  const replacement = first === "A" ? "B" : "A"
  return `${parts[0] as string}.${replacement}${signature.slice(1)}`
}

describe("bunshin feature registration and policy", () => {
  test("#given the factory #when inspected #then name, empty provides, soft requires and four tool claims are correct", () => {
    const feature = createBunshinFeature()
    expect(feature.name).toBe("bunshin")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual([])
    expect(feature.requires).toEqual(["remote-exec", "fleet"])
    expect(feature.claims?.tools).toEqual([
      "bunshin_fanout",
      "bunshin_result",
      "bunshin_mint_capability",
      "bunshin_policy",
    ])
    expect(BUNSHIN_TOOLS).toEqual([
      "bunshin_fanout",
      "bunshin_result",
      "bunshin_mint_capability",
      "bunshin_policy",
    ])
  })

  test("#given the static policy #when bunshin_policy runs #then scopes, TTL cap and inline cap are exact", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)

    const result = await policyViaTool(tools)

    expect(result).toEqual({
      ok: true,
      scopes: ["bunshin.exec", "bunshin.read"],
      maxTtlMs: 3_600_000,
      inlineResultMaxBytes: MAX_INLINE_RESULT_BYTES,
      requiredScopeForFanout: "bunshin.exec",
    })
    expect(BUNSHIN_POLICY.maxTtlMs).toBe(3_600_000)
    expect(BUNSHIN_POLICY.inlineResultMaxBytes).toBe(65536)
    expect(Object.keys(BUNSHIN_POLICY).sort()).toEqual([
      "inlineResultMaxBytes",
      "maxTtlMs",
      "requiredScopeForFanout",
      "scopes",
    ])
  })
})

describe("bunshin_mint_capability", () => {
  test("#given a 0600 private key file ref #when minting #then a verifiable token returns and no key material leaks", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)

    const result = await mintViaTool(tools, {
      sub: "operator",
      scope: ["bunshin.exec"],
      taskId: "task-1",
      ttlMs: 60_000,
    })

    expect(result.ok).toBe(true)
    expect(result.token).toBeDefined()
    expect(result.payload).toMatchObject({
      sub: "operator",
      scope: ["bunshin.exec"],
      taskId: "task-1",
      exp: NOW + 60_000,
    })
    expect(result.payload?.jti).toBeString()
    expect(JSON.stringify(result)).not.toContain("BEGIN PRIVATE KEY")
    const verified = verifyCapability(keys.publicKeyPem, result.token as string, {
      now: NOW,
      requiredScope: ["bunshin.exec"],
    })
    expect(verified.ok).toBe(true)
  })

  test("#given an env: private key ref #when minting #then the token mints through the env loader", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(
      depsFor(agentDir, keys, undefined, {
        privateKeyRef: "env:BUNSHIN_TEST_PRIVATE_KEY",
        env: { BUNSHIN_TEST_PRIVATE_KEY: keys.privateKeyPem },
      }),
      agentDir,
    )

    const result = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.read"], ttlMs: 30_000 })

    expect(result.ok).toBe(true)
    expect(result.token).toBeDefined()
    expect(JSON.stringify(result)).not.toContain("BEGIN PRIVATE KEY")
  })

  test("#given no privateKeyRef configured #when minting #then refusal names the config and generates no key", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const deps = depsFor(agentDir, keys)
    delete deps.privateKeyRef
    const { tools } = await initTools(deps, agentDir)

    const result = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    expect(result).toMatchObject({ ok: false, reason: "private_key_unconfigured" })
    expect(result.token).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain("BEGIN PRIVATE KEY")
    expect(result.hint).toContain("privateKeyRef")
  })

  test("#given a TTL above the policy cap #when minting #then refusal is ttl_exceeds_policy with no token", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)

    const result = await mintViaTool(tools, {
      sub: "operator",
      scope: ["bunshin.exec"],
      ttlMs: BUNSHIN_POLICY.maxTtlMs + 1,
    })

    expect(result).toMatchObject({ ok: false, reason: "ttl_exceeds_policy" })
    expect(result.token).toBeUndefined()
  })

  test("#given an undefined scope #when minting #then refusal is unknown_scope with no token", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)

    const result = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.admin"], ttlMs: 60_000 })

    expect(result).toMatchObject({ ok: false, reason: "unknown_scope" })
    expect(result.token).toBeUndefined()
  })
})

describe("bunshin_fanout happy path and replay (K7)", () => {
  test("#given 2 steps and 2 targets #when fanout runs then replays #then calls are exact once and the replay never executes", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    expect(minted.ok).toBe(true)
    const args = {
      taskId: "fanout-1",
      steps: [
        { stepId: "build", argv: ["build", "--fast"] },
        { stepId: "test", argv: ["run-tests"] },
      ],
      targets: ["alpha", "beta"],
      capabilityToken: minted.token,
    }

    const first = await fanoutViaTool(tools, args)

    expect(first.ok).toBe(true)
    expect(first.taskId).toBe("fanout-1")
    expect(first.outcomes).toEqual([
      { stepId: "build", target: "alpha", status: "completed", recorded: true, replayed: false },
      { stepId: "build", target: "beta", status: "completed", recorded: true, replayed: false },
      { stepId: "test", target: "alpha", status: "completed", recorded: true, replayed: false },
      { stepId: "test", target: "beta", status: "completed", recorded: true, replayed: false },
    ])
    expect(first.tallies).toEqual({
      completed: 4,
      indeterminate: 0,
      failed: 0,
      replayed: 0,
      recorded: 4,
      total: 4,
    })
    expect(calls).toEqual([
      { remote: "alpha", argv: ["build", "--fast"] },
      { remote: "beta", argv: ["build", "--fast"] },
      { remote: "alpha", argv: ["run-tests"] },
      { remote: "beta", argv: ["run-tests"] },
    ])

    const second = await fanoutViaTool(tools, args)

    expect(second.ok).toBe(true)
    expect(second.outcomes).toEqual([
      { stepId: "build", target: "alpha", status: "completed", recorded: true, replayed: true },
      { stepId: "build", target: "beta", status: "completed", recorded: true, replayed: true },
      { stepId: "test", target: "alpha", status: "completed", recorded: true, replayed: true },
      { stepId: "test", target: "beta", status: "completed", recorded: true, replayed: true },
    ])
    expect(second.tallies).toEqual({
      completed: 4,
      indeterminate: 0,
      failed: 0,
      replayed: 4,
      recorded: 4,
      total: 4,
    })
    expect(calls).toHaveLength(4)
  })

  test("#given a step remote shortcut #when fanout runs #then that step runs only on its remote", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-shortcut",
      steps: [
        { stepId: "only", argv: ["echo", "hi"], remote: "beta" },
        { stepId: "both", argv: ["echo", "all"] },
      ],
      targets: ["alpha", "beta"],
      capabilityToken: minted.token,
    })

    expect(result.ok).toBe(true)
    expect(result.outcomes).toEqual([
      { stepId: "only", target: "beta", status: "completed", recorded: true, replayed: false },
      { stepId: "both", target: "alpha", status: "completed", recorded: true, replayed: false },
      { stepId: "both", target: "beta", status: "completed", recorded: true, replayed: false },
    ])
    expect(calls).toEqual([
      { remote: "beta", argv: ["echo", "hi"] },
      { remote: "alpha", argv: ["echo", "all"] },
      { remote: "beta", argv: ["echo", "all"] },
    ])
  })

  test("#given an executor timeout #when fanout runs and replays #then the step records indeterminate and never re-runs", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor((input) =>
      input.argv[0] === "hang"
        ? { ok: false, timedOut: true, code: "timeout", error: "timed out after budget" }
        : { ok: true, exitStatus: 0, stdout: "ran" },
    )
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    const args = {
      taskId: "fanout-hang",
      steps: [
        { stepId: "hang", argv: ["hang"] },
        { stepId: "after", argv: ["echo", "hi"] },
      ],
      targets: ["alpha"],
      capabilityToken: minted.token,
    }

    const first = await fanoutViaTool(tools, args)

    expect(first.ok).toBe(false)
    expect(first.outcomes).toMatchObject([
      { stepId: "hang", target: "alpha", status: "indeterminate", recorded: true, replayed: false },
      { stepId: "after", target: "alpha", status: "completed", recorded: true, replayed: false },
    ])
    expect(first.tallies).toMatchObject({ completed: 1, indeterminate: 1, failed: 0, total: 2 })
    expect(calls).toHaveLength(2)

    const second = await fanoutViaTool(tools, args)

    expect(second.ok).toBe(false)
    expect(second.outcomes).toMatchObject([
      { stepId: "hang", target: "alpha", status: "indeterminate", recorded: true, replayed: true },
      { stepId: "after", target: "alpha", status: "completed", recorded: true, replayed: true },
    ])
    expect(calls).toHaveLength(2)
  })

  test("#given an executor failure #when fanout runs and replays #then the step records failed, later steps continue, and the replay does not execute", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor((input) =>
      input.argv[0] === "boom"
        ? { ok: false, exitStatus: 3, code: "remote_exit", error: "remote exploded" }
        : { ok: true, exitStatus: 0, stdout: "ran" },
    )
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    const args = {
      taskId: "fanout-boom",
      steps: [
        { stepId: "boom", argv: ["boom"] },
        { stepId: "after", argv: ["echo", "hi"] },
      ],
      targets: ["alpha"],
      capabilityToken: minted.token,
    }

    const first = await fanoutViaTool(tools, args)

    expect(first.ok).toBe(false)
    expect(first.outcomes).toMatchObject([
      { stepId: "boom", target: "alpha", status: "failed", recorded: true, replayed: false, error: "remote exploded" },
      { stepId: "after", target: "alpha", status: "completed", recorded: true, replayed: false },
    ])
    expect(first.tallies).toMatchObject({ completed: 1, failed: 1, indeterminate: 0, total: 2 })
    expect(calls).toHaveLength(2)

    const second = await fanoutViaTool(tools, args)

    expect(second.outcomes).toMatchObject([
      { stepId: "boom", target: "alpha", status: "failed", recorded: true, replayed: true },
      { stepId: "after", target: "alpha", status: "completed", recorded: true, replayed: true },
    ])
    expect(calls).toHaveLength(2)
  })
})

describe("bunshin_fanout capability refusals (K7)", () => {
  test("#given a read-only token #when fanout requires bunshin.exec #then the whole fanout refuses with zero executor calls", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.read"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-scope",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result).toMatchObject({ ok: false, reason: "out_of_scope", outcomes: [] })
    expect(calls).toHaveLength(0)
  })

  test("#given a read-only token and an explicit read requirement #when fanout runs #then the scope parameter is honored", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.read"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-read",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
      requiredScope: "bunshin.read",
    })

    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ remote: "alpha", argv: ["build"] }])
  })

  test("#given a tampered token #when fanout runs #then refusal is bad_signature with zero executor calls", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-tamper",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: tamperToken(minted.token as string),
    })

    expect(result).toMatchObject({ ok: false, reason: "bad_signature", outcomes: [] })
    expect(calls).toHaveLength(0)
  })

  test("#given an expired token #when fanout runs under a later clock #then refusal is expired with zero executor calls", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const first = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(first.tools, {
      sub: "operator",
      scope: ["bunshin.exec"],
      ttlMs: 1_000,
    })
    expect(minted.ok).toBe(true)
    const later = await initTools(
      depsFor(agentDir, keys, executorPort, { now: NOW + 5_000 }),
      agentDir,
    )

    const result = await fanoutViaTool(later.tools, {
      taskId: "fanout-expired",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result).toMatchObject({ ok: false, reason: "expired", outcomes: [] })
    expect(calls).toHaveLength(0)
  })

  test("#given no public key configured #when fanout runs #then refusal fails closed as public_key_unavailable with zero calls", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const deps = depsFor(agentDir, keys, executorPort)
    delete deps.publicKeyPem
    const { tools } = await initTools(deps, agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    expect(minted.ok).toBe(true)

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-nopub",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result).toMatchObject({ ok: false, reason: "public_key_unavailable", outcomes: [] })
    expect(calls).toHaveLength(0)
  })

  test("#given a valid token but no executor reachable #when fanout runs #then refusal is executor_unavailable after verification", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-noexec",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result).toMatchObject({ ok: false, reason: "executor_unavailable", outcomes: [] })
  })

  test("#given a traversal taskId #when fanout runs with a valid token #then refusal is invalid_task_id with zero calls", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    const result = await fanoutViaTool(tools, {
      taskId: "../escape",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result).toMatchObject({ ok: false, reason: "invalid_task_id", outcomes: [] })
    expect(calls).toHaveLength(0)
  })
})

describe("bunshin executor resolution", () => {
  test("#given the remote-exec service registered after init #when fanout runs #then the service adapter executes and the public key loads from its ref", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const serviceCalls: Array<{ remote: unknown; argv: unknown }> = []
    const remoteExecPort = {
      exec: async (input: { remote?: unknown; argv?: unknown }) => {
        serviceCalls.push({ remote: input.remote, argv: input.argv })
        return { ok: true, status: 0, stdout: "via-service" }
      },
    }
    const { ctx, tools } = await initTools(
      depsFor(agentDir, keys, undefined, {
        publicKeyPem: undefined,
        publicKeyRef: keys.publicKeyRef,
      }),
      agentDir,
    )
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    ctx.services.set("remote-exec", remoteExecPort)

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-service",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result.ok).toBe(true)
    expect(serviceCalls).toEqual([{ remote: "alpha", argv: ["build"] }])
  })

  test("#given both a deps executorPort and a remote-exec service #when fanout runs #then the deps executor wins", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { calls, executorPort } = makeExecutor()
    let serviceCalls = 0
    const { ctx, tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    ctx.services.set("remote-exec", {
      exec: async () => {
        serviceCalls += 1
        return { ok: true, status: 0 }
      },
    })

    const result = await fanoutViaTool(tools, {
      taskId: "fanout-depswins",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })

    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ remote: "alpha", argv: ["build"] }])
    expect(serviceCalls).toBe(0)
  })
})

describe("bunshin_result", () => {
  test("#given a completed fanout #when the result is read #then inline entries carry their recorded results", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { executorPort } = makeExecutor()
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
    await fanoutViaTool(tools, {
      taskId: "result-1",
      steps: [{ stepId: "build", argv: ["build"] }],
      targets: ["alpha", "beta"],
      capabilityToken: minted.token,
    })

    const result = await resultViaTool(tools, { taskId: "result-1" })

    expect(result.ok).toBe(true)
    expect(result.entries).toEqual([
      {
        stepId: "build.alpha",
        status: "completed",
        at: NOW,
        resultInline: true,
        result: { exitStatus: 0, stdout: "out:alpha:build" },
      },
      {
        stepId: "build.beta",
        status: "completed",
        at: NOW,
        resultInline: true,
        result: { exitStatus: 0, stdout: "out:beta:build" },
      },
    ])
  })

  test("#given an oversize executor stdout #when fanout records and result reads #then only the sentinel is stored and returned", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const bigStdout = `${SENTINEL}-${"x".repeat(70_000)}`
    const { executorPort } = makeExecutor(() => ({ ok: true, exitStatus: 0, stdout: bigStdout }))
    const journalDir = join(agentDir, "journal")
    const { tools } = await initTools(depsFor(agentDir, keys, executorPort), agentDir)
    const minted = await mintViaTool(tools, { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })

    const fanout = await fanoutViaTool(tools, {
      taskId: "result-big",
      steps: [{ stepId: "dump", argv: ["dump"] }],
      targets: ["alpha"],
      capabilityToken: minted.token,
    })
    expect(fanout.ok).toBe(true)

    const result = await resultViaTool(tools, { taskId: "result-big" })

    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(1)
    const entry = result.entries[0] as BunshinResultResult["entries"][number]
    expect(entry.status).toBe("completed")
    expect(entry.resultInline).toBe(true)
    expect(entry.result).toMatchObject({ oversize: true })
    const bytes = (entry.result as { bytes: unknown }).bytes
    expect(typeof bytes).toBe("number")
    expect(bytes as number).toBeGreaterThan(MAX_INLINE_RESULT_BYTES)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    const journalText = readFileSync(join(journalDir, "result-big.jsonl"), "utf8")
    expect(journalText).not.toContain(SENTINEL)
    expect(journalText).toContain("\"oversize\":true")
  })

  test("#given an unknown taskId #when the result is read #then ok with no entries", async () => {
    const agentDir = makeTempDir("omo-bunshin-")
    const keys = makeKeys()
    const { tools } = await initTools(depsFor(agentDir, keys), agentDir)

    const result = await resultViaTool(tools, { taskId: "nope" })

    expect(result).toEqual({ ok: true, taskId: "nope", entries: [] })
  })
})
