import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { anthropicSubscriptionFindings } from "../bin/lib/anthropic-subscription-doctor.js"
import type { DiagnosticsCalls, RunPorts } from "../bin/lib/diagnostics-contract"
import { asInstall, createInstall, importInstalled } from "./doctor-golden.test-support"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const NOW = Date.parse("2026-12-05T12:00:00.000Z")
const CANARY = "sk-ant-oat01-canary7f3a9c"

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-anthropic-subscription-doctor-"))
  roots.push(dir)
  return dir
}

function writeAuth(dir: string, entries: Record<string, unknown>): void {
  writeFileSync(join(dir, "auth.json"), JSON.stringify(entries))
}

function writeSettings(dir: string, settings: Record<string, unknown>): void {
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings))
}

function cliSlot(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  // The engine serves a claude-cli slot only when its dirId is 32 lowercase hex characters (isServableAccountSlot).
  const dirId = Buffer.from(name).toString("hex").padEnd(32, "0").slice(0, 32)
  return { name, source: "login", store: "claude-cli", dirId, ...extra }
}

function check(dir: string, env: Record<string, string> = {}) {
  return anthropicSubscriptionFindings({ env: { OMO_CODING_AGENT_DIR: dir, ...env }, now: () => NOW })
}

describe("anthropicSubscriptionFindings", () => {
  test("#given the provider was never used #when doctor runs #then the section stays silent", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, { openai: { type: "api_key", key: "x" } })

    // when / then
    expect(check(dir)).toEqual([])
  })

  test("#given only token slots from the retired sign-in #when doctor runs #then it names them and the missing usable account", () => {
    // given: a pre-#4436 login whose token slots the engine no longer lists, under the legacy provider key
    const dir = agentDir()
    writeAuth(dir, {
      "claude-sdk-oauth": { type: "oauth", accounts: [{ name: "main", access: CANARY, refresh: CANARY, expires: 1 }] },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.check, entry.level, entry.details?.state])).toEqual([
      ["anthropic-subscription", "warn", "retired_sign_in"],
      ["anthropic-subscription", "fail", "no_account"],
    ])
  })

  test("#given the ambient lane is opted in with no account #when doctor runs #then it reports the host CLI login dependency", () => {
    // given
    const dir = agentDir()
    writeSettings(dir, { anthropicSubscriptionProvider: { enabled: true } })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.lane])).toEqual([
      ["notice", "ambient", "ambient"],
    ])
  })

  test("#given a stored account without a name and no pinned lane #when doctor runs #then it reports that every turn is refused", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, { "anthropic-subscription": { type: "oauth", accounts: [{ store: "claude-cli", dirId: "a" }] } })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.unnamed])).toEqual([
      ["fail", "unnamed_account", 1],
    ])
  })

  test("#given a managed lane pinned by the environment with no account #when doctor runs #then every turn is reported failing", () => {
    // given
    const dir = agentDir()

    // when
    const findings = check(dir, { SENPI_CLAUDE_SDK_OAUTH_TOKEN_INJECTION: "oauth-slots" })

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.lane])).toEqual([
      ["fail", "no_account", "oauth-slots"],
    ])
  })

  test("#given every account needs a new sign-in #when doctor runs #then it fails with the count", () => {
    // given: one CLI account whose own probe found it signed out, one env token the engine rejected
    const dir = agentDir()
    const blockedAt = NOW - 1_000
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [cliSlot("work", { signInRequired: "login_expired", blockReason: "auth_error", blockedAt })],
        slotState: { env: { blockReason: "auth_error", blockedUntil: NOW + 60_000, blockedAt } },
      },
    })

    // when
    const findings = check(dir, { CLAUDE_CODE_OAUTH_TOKEN: CANARY })

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.signInRequired])).toEqual([
      ["fail", "sign_in_required", 2],
    ])
  })

  test("#given an auth block no Claude CLI verdict backs #when doctor runs #then the account counts as ready, as the engine reads it", () => {
    // given: an older engine stamped auth_error on a CLI slot without contacting Claude (senpi#5623)
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [cliSlot("work", { blockReason: "auth_error", blockedUntil: NOW + 60_000, blockedAt: NOW - 1 })],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.ready, entry.details?.accounts])).toEqual([
      ["ok", 1, 1],
    ])
  })

  test("#given every account is rate-limited #when doctor runs #then it warns until the soonest reset instead of failing", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [
          cliSlot("a", { blockReason: "rate_limit", blockedUntil: NOW + 120_000 }),
          cliSlot("b", { blockReason: "rate_limit", blockedUntil: NOW + 60_000 }),
        ],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.until])).toEqual([
      ["warn", "all_blocked", new Date(NOW + 60_000).toISOString()],
    ])
  })

  test("#given a mixed pool #when doctor runs #then it passes and discloses the accounts that cannot serve", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [
          cliSlot("a"),
          cliSlot("b", { signInRequired: "legacy_sign_in_retired" }),
          cliSlot("c", { blockReason: "rate_limit", blockedUntil: NOW + 60_000 }),
        ],
      },
    })

    // when
    const findings = check(dir, { CLAUDE_CODE_OAUTH_TOKEN_2: CANARY })

    // then
    expect(findings.map((entry) => [entry.level, entry.details])).toEqual([
      ["ok", { state: "ready", lane: "oauth-slots", accounts: 4, ready: 2, signInRequired: 1, blocked: 1 }],
    ])
  })

  test("#given stored accounts whose dirId is missing or malformed #when doctor runs #then they need a new sign-in, as the engine refuses them", () => {
    // given: neither slot names an account dir the engine can prepare (omo#12228), so it never serves them
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [
          { name: "missing", source: "login", store: "claude-cli" },
          cliSlot("malformed", { dirId: "ABCDEF0123456789ABCDEF0123456789" }),
        ],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.signInRequired])).toEqual([
      ["fail", "sign_in_required", 2],
    ])
  })

  test("#given a mixed pool with an unusable dirId #when doctor runs #then that slot does not count as ready", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [cliSlot("a"), cliSlot("short", { dirId: "abc" }), { name: "none", store: "claude-cli" }],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details])).toEqual([
      ["ok", { state: "ready", lane: "oauth-slots", accounts: 3, ready: 1, signInRequired: 2, blocked: 0 }],
    ])
  })

  const envAuthBlocks: [string, Record<string, number>, [string, string]][] = [
    ["a future deadline", { blockedUntil: NOW + 60_000 }, ["fail", "sign_in_required"]],
    ["an elapsed deadline", { blockedUntil: NOW - 1 }, ["ok", "ready"]],
    ["no deadline", {}, ["ok", "ready"]],
  ]
  for (const [label, block, expected] of envAuthBlocks) {
    test(`#given an environment token whose auth block has ${label} #when doctor runs #then it reads the slot as the engine's clearExpiredBlocks does`, () => {
      // given: the engine clears an auth block with no deadline or a passed one and re-probes the token
      const dir = agentDir()
      writeAuth(dir, {
        "anthropic-subscription": {
          type: "oauth",
          accounts: [],
          slotState: { env: { blockReason: "auth_error", blockedAt: NOW - 120_000, ...block } },
        },
      })

      // when
      const findings = check(dir, { CLAUDE_CODE_OAUTH_TOKEN: CANARY })

      // then
      expect(findings.map((entry) => [entry.level, entry.details?.state])).toEqual([expected])
    })
  }

  test("#given a stored sign-in-required account whose block has elapsed #when doctor runs #then it still needs a new sign-in", () => {
    // given: clearExpiredBlocks drops the block but never signInRequired
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [
          cliSlot("work", { signInRequired: "login_expired", blockReason: "auth_error", blockedUntil: NOW - 1 }),
        ],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state])).toEqual([["fail", "sign_in_required"]])
  })

  test("#given a sign-in-required account with an earlier re-probe than a rate limit #when doctor runs #then it names the rate limit's reset", () => {
    // given
    const dir = agentDir()
    writeAuth(dir, {
      "anthropic-subscription": {
        type: "oauth",
        accounts: [
          cliSlot("expired", {
            signInRequired: "login_expired",
            blockReason: "auth_error",
            blockedUntil: NOW + 60_000,
          }),
          cliSlot("limited", { blockReason: "rate_limit", blockedUntil: NOW + 3_600_000 }),
        ],
      },
    })

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state, entry.details?.until])).toEqual([
      ["warn", "all_blocked", new Date(NOW + 3_600_000).toISOString()],
    ])
  })

  test("#given an unreadable auth.json #when doctor runs #then it warns without guessing the lane", () => {
    // given
    const dir = agentDir()
    writeFileSync(join(dir, "auth.json"), "{ not json")

    // when
    const findings = check(dir)

    // then
    expect(findings.map((entry) => [entry.level, entry.details?.state])).toEqual([["warn", "auth_unreadable"]])
  })
})

test("#given a subscription credential and token planted with a canary #when diagnostics.run answers #then the section reports and no field carries the secret", async () => {
  // Security contract: the section reads the auth slots and the CLAUDE_CODE_OAUTH_TOKEN* environment, and must report
  // their state without any token value reaching a finding.
  const install = createInstall(roots)
  mkdirSync(install.agentDir, { recursive: true })
  writeAuth(install.agentDir, {
    "anthropic-subscription": {
      type: "oauth",
      access: CANARY,
      refresh: CANARY,
      accounts: [
        { name: "legacy", access: CANARY, refresh: CANARY, expires: 1 },
        cliSlot("work", { displayName: CANARY, profile: { email: CANARY, checkedAt: 1 } }),
      ],
    },
  })
  const ports: RunPorts = {
    inventory: { harnesses: [] },
    env: {
      PATH: install.emptyBin,
      HOME: install.home,
      OMO_MEMORY_HOME: install.memory,
      CLAUDE_CODE_OAUTH_TOKEN: CANARY,
      CLAUDE_CODE_OAUTH_TOKEN_3: CANARY,
    },
    homeDir: install.home,
    fetchDistTags: () => null,
    list: () => [],
    keychainHelper: () => [],
    daemon: () => [],
    configDiagnostics: async () => [],
    reflectionLock: async () => [],
    memoryRuntime: async () => [],
    computerUse: async () => [],
    categoryCoverage: async () => [],
  }
  const core = await importInstalled<DiagnosticsCalls>(install, "bin/lib/diagnostics.js")

  const result = await asInstall(install, () => core.run({}, ports))

  if (result.kind !== "ok") throw new Error(`diagnostics.run refused: ${result.error.message}`)
  const section = result.value.findings.filter((entry) => entry.check === "anthropic-subscription")
  expect(section.map((entry) => entry.details?.state)).toEqual(["retired_sign_in", "ready"])
  expect(result.value.failed).toBe(false)
  expect(JSON.stringify(result)).not.toContain(CANARY)
})
