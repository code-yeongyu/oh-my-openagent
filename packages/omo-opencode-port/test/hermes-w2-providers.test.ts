// Hermes W2 (provider/auth broker) tests: profile roster, endpoint
// secret discipline, credential-pool semantics, auth-flow machines,
// wire adapters, aux router, catalog tiers, billing, loopback
// callback, and CLI ref-only writes. Given/when/then style; all
// clocks, RNGs, transports, fetchers, and prompts are injected.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  advanceHermesAuthFlow,
  classifyNousAnonMintFailure,
  getHermesAuthFlow,
  nousAnonTokenExpiryMs,
  startHermesAuthFlow,
  HERMES_AUTH_FLOW_IDS,
  HERMES_GEMINI_FLOW,
} from "../src/features/hermes-auth-flows.ts"
import { createHermesAuxRouter, detectHermesManagedLocal, planHermesAuxBackoff, resolveHermesAuxTask } from "../src/features/hermes-aux-router.ts"
import {
  createHermesCredentialPool,
  hermesExhaustedUntilMs,
  sanitizeHermesCredentialRow,
  type HermesPoolEntry,
} from "../src/features/hermes-credential-pool.ts"
import {
  loadHermesModelCatalog,
  parseHermesModelCatalog,
  quarantineCorruptHermesModelCatalog,
  saveHermesModelCatalog,
  syncHermesModelCatalog,
} from "../src/features/hermes-model-catalog.ts"
import {
  HERMES_PLUGIN_PROFILES,
  HERMES_PROVIDER_DIR_COUNT,
  HERMES_PROVIDER_PROFILE_COUNT,
  HERMES_PROVIDER_PROFILES,
  HERMES_REGISTRY_ONLY_PROFILES,
  getHermesProviderProfile,
} from "../src/features/hermes-provider-profiles.ts"
import { fetchHermesProfileModels, resolveHermesEndpoint } from "../src/features/hermes-provider-registry.ts"
import {
  aggregateHermesUsage,
  formatHermesUsd,
  hermesBillingLinkFor,
  normalizeHermesUsageRecord,
  nousRateGuardAfter429,
  nousRateGuardAllows,
  priceHermesUsage,
} from "../src/features/hermes-usage-billing.ts"
import {
  fromAnthropicWireBlocks,
  refuseCredentialFileAsApiKey,
  resolveBedrockCredentialChain,
  resolveVertexCredentialChain,
  thinkingBlockFingerprint,
  thinkingRetentionForModel,
  toAnthropicWireBlocks,
} from "../src/features/hermes-wire-adapters.ts"
import { runHermesAuthCli, withHermesFallbackConfig, withHermesModelConfig } from "../src/cli/hermes-auth.ts"
import {
  createHermesAuthGrantStore,
  handleHermesAuthCallbackRoute,
} from "../src/daemon/hermes-auth-callback.ts"

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hermes-w2-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const SECRET_VALUE = "sk-live-supersecretvalue1234567890"

describe("hermes provider profiles (S2-P01..P37)", () => {
  test("#given the 37 plugin dirs / when the roster is counted / #then 46 plugin profiles plus 2 flagged registry-only rows", () => {
    // given
    const dirs = new Set(HERMES_PLUGIN_PROFILES.map((p) => p.pluginDir))
    // when
    const count = HERMES_PROVIDER_PROFILE_COUNT
    // then
    expect(HERMES_PROVIDER_DIR_COUNT).toBe(37)
    expect(dirs.size).toBe(37)
    expect(count).toBe(46)
    expect(HERMES_PROVIDER_PROFILES.length).toBe(48)
    expect(HERMES_REGISTRY_ONLY_PROFILES.map((p) => p.id).sort()).toEqual(["openai-api", "tencent-tokenplan"])
    for (const row of HERMES_REGISTRY_ONLY_PROFILES) expect(row.registryOnly).toBe(true)
  })

  test("#given spot profiles / when looked up / #then wire, auth, and flags match the census", () => {
    expect(getHermesProviderProfile("nous")?.authMode).toBe("device")
    expect(getHermesProviderProfile("nous")?.wire).toBe("openai-compat")
    expect(getHermesProviderProfile("anthropic")?.wire).toBe("anthropic")
    expect(getHermesProviderProfile("bedrock")?.authMode).toBe("aws-sdk")
    expect(getHermesProviderProfile("bedrock")?.envKeyNames).toEqual([])
    expect(getHermesProviderProfile("vertex")?.wire).toBe("vertex")
    expect(getHermesProviderProfile("arcee")?.legacyApi).toBe(true)
    expect(getHermesProviderProfile("lmstudio")?.authMode).toBe("none-local")
    expect(getHermesProviderProfile("opencode-go")?.authMode).toBe("subscription")
    expect(getHermesProviderProfile("ollama")?.id).toBe("custom")
    expect(getHermesProviderProfile("xai")?.envKeyNames).toContain("XAI_API_KEY")
  })
})

describe("endpoint resolution secret discipline (W1 env disposition)", () => {
  test("#given a configured secret env var / when resolving an endpoint / #then only the env: ref surfaces, never the value", () => {
    // given
    const resolved = resolveHermesEndpoint("openai-api", { env: { OPENAI_API_KEY: SECRET_VALUE } })
    // when
    const serialized = JSON.stringify(resolved)
    // then
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.credentialRefs).toContain("env:OPENAI_API_KEY")
      expect(resolved.credentialEnvNames).toContain("OPENAI_API_KEY")
    }
    expect(serialized).not.toContain(SECRET_VALUE)
  })

  test("#given a literal credential in config position / when resolving / #then it refuses without echoing it", () => {
    const resolved = resolveHermesEndpoint("openai-api", { configCredential: SECRET_VALUE })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.code).toBe("literal_secret_refused")
      expect(resolved.error).not.toContain(SECRET_VALUE)
    }
  })

  test("#given base URL env / when resolving / #then env URL beats the profile default and unknown profiles refuse", () => {
    const fromEnv = resolveHermesEndpoint("deepinfra", { env: { DEEPINFRA_BASE_URL: "https://example.test/v1" } })
    expect(fromEnv.ok && fromEnv.baseUrlSource === "env" && fromEnv.baseUrl === "https://example.test/v1").toBe(true)
    const unknown = resolveHermesEndpoint("no-such-provider", {})
    expect(unknown.ok).toBe(false)
  })

  test("#given a no-list profile / when fetching models without a fetcher / #then it refuses honestly instead of fetching", async () => {
    const listed = await fetchHermesProfileModels("bedrock", {})
    expect(listed.ok).toBe(false)
    if (!listed.ok) expect(listed.code).toBe("no_model_listing")
    const live = await fetchHermesProfileModels("deepseek", {
      fetcher: async () => ({ data: [{ id: "deepseek-v4-pro" }] }),
    })
    expect(live.ok && live.models).toEqual(["deepseek-v4-pro"])
  })
})

describe("credential pool (S2-K01..K15)", () => {
  test("#given manual entries / when selecting with each strategy / #then fill-first, round-robin, least-used, and seeded random pick per strategy", () => {
    const fill = createHermesCredentialPool({ nowMs: () => 1000 })
    fill.addEntry({ profileId: "nous", accountRef: "env:NOUS_A", priority: 5 })
    fill.addEntry({ profileId: "nous", accountRef: "env:NOUS_B", priority: 1 })
    expect(fill.select("nous").ok && fill.peek("nous").ok).toBe(true)
    const firstFill = fill.peek("nous")
    expect(firstFill.ok && firstFill.value.accountRef).toBe("env:NOUS_B")

    let tick = 0
    const rr = createHermesCredentialPool({ strategy: "round_robin", nowMs: () => 1000 + (tick += 1) })
    rr.addEntry({ profileId: "nous", accountRef: "env:NOUS_A", priority: 0 })
    rr.addEntry({ profileId: "nous", accountRef: "env:NOUS_B", priority: 1 })
    rr.addEntry({ profileId: "nous", accountRef: "env:NOUS_C", priority: 2 })
    expect(rr.select("nous")).toMatchObject({ ok: true, value: { accountRef: "env:NOUS_A" } })
    expect(rr.select("nous")).toMatchObject({ ok: true, value: { accountRef: "env:NOUS_B" } })
    expect(rr.select("nous")).toMatchObject({ ok: true, value: { accountRef: "env:NOUS_C" } })
    expect(rr.select("nous")).toMatchObject({ ok: true, value: { accountRef: "env:NOUS_A" } })

    const least = createHermesCredentialPool({ strategy: "least_used", nowMs: () => 1000 })
    least.addEntry({ profileId: "nous", accountRef: "env:A", priority: 0 })
    least.addEntry({ profileId: "nous", accountRef: "env:B", priority: 1 })
    least.select("nous")
    expect(least.peek("nous")).toMatchObject({ ok: true, value: { accountRef: "env:B" } })

    const random = createHermesCredentialPool({ strategy: "random", rng: () => 0.99, nowMs: () => 1000 })
    random.addEntry({ profileId: "nous", accountRef: "env:A", priority: 0 })
    random.addEntry({ profileId: "nous", accountRef: "env:B", priority: 1 })
    expect(random.peek("nous")).toMatchObject({ ok: true, value: { accountRef: "env:B" } })
  })

  test("#given a literal accountRef / when adding / #then it refuses; a value never enters the pool", () => {
    const pool = createHermesCredentialPool()
    const added = pool.addEntry({ profileId: "nous", accountRef: SECRET_VALUE })
    expect(added.ok).toBe(false)
    if (!added.ok) expect(added.code).toBe("literal_secret_refused")
    expect(pool.listEntries()).toEqual([])
  })

  test("#given concurrent bound refreshes on one generation / when both race / #then the single-use grant POSTs exactly once and the loser adopts", async () => {
    // given
    const dataDir = tempDir()
    const pool = createHermesCredentialPool({ dataDir, nowMs: () => 5000 })
    const added = pool.addEntry({ profileId: "nous", accountRef: "keystore:hermes/nous-old", singleUseRefresh: true, generation: 3 })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const entryId = added.value.id
    let posts = 0
    let releasePost: (() => void) | undefined
    const gate = new Promise<void>((resolveGate) => {
      releasePost = resolveGate
    })
    const post = async (): Promise<{ accountRef: string; generation: number }> => {
      posts += 1
      await gate
      return { accountRef: "keystore:hermes/nous-new", generation: 4 }
    }
    // when
    const first = pool.refreshBound({ entryId, expectedGeneration: 3, post })
    const second = pool.refreshBound({ entryId, expectedGeneration: 3, post })
    releasePost?.()
    const [a, b] = await Promise.all([first, second])
    // then
    expect(posts).toBe(1)
    expect(a.ok && a.value.accountRef).toBe("keystore:hermes/nous-new")
    expect(b.ok && b.value.accountRef).toBe("keystore:hermes/nous-new")
    const adopted = [a, b].filter((r) => r.ok && r.value.adoptedExisting === true)
    expect(adopted.length).toBe(1)
  })

  test("#given a peer-rotated row / when adopting / #then the fresher generation wins once and a stale generation never resurrects", () => {
    const pool = createHermesCredentialPool({ nowMs: () => 1000 })
    const added = pool.addEntry({ profileId: "nous", accountRef: "keystore:hermes/a", generation: 1 })
    if (!added.ok) throw new Error("add failed")
    const stale: HermesPoolEntry = { ...added.value, accountRef: "keystore:hermes/stale", generation: 0, updatedAtMs: 9999 }
    const fresh: HermesPoolEntry = { ...added.value, accountRef: "keystore:hermes/fresh", generation: 2, updatedAtMs: 2000 }
    expect(pool.adoptPeerRows([stale]).ignored).toEqual([stale.id])
    expect(pool.adoptPeerRows([fresh]).adopted).toEqual([fresh.id])
    expect(pool.listEntries()[0]?.accountRef).toBe("keystore:hermes/fresh")
    // Same generation again with the same ref: nothing new to adopt, no resurrection loop.
    expect(pool.adoptPeerRows([fresh]).adopted).toEqual([])
  })

  test("#given a per-model bench / when selecting another model / #then the sibling model still serves on the same credential", () => {
    let now = 10_000
    const pool = createHermesCredentialPool({ nowMs: () => now })
    const added = pool.addEntry({ profileId: "nous", accountRef: "env:NOUS_KEY" })
    if (!added.ok) throw new Error("add failed")
    const benched = pool.markExhausted(added.value.id, { model: "muse-a", errorCode: 429 })
    expect(benched.ok).toBe(true)
    expect(pool.peek("nous", { model: "muse-a" }).ok).toBe(false)
    expect(pool.peek("nous", { model: "muse-b" })).toMatchObject({ ok: true, value: { accountRef: "env:NOUS_KEY" } })
    now += 8 * 24 * 3600 * 1000 + 1000
    expect(pool.peek("nous", { model: "muse-a" }).ok).toBe(true)
  })

  test("#given the exhaustion TTL table / when computed / #then 401 is 300s, 429 is 3600s, sole caps at 60s, billing keeps the full bench, reset wins", () => {
    const now = 1_000_000
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 401 })).toBe(now + 300_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 429 })).toBe(now + 3_600_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 429, soleCredential: true })).toBe(now + 60_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 402, soleCredential: true })).toBe(now + 3_600_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 403, failureReason: "billing", soleCredential: true })).toBe(now + 3_600_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 429, cooldownKind: "transient", transientStrikes: 2 })).toBe(now + 120_000)
    expect(hermesExhaustedUntilMs({ nowMs: now, errorCode: 429, resetAtMs: now + 1234 })).toBe(now + 1234)
  })

  test("#given a borrowed row with token-shaped fields / when sanitized for disk / #then values become fingerprints and refs survive", () => {
    const clean = sanitizeHermesCredentialRow({ profileId: "nous", accountRef: "env:NOUS", accessToken: SECRET_VALUE, refresh_token: "another-secret-value" })
    expect(JSON.stringify(clean)).not.toContain(SECRET_VALUE)
    expect(JSON.stringify(clean)).not.toContain("another-secret-value")
    expect(clean["secretFingerprint"]).toStartWith("sha256:")
    expect(clean["accountRef"]).toBe("env:NOUS")
  })

  test("#given an injected resolver / when resolving for use / #then the value reaches only the direct caller and the row keeps the ref", async () => {
    const pool = createHermesCredentialPool({
      resolveSecret: async (ref) => (ref === "env:NOUS_KEY" ? { ok: true, value: SECRET_VALUE } : { ok: false, code: "unknown_entry", error: "no", hint: "no" }),
    })
    const added = pool.addEntry({ profileId: "nous", accountRef: "env:NOUS_KEY" })
    if (!added.ok) throw new Error("add failed")
    const resolved = await pool.resolveForUse(added.value.id)
    expect(resolved.ok && resolved.value).toBe(SECRET_VALUE)
    expect(pool.listEntries()[0]?.accountRef).toBe("env:NOUS_KEY")
    expect(JSON.stringify(pool.listEntries())).not.toContain(SECRET_VALUE)
  })
})

describe("auth flows (S2-A02..A20, W02)", () => {
  test("#given the flow roster / when looked up / #then all 11 flows exist and qwen refuses as discontinued", () => {
    expect(HERMES_AUTH_FLOW_IDS.length).toBe(11)
    const qwen = getHermesAuthFlow("qwen")
    expect(qwen.ok).toBe(false)
    if (!qwen.ok) {
      expect(qwen.code).toBe("unsupported_flow")
      expect(qwen.error).toContain("discontinued 2026-04-15")
    }
    expect(getHermesAuthFlow("nous-device").ok).toBe(true)
    expect(getHermesAuthFlow("anthropic-hermes-pkce").ok).toBe(true)
  })

  test("#given gemini / when a flow is requested / #then it refuses demanding a user-owned client via secret ref", () => {
    const lookup = getHermesAuthFlow("gemini")
    expect(lookup.ok).toBe(false)
    if (!lookup.ok) expect(lookup.code).toBe("gemini_refused")
    expect(HERMES_GEMINI_FLOW.refusal).toContain("secret ref")
    expect(HERMES_GEMINI_FLOW.supported).toBe(false)
  })

  test("#given a fake device transport + store / when a nous-device flow completes / #then only the store ref surfaces, never the token", async () => {
    // given
    const transport = {
      requestCode: async () => ({ verificationUrl: "https://portal.example/verify", userCode: "ABCD-1234" }),
      poll: async () => ({ status: "complete" as const, tokens: { accessToken: SECRET_VALUE, refreshToken: "rt-secret-value", expiresIn: 3600 } }),
    }
    let storedSecret = ""
    const tokenStore = {
      save: async (input: { tokens: { accessToken?: string } }) => {
        storedSecret = input.tokens.accessToken ?? ""
        return "keystore:hermes/nous"
      },
    }
    // when
    const started = await startHermesAuthFlow("nous-device", { transport })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const done = await advanceHermesAuthFlow(started.session, { transport, tokenStore })
    // then
    expect(done.ok).toBe(true)
    if (done.ok) expect(done.tokenRef).toBe("keystore:hermes/nous")
    expect(storedSecret).toBe(SECRET_VALUE)
    expect(JSON.stringify(done)).not.toContain(SECRET_VALUE)
    expect(JSON.stringify(done)).not.toContain("rt-secret-value")
  })

  test("#given the anon mint algebra / when failures classify / #then locked accounts never re-mint and expiry normalizes unix-ms", () => {
    expect(classifyNousAnonMintFailure(403, "account_locked").kind).toBe("dead")
    expect(classifyNousAnonMintFailure(404, "unknown_token").kind).toBe("remint")
    expect(classifyNousAnonMintFailure(401).kind).toBe("remint")
    expect(classifyNousAnonMintFailure(429).kind).toBe("wait")
    expect(nousAnonTokenExpiryMs(1000, 60)).toBe(61_000)
    expect(nousAnonTokenExpiryMs(1000, 1_800_000_000_000)).toBe(1_800_000_000_000)
  })

  test("#given the qwen flow / when started / #then no transport is ever called", async () => {
    let calls = 0
    const started = await startHermesAuthFlow("qwen", {
      transport: {
        requestCode: async () => {
          calls += 1
          return {}
        },
      },
    })
    expect(started.ok).toBe(false)
    expect(calls).toBe(0)
  })
})

describe("wire adapters (S2-W01..W11)", () => {
  test("#given a signed thinking block / when round-tripped through the wire / #then signature and text survive byte-identical and unsigned blocks strip", () => {
    // given
    const signed = { type: "thinking", thinking: "careful reasoning", signature: "sig-abc" }
    const unsigned = { type: "thinking", thinking: "unverifiable" }
    const redacted = { type: "redacted_thinking", data: "opaque-blob" }
    const text = { type: "text", text: "answer" }
    // when
    const requestSide = toAnthropicWireBlocks([signed, unsigned, redacted, text])
    const responseSide = fromAnthropicWireBlocks(requestSide.blocks)
    // then
    expect(requestSide.strippedUnsigned).toBe(1)
    expect(responseSide).toContainEqual(signed)
    expect(responseSide).toContainEqual(redacted)
    expect(responseSide).toContainEqual(text)
    expect(JSON.stringify(responseSide)).not.toContain("unverifiable")
  })

  test("#given a signature-rejected fingerprint / when converting / #then only that block is suppressed and canonical history is untouched", () => {
    const history = [
      { type: "thinking", thinking: "rejected one", signature: "sig-bad" },
      { type: "thinking", thinking: "good one", signature: "sig-good" },
    ]
    const fingerprint = thinkingBlockFingerprint(history[0])
    expect(fingerprint).toBeDefined()
    const converted = toAnthropicWireBlocks(history, { suppress: new Set(fingerprint !== undefined ? [fingerprint] : []) })
    expect(converted.suppressed).toBe(1)
    expect(converted.blocks).toEqual([{ type: "thinking", thinking: "good one", signature: "sig-good" }])
    expect(history).toEqual([
      { type: "thinking", thinking: "rejected one", signature: "sig-bad" },
      { type: "thinking", thinking: "good one", signature: "sig-good" },
    ])
  })

  test("#given thinking retention / when models are classified / #then opus 4.5+ keeps and older strips", () => {
    expect(thinkingRetentionForModel("claude-opus-4-5")).toBe("keep")
    expect(thinkingRetentionForModel("claude-opus-4-1")).toBe("strip")
    expect(thinkingRetentionForModel("claude-sonnet-4-6")).toBe("keep")
    expect(thinkingRetentionForModel("some-unknown-model")).toBe("keep")
  })

  test("#given a credentials file path / when offered as an API key / #then every adapter chain refuses it", () => {
    for (const candidate of ["/home/user/.config/gcloud/application_default_credentials.json", "file:/tmp/sa.json", "~/creds.json", "C:\\keys\\service-account.json"]) {
      const verdict = refuseCredentialFileAsApiKey(candidate)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.error).not.toContain(candidate)
    }
    expect(refuseCredentialFileAsApiKey("sk-ant-api03-key").ok).toBe(true)
  })

  test("#given credential chain presence flags / when resolved / #then bedrock env wins, IMDS is the floor, and vertex env paths win over ADC", () => {
    expect(resolveBedrockCredentialChain({ envPresent: true, profilePresent: true }).source).toBe("env")
    expect(resolveBedrockCredentialChain({ instanceMetadataPresent: true }).source).toBe("instance-metadata")
    expect(resolveBedrockCredentialChain({}).source).toBe("none")
    expect(resolveVertexCredentialChain({ vertexCredentialsPresent: true, adcPresent: true }).source).toBe("vertex-credentials-env")
    expect(resolveVertexCredentialChain({ adcPresent: true }).source).toBe("adc")
  })
})

describe("auxiliary router (S2-X01..X12)", () => {
  test("#given a pinned task route / when resolving / #then the pinned unit wins whole and never inherits the main key", () => {
    const resolution = resolveHermesAuxTask("vision", {
      main: { profileId: "nous", model: "main-model", credentialRef: "env:MAIN_KEY" },
      auxiliary: {
        vision: { provider: "custom", model: "local-vl", credentialRef: "env:VL_KEY", inherit_from: "title", timeout: 30 },
        title: { timeout: 12 },
      },
    })
    expect(resolution.pinned).toMatchObject({ profileId: "custom", model: "local-vl", credentialRef: "env:VL_KEY" })
    expect(resolution.pinned?.credentialRef).not.toBe("env:MAIN_KEY")
    expect(resolution.policy.timeout).toBe(30)
  })

  test("#given auto routing / when resolving / #then the documented chain order appears and backoff caps provider waits at 5s", () => {
    const resolution = resolveHermesAuxTask("title", { main: { profileId: "anthropic", model: "claude-x" } })
    expect(resolution.candidates.map((c) => c.profileId)).toEqual(["anthropic", "openrouter", "nous", "custom"])
    expect(planHermesAuxBackoff({ attempt: 0, retryAfterMs: 60_000, rng: () => 0.5 }).action).toBe("rotate")
    expect(planHermesAuxBackoff({ attempt: 1, rng: () => 0.5 }).action).toBe("rotate")
    const retry = planHermesAuxBackoff({ attempt: 0, rng: () => 0 })
    expect(retry.action).toBe("retry-same")
    expect(retry.waitMs).toBe(500)
  })

  test("#given a failing first candidate / when running the ladder / #then the next candidate serves and the parameter repair drops the rejected param", async () => {
    const router = createHermesAuxRouter({ nowMs: () => 1000, rng: () => 0 })
    let calls = 0
    const outcome = await router.runWithFallback({
      task: "title",
      config: { main: { profileId: "nous", model: "m1" } },
      params: { temperature: 0.5, max_tokens: 100 },
      call: async ({ route, params }) => {
        calls += 1
        if (route.profileId === "nous") return { ok: false, errorClass: "parameter_rejected", rejectedParameter: "temperature" }
        return { ok: true, value: `served-by-${route.profileId}:${"temperature" in params ? "has-temp" : "no-temp"}` }
      },
    })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.value).toContain("no-temp")
    expect(calls).toBeGreaterThanOrEqual(2)
  })

  test("#given a bare llamacpp alias / when the probe reports serving vs absent / #then serving resolves locally and absent never falls to cloud", async () => {
    const serving = await detectHermesManagedLocal("llamacpp", { probe: async () => ({ available: true }) })
    expect(serving).toMatchObject({ kind: "llamacpp", available: true, credentialRef: "none-local" })
    const absent = await detectHermesManagedLocal("llamacpp", { probe: async () => ({ available: false }) })
    expect(absent.available).toBe(false)
  })
})

describe("model catalog tiers (S2-C09/C10)", () => {
  const fixture = {
    openai: {
      name: "OpenAI",
      env: ["OPENAI_API_KEY"],
      models: {
        "gpt-test": {
          name: "GPT Test",
          family: "gpt",
          reasoning: true,
          tool_call: true,
          limit: { context: 128000, output: 4096 },
          cost: { input: "2", output: 8, cache_read: 0.5, cache_write: 2.5 },
        },
        broken: "not-an-object",
      },
    },
    anthropic: { models: { "claude-test": { limit: { context: 200000 } } } },
  }

  test("#given a models.dev fixture / when parsed / #then metadata normalizes, prices coerce, and malformed models are counted not fatal", () => {
    const parsed = parseHermesModelCatalog(fixture)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.catalog.providers["openai"]?.models["gpt-test"]?.costPer1M).toEqual({ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2.5 })
    expect(parsed.catalog.providers["openai"]?.models["gpt-test"]?.contextWindow).toBe(128000)
    expect(parsed.catalog.modelCount).toBe(2)
    expect(parsed.catalog.skippedModels).toBe(1)
    expect(parseHermesModelCatalog("not json").ok).toBe(false)
    expect(parseHermesModelCatalog({}).ok).toBe(false)
  })

  test("#given a corrupt cache file / when loading with fallback / #then the fallback serves and the corrupt file quarantines instead of serving {}", async () => {
    // given
    const dataDir = tempDir()
    const good = parseHermesModelCatalog(fixture)
    if (!good.ok) throw new Error("fixture parse failed")
    saveHermesModelCatalog(dataDir, good.catalog)
    expect(loadHermesModelCatalog(dataDir).ok).toBe(true)
    writeFileSync(join(dataDir, "hermes", "model-catalog.json"), "{corrupt json")
    // when
    const loaded = loadHermesModelCatalog(dataDir)
    const synced = await syncHermesModelCatalog({ dataDir, fallbackCatalog: good.catalog })
    const quarantined = quarantineCorruptHermesModelCatalog(dataDir, 42)
    // then
    expect(loaded.ok).toBe(false)
    expect(synced.ok && synced.source).toBe("fallback")
    expect(quarantined).toContain("model-catalog.json.corrupt-42")
    expect(existsSync(join(dataDir, "hermes", "model-catalog.json"))).toBe(false)
  })

  test("#given no network allowed / when syncing / #then the fetcher is never called and the cache serves", async () => {
    const dataDir = tempDir()
    const good = parseHermesModelCatalog(fixture)
    if (!good.ok) throw new Error("fixture parse failed")
    saveHermesModelCatalog(dataDir, good.catalog)
    let fetches = 0
    const synced = await syncHermesModelCatalog({
      dataDir,
      allowNetwork: false,
      fetcher: async () => {
        fetches += 1
        return fixture
      },
    })
    expect(fetches).toBe(0)
    expect(synced.ok && synced.source).toBe("cache")
  })
})

describe("usage and billing (S2-R07/R08/R10/R17)", () => {
  test("#given anthropic and chat usage shapes / when normalized and priced / #then cache-write 1h prices at 2x and included usage is not invoiced", () => {
    const parsed = parseHermesModelCatalog({
      nous: { models: { "muse-x": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
    })
    if (!parsed.ok) throw new Error("parse failed")
    const anthropicShape = normalizeHermesUsageRecord(
      {
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
        },
      },
      { profileId: "nous", modelId: "muse-x", accountRef: "env:NOUS" },
    )
    const priced = priceHermesUsage(anthropicShape, parsed.catalog)
    const expected =
      (1000n * 3_000_000n) / 1_000_000n +
      (500n * 15_000_000n) / 1_000_000n +
      (200n * 300_000n) / 1_000_000n +
      (100n * 3_750_000n) / 1_000_000n +
      (200n * 7_500_000n) / 1_000_000n
    expect(priced.costMicros).toBe(expected)
    const included = priceHermesUsage(anthropicShape, parsed.catalog, { included: true })
    const aggregate = aggregateHermesUsage([priced, included])
    expect(aggregate[0]?.costMicros).toBe(expected * 2n)
    expect(aggregate[0]?.invoicedMicros).toBe(expected)
    expect(formatHermesUsd(5n)).toBe("<$0.01")
    expect(formatHermesUsd(1_500_000n)).toBe("$1.50")
  })

  test("#given nous billing metadata and the rate guard / when exercised / #then links resolve only with a base and upgrades clear the guard", () => {
    expect(hermesBillingLinkFor("nous", { portalBaseUrl: "https://portal.example.com" }).url).toBe("https://portal.example.com/billing")
    expect(hermesBillingLinkFor("nous").url).toBeUndefined()
    const guarded = nousRateGuardAfter429({}, { resetAtMs: 9999, nowMs: 1000 })
    expect(nousRateGuardAllows(guarded, 5000)).toBe(false)
    expect(nousRateGuardAllows(guarded, 10_000)).toBe(true)
  })
})

describe("loopback auth callback (S2-A03/A05/A13/A14)", () => {
  test("#given a pending grant / when the callback lands once / #then the grant delivers in-process only, and a replay refuses", async () => {
    // given
    const store = createHermesAuthGrantStore({ nowMs: () => 1000, randomState: () => "nonce-state-1" })
    const begun = store.begin({ flowId: "codex-browser-pkce", profileId: "openai-codex", verifier: "verifier-secret" })
    const delivered: string[] = []
    // when
    const first = await handleHermesAuthCallbackRoute(`/hermes/auth/callback?state=${begun.state}&code=code-123`, "GET", {
      store,
      onGrant: (grant) => {
        delivered.push(grant.code)
      },
    })
    const replay = await handleHermesAuthCallbackRoute(`/hermes/auth/callback?state=${begun.state}&code=code-123`, "GET", { store })
    // then
    expect(first?.status).toBe(200)
    expect(JSON.stringify(first?.body)).not.toContain("code-123")
    expect(JSON.stringify(first?.body)).not.toContain("verifier-secret")
    expect(delivered).toEqual(["code-123"])
    expect(replay?.status).toBe(409)
  })

  test("#given an expired grant and an access_denied / when callbacks land / #then expiry refuses and denial cancels neutrally without spending", async () => {
    let now = 1000
    const store = createHermesAuthGrantStore({ nowMs: () => now, ttlMs: 100 })
    const begun = store.begin({ flowId: "openrouter-pkce", profileId: "openrouter", verifier: "v1", state: "st-expiry" })
    now = 5000
    const expired = await handleHermesAuthCallbackRoute(`/hermes/auth/openrouter/${begun.state}?code=c1`, "GET", { store })
    expect(expired?.status).toBe(410)

    const store2 = createHermesAuthGrantStore({ nowMs: () => 1000 })
    store2.begin({ flowId: "nous-device", profileId: "nous", verifier: "v2", state: "st-denied" })
    const denied = await handleHermesAuthCallbackRoute("/hermes/auth/callback?state=st-denied&error=access_denied", "GET", { store: store2 })
    expect(denied?.status).toBe(200)
    expect(denied?.body).toMatchObject({ ok: false, cancelled: true })
    expect(store2.pendingCount()).toBe(1)
  })
})

describe("hermes auth CLI (verbs, ref-only writes)", () => {
  test("#given a literal secret in argv / when any verb runs / #then it refuses without echoing the value", async () => {
    const outcome = await runHermesAuthCli({ dataDir: tempDir() }, ["login", "openai-api", SECRET_VALUE])
    expect(outcome.code).toBe(1)
    expect(outcome.text).not.toContain(SECRET_VALUE)
  })

  test("#given no TTY prompter / when an api-key login runs / #then it refuses with guidance instead of reading a value", async () => {
    const outcome = await runHermesAuthCli({ dataDir: tempDir(), env: {} }, ["login", "deepseek"])
    expect(outcome.code).toBe(1)
    expect(outcome.text).toContain("TTY")
  })

  test("#given a TTY prompter + token store / when login runs / #then the secret lands behind a ref and is never printed", async () => {
    let savedSecret = ""
    const outcome = await runHermesAuthCli(
      {
        dataDir: tempDir(),
        env: {},
        prompter: { promptSecret: async () => SECRET_VALUE, isTTY: true },
        tokenStore: {
          save: async ({ secret }) => {
            savedSecret = secret
            return "keystore:hermes/deepseek"
          },
        },
      },
      ["login", "deepseek"],
    )
    expect(outcome.code).toBe(0)
    expect(savedSecret).toBe(SECRET_VALUE)
    expect(outcome.text).not.toContain(SECRET_VALUE)
    expect(outcome.config?.["model"]).toMatchObject({ credentialRef: "keystore:hermes/deepseek" })
  })

  test("#given qwen and gemini logins / when invoked / #then both refuse honestly before any transport", async () => {
    const qwen = await runHermesAuthCli({ dataDir: tempDir(), env: {} }, ["login", "qwen-oauth"])
    expect(qwen.code).toBe(1)
    expect(qwen.text).toContain("discontinued")
    const gemini = await runHermesAuthCli({ dataDir: tempDir(), env: {} }, ["login", "gemini"])
    expect(gemini.code).toBe(1)
    expect(gemini.text).toContain("secret ref")
  })

  test("#given model/fallback writes / when a literal credential is offered / #then it refuses; refs and profile entries fold cleanly", () => {
    const literal = withHermesModelConfig({}, { profileId: "deepseek", credentialRef: SECRET_VALUE })
    expect(literal.ok).toBe(false)
    const refWrite = withHermesModelConfig({}, { profileId: "deepseek", modelId: "deepseek-v4-pro", credentialRef: "env:DEEPSEEK_API_KEY" })
    expect(refWrite.ok && refWrite.block["model"]).toMatchObject({ provider: "deepseek", default: "deepseek-v4-pro", credentialRef: "env:DEEPSEEK_API_KEY" })
    const fallback = withHermesFallbackConfig({}, ["nous/muse-x", "anthropic"])
    expect(fallback.ok && fallback.block["fallback_providers"]).toEqual([{ provider: "nous", model: "muse-x" }, { provider: "anthropic" }])
    expect(withHermesFallbackConfig({}, ["no-such-profile/x"]).ok).toBe(false)
  })

  test("#given env-configured credentials / when auth status runs / #then only ref names print", async () => {
    const outcome = await runHermesAuthCli({ dataDir: tempDir(), env: { DEEPSEEK_API_KEY: SECRET_VALUE } }, ["auth", "status", "deepseek"])
    expect(outcome.code).toBe(0)
    expect(outcome.text).toContain("env:DEEPSEEK_API_KEY")
    expect(outcome.text).not.toContain(SECRET_VALUE)
  })
})
