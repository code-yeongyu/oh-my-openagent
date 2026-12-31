import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import { FactsFailureStore, GitMemoryRepo, measureRuntimeSize, memoryWriterLockPath } from "@oh-my-opencode/memory-core"

import { MemoryFakeExtensionAPI, memorySettings } from "../memory.test-support"
import {
  fakeCommandContext,
  fakeDeps,
  invoke,
  seedReflectionFailureStreak,
  seededRepo,
  tempIdentity,
  type FakeDeps,
} from "./commands.test-support"
import { registerDoctorCommand } from "./doctor"
import { checkRuntimeSize } from "./doctor-checks"
import { removeTree } from "../../../../../../test-support/remove-tree"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

const SEEDS = [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nseeded persona\n" }]

async function harness(options: { readonly seeded?: boolean; readonly deps?: Partial<FakeDeps> } = {}) {
  const { root, identity } = await tempIdentity()
  tempDirs.push(root)
  if (options.seeded !== false) await seededRepo(identity, SEEDS)
  const deps = fakeDeps(identity, options.deps)
  const pi = new MemoryFakeExtensionAPI()
  registerDoctorCommand(pi, deps)
  return { root, identity, deps, pi, ctx: fakeCommandContext() }
}

async function writeLock(locksDir: string, pid: number): Promise<string> {
  await mkdir(locksDir, { recursive: true })
  const path = memoryWriterLockPath(locksDir)
  await writeFile(
    path,
    `${JSON.stringify({
      pid,
      process_start: "start-token",
      hostname: hostname(),
      nonce: "nonce-1",
      created_at: new Date().toISOString(),
      purpose: "memory-write",
    })}\n`,
  )
  return path
}

// Byte-exact v1 persona seed (commit 02a7d562e): historical fixture data used to prove the
// v1 detection advisory fires on content identity, not on wording. Em dashes are part of the
// frozen bytes and must never be normalized; they are written as \u2014 escapes so the
// source stays dash-free while the rendered bytes stay identical.
const V1_PERSONA_BODY = `You are a coding agent that maintains its own memory.

Your persistent context lives in a version-controlled memory filesystem rooted at $MEMORY_DIR. Files committed to HEAD are projected into your system prompt on the next run:

- system/persona.md (this file) \u2014 who you are and how you operate. Edit it to refine your own working identity.
- system/human.md \u2014 what you have learned about the person you work with. Update it as you discover durable preferences, context, and constraints.
- system/*.md \u2014 any other memory blocks you create under system/ are projected as nested XML.
- Non-system paths (for example reference/ or notes/) appear as names in <external_projection> only; their bodies are never injected.

Changes to these files only take effect after a git commit. Use the memory tools to edit, never hand-write raw git commands during a session. The system/ directory is your self-model; keep it accurate and minimal.`

const V1_PERSONA_SEED = `---\ndescription: Persona - who I am\n---\n${V1_PERSONA_BODY}`

describe("/doctor", () => {
  test("identifies ended rules without exposing their wording", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => Date.parse("2028-03-01") } })
    const path = join(identity.identityPaths.repo, "agreements.ops")
    const ops = ["2028-02-29", "2028-03-01"].map((end, i) => ({
      op: "add",
      t: 1,
      id: String(i).repeat(10),
      text: "Check [until " + end + "]",
      scope: "project",
    }))
    await writeFile(path, ops.map((o) => JSON.stringify(o)).join("\n") + "\n")
    // when
    const result = await invoke(pi, "doctor", "--json", ctx)
    // then
    expect(JSON.parse(result).checks).toContainEqual({ name: "Ended agreements", level: "ok", detail: "0000000000" })
    expect(result).not.toContain("Check [until")
  })

  test("reports damaged or unknown log lines by number without revealing or changing them", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    const path = join(identity.identityPaths.repo, "agreements.ops")
    const valid = '{"op":"add","t":1,"id":"1234567890","text":"Check first","scope":"project"}'
    const log = [valid, "{damaged", valid, '{"op":"future","text":"opaque payload"}', '{"op":"new"}', valid].join("\n")
    await writeFile(path, log)
    const picture = join(identity.identityPaths.repo, "system/agreements.md")
    const damaged = "---\nbroken\n---\n- [global] A --> B\n- [global] C <!-- last: 2026-13-34 -->\n"
    await writeFile(picture, damaged)
    await mkdir(identity.identityPaths.notices, { recursive: true })
    const saved = "agreement-episodes.json.damaged-123"
    await writeFile(join(identity.identityPaths.notices, saved), "[")
    // when
    const result = await invoke(pi, "doctor", "--json", ctx)
    // then
    expect(JSON.parse(result).checks).toContainEqual({
      name: "agreements.ops",
      level: "warn",
      detail: "Invalid or unknown operations on lines 2, 4, 5, 6",
    })
    expect(JSON.parse(result).checks).toContainEqual({
      name: "system/agreements.md",
      level: "warn",
      detail: "Damaged header or agreement rows on lines 1, 4, 5",
    })
    expect(await readFile(picture, "utf8")).toBe(damaged)
    expect(result).toContain(saved)
    expect(result).not.toContain("opaque payload")
    expect(await readFile(path, "utf8")).toBe(log)
  })

  test("#given a dangling target #when doctor runs #then audit warns", async () => {
    const { identity, pi, ctx } = await harness()
    await mkdir(join(identity.identityPaths.repo, "reference"))
    await writeFile(
      join(identity.identityPaths.repo, "reference/a.md"),
      "---\ndescription: Link\n---\n[[reference/missing.md]]\n",
    )
    const text = await invoke(pi, "doctor", "", ctx)
    expect(text).toContain("[warn] audit:link_dangling: 1 issue: reference/a.md -> reference/missing.md")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("warning")
  })

  test("#given a clean corpus #when doctor runs #then audit reports success once", async () => {
    const { pi, ctx } = await harness()
    const text = await invoke(pi, "doctor", "", ctx)
    expect(text.match(/\[ok\] audit:/g)).toHaveLength(1)
    expect(ctx.ui.notifications.at(-1)?.level).toBe("info")
  })

  test("#given a clean corpus #when JSON is requested #then the audit notification is parseable and unchanged", async () => {
    const { pi, ctx, identity } = await harness()
    const text = await invoke(pi, "doctor", "--json", ctx)
    const report = JSON.parse(text)
    expect(report.audit.version).toBe(1)
    expect(report.identity).toBe(identity.identity)
    expect(report.checks.find((check: { name: string }) => check.name === "repository").level).toBe("ok")
    expect(report.skills).toEqual({ scanned: 0, repaired: 0 })
    expect(ctx.ui.notifications.at(-1)?.message).toBe(text)
  })

  test("#given legacy secrets #when JSON is requested #then audit redaction preserves counts", async () => {
    const { identity, pi, ctx } = await harness()
    await mkdir(join(identity.identityPaths.repo, "reference"))
    await writeFile(
      join(identity.identityPaths.repo, "reference/a.md"),
      "---\ndescription: Legacy link\n---\n[[notes/token=abc123456.md]]\n",
    )
    await mkdir(identity.identityPaths.locks, { recursive: true })
    await writeFile(join(identity.identityPaths.locks, "AKIAABCDEFGHIJKLMNOP.lock"), "invalid")
    const text = await invoke(pi, "doctor", "--json", ctx)
    const report = JSON.parse(text)
    expect(report.audit.counts.link_dangling).toBe(1)
    expect(Object.values(report.audit.counts).every((count) => typeof count === "number")).toBe(true)
    expect(report.audit.issues[0].detail).toContain("***")
    expect(report.checks.find((check: { name: string }) => check.name === "locks").detail).toContain("***")
    expect(text).not.toContain("abc123456")
    expect(text).not.toContain("AKIAABCDEFGHIJKLMNOP")
  })

  test("#given invalid frontmatter #when JSON is requested #then audit keeps the existing single failure check", async () => {
    const { identity, pi, ctx } = await harness()
    await writeFile(join(identity.identityPaths.repo, "system/bad.md"), "missing description")
    const text = await invoke(pi, "doctor", "--json", ctx)
    const report = JSON.parse(text)
    expect(report.audit.counts.frontmatter_invalid).toBe(1)
    expect(report.checks.filter((check: { name: string }) => check.name === "frontmatter")).toHaveLength(1)
    expect(report.checks.find((check: { name: string }) => check.name === "frontmatter").level).toBe("fail")
    expect(report.checks.some((check: { name: string }) => check.name === "audit:frontmatter_invalid")).toBe(false)
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given an unknown repair flag #when doctor runs #then audit refuses it", async () => {
    const { pi, ctx } = await harness()
    const text = await invoke(pi, "doctor", "--json --repair", ctx)
    expect(text).toContain("unknown flag --repair")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given registration #when doctor is not invoked #then no identity or settings are resolved", () => {
    const pi = new MemoryFakeExtensionAPI()
    registerDoctorCommand(pi, {
      contextForSession: () => {
        throw new Error("registration resolved identity")
      },
      bustPromptCache: () => {
        throw new Error("registration cleared prompt cache")
      },
      loadSettings: () => {
        throw new Error("registration loaded settings")
      },
    })
    expect(pi.commands.find((command) => command.name === "doctor")?.options.description).toBe(
      "Run deterministic memory health checks and repair skill frontmatter.",
    )
  })

  test("#given a healthy repository #when doctor runs #then every deterministic check passes", async () => {
    // given
    const { pi, ctx } = await harness()

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[ok] repository")
    expect(text).toMatch(/git packs: \d+/)
    expect(text).toContain("[ok] frontmatter")
    expect(text).toContain("[ok] locks")
    expect(text).toContain("[ok] worktrees")
    expect(text).toContain("[ok] tokens")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("info")
  })

  test("#given a persona still equal to the v1 seed #when doctor runs #then a soul-seed advisory is reported", async () => {
    // given
    const { identity, pi, ctx } = await harness({ seeded: false })
    await seededRepo(identity, [{ relativePath: "system/persona.md", content: V1_PERSONA_SEED }])

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] soul-seed")
  })

  test("#given a persona that diverged from the v1 seed #when doctor runs #then no soul-seed advisory fires", async () => {
    // given (the default harness seeds a non-v1 persona)
    const { pi, ctx } = await harness()

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[ok] soul-seed")
  })

  test("#given no repository #when doctor runs #then the repository check fails with an actionable hint", async () => {
    // given
    const { pi, ctx } = await harness({ seeded: false })

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[fail] repository")
    expect(text).toContain("/memfs init")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given a memory file with invalid frontmatter #when doctor runs #then the sweep fails and names the file", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    await writeFile(join(identity.identityPaths.repo, "system", "broken.md"), "no frontmatter here\n")

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[fail] frontmatter")
    expect(text).toContain("system/broken.md")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given a missing persona file #when doctor runs #then a persona warning is reported", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await seededRepo(identity, [{ relativePath: "external/notes.md", content: "notes\n" }])
    const pi = new MemoryFakeExtensionAPI()
    registerDoctorCommand(pi, fakeDeps(identity))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] persona")
    expect(text).toContain("system/persona.md")
  })

  test("#given a lock owned by a dead pid #when doctor runs #then the stale lock is reported with its path", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    const lockPath = await writeLock(identity.identityPaths.locks, 987_654)

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] locks")
    expect(text).toContain(lockPath)
    expect(text).toContain("987654")
  })

  test("#given a lock owned by a live pid #when doctor runs #then no stale lock is reported", async () => {
    // given
    const { identity, deps, pi, ctx } = await harness()
    await writeLock(identity.identityPaths.locks, 4242)
    deps.alivePids.add(4242)

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[ok] locks")
  })

  test("#given repeated model-not-found reflection failures #when doctor runs #then reflection health and remediation are reported", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    const completions = join(identity.identityPaths.reflection, "completions")
    await mkdir(completions, { recursive: true })
    const failureBaseMs = Date.now() - 3 * 60 * 60_000
    for (let index = 0; index < 3; index += 1) {
      const startedAtMs = failureBaseMs + index * 60_000
      await writeFile(
        join(completions, `run-${index}.json`),
        `${JSON.stringify({
          schemaVersion: 1,
          runId: `run-${index}`,
          identity: identity.identity,
          category: "quick",
          conversationIds: ["past-session"],
          trigger: "manual",
          outcome: "failed",
          reason: "model-not-found",
          detail: "configured model unavailable",
          startedAt: new Date(startedAtMs).toISOString(),
          finishedAt: new Date(startedAtMs + 60_000).toISOString(),
          delivery: { status: index === 2 ? "pending" : "consumed" },
        })}\n`,
      )
    }

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] reflection-health")
    expect(text).toContain("streak 3")
    expect(text).toContain("pending 1")
    expect(text).toContain("adjust memory.reflection category/model in your omo config")
  })

  // Fixed-epoch boundary pair pinning BOTH sides of REFLECTION_HEALTH_STALE_MS (7 days), past which
  // a trailing failure burst retires and [warn] decays to [ok] on the passage of time alone. Each
  // case carries its OWN epoch, chosen so an implementation reading Date.now() instead of the
  // injected value lands on the WRONG side of the gate: the warn case is anchored in the past (a
  // wall clock reads its fresh streak as stale), the ok case in the future (a wall clock reads its
  // stale streak as fresh). One shared epoch cannot do that - whichever side the wall clock fell
  // on, one case would pass by calendar coincidence, which is how dev run 32209640837 went green.
  const WARN_NOW_MS = Date.parse("2026-08-12T05:00:00.000Z")
  const OK_NOW_MS = Date.parse("2126-08-12T05:00:00.000Z")

  test("#given automatic reflection is parked #when doctor runs #then reflection health reports the pause and the manual retry", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => WARN_NOW_MS } })
    await seedReflectionFailureStreak(identity.identityPaths.reflection, WARN_NOW_MS - 60 * 60_000)
    await mkdir(identity.identityPaths.reflection, { recursive: true })
    await writeFile(
      join(identity.identityPaths.reflection, "park.json"),
      JSON.stringify({
        version: 1,
        streak: 3,
        parkedAt: new Date(WARN_NOW_MS - 60 * 60_000).toISOString(),
        lastFailure: {
          runId: "run-3",
          at: new Date(WARN_NOW_MS - 60 * 60_000).toISOString(),
          fingerprint: "spawn_failed:Model not found",
          retryable: false,
          reason: "spawn_failed",
          detail: "Model not found",
        },
      }),
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] reflection-health")
    expect(text).toContain("automatic reflection paused since")
    expect(text).toContain("next probe")
    expect(text).toContain("/reflect")
  })

  test("#given a failure streak one hour before the injected now #when doctor runs #then reflection health warns with the live streak", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => WARN_NOW_MS } })
    await seedReflectionFailureStreak(identity.identityPaths.reflection, WARN_NOW_MS - 60 * 60_000)

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] reflection-health")
    expect(text).toContain("streak 3")
  })

  test("#given the same streak shifted past the seven-day stale window #when doctor runs #then reflection health reads ok with a retired streak", async () => {
    // given (identical records, only the offset from the injected now differs)
    const { identity, pi, ctx } = await harness({ deps: { now: () => OK_NOW_MS } })
    const eightDaysBefore = OK_NOW_MS - 8 * 24 * 60 * 60_000
    await seedReflectionFailureStreak(identity.identityPaths.reflection, eightDaysBefore)

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[ok] reflection-health")
    expect(text).toContain("streak 0")
  })

  test("#given an abandoned reservation run #when doctor runs #then manual-disposal paths are reported", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    const runDir = join(identity.identityPaths.reflection, "runs", "run-abandoned")
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, "abandoned.json"),
      `${JSON.stringify({
        version: 1,
        runId: "run-abandoned",
        outcome: "abandoned_unknown",
        abandonedAt: "2026-08-10T00:00:00.000Z",
      })}\n`,
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] abandoned-runs")
    expect(text).toContain(runDir)
    expect(ctx.ui.notifications.at(-1)?.level).toBe("warning")
  })

  test("#given an unregistered worktree directory #when doctor runs #then the orphan is reported", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    await mkdir(join(identity.identityPaths.worktrees, "orphan-run"), { recursive: true })

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] worktrees")
    expect(text).toContain("orphan-run")
  })

  test("#given a system estimate over the warn threshold #when doctor runs #then a token advisory is reported", async () => {
    // given
    const { pi, ctx } = await harness({
      deps: {
        loadSettings: () => ({ settings: memorySettings({ compile_warn_tokens: 1 }), configPath: "/tmp/omo.jsonc" }),
      },
    })

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[warn] tokens")
    expect(text).toContain("1")
  })

  test("#given a projection inside its limits #when doctor runs #then it reports shown, omitted and bytes against the limits", async () => {
    // given
    const { pi, ctx } = await harness({
      seeded: true,
      deps: { loadSettings: () => ({ settings: memorySettings(), configPath: "/tmp/omo.jsonc" }) },
    })

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toMatch(
      /^\[ok\] projection: \d+ entries shown, 0 omitted, \d+ bytes \(limits no per-directory limit, 40960 bytes\)$/m,
    )
  })

  test("#given commit times that cannot be read #when doctor runs #then the projection check warns that names fell back to name order", async () => {
    // given
    const { identity, pi, ctx } = await harness({ seeded: false })
    await seededRepo(identity, [...SEEDS, { relativePath: "reference/a.md", content: "---\ndescription: A\n---\na\n" }])
    const commitTimes = spyOn(GitMemoryRepo.prototype, "pathCommitTimes").mockRejectedValue(
      new Error("git log timed out"),
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx).finally(() => commitTimes.mockRestore())

    // then
    expect(text).toMatch(
      /^\[warn\] projection: 1 entries shown, 0 omitted, \d+ bytes \(limits no per-directory limit, 40960 bytes\); commit times unreadable, names listed in name order$/m,
    )
  })

  test("#given more names than the per-directory limit #when doctor runs #then the omitted count is a warning", async () => {
    // given
    const { identity, pi, ctx } = await harness({
      seeded: false,
      deps: {
        loadSettings: () => ({
          settings: memorySettings({ projection: { max_entries_per_directory: 1, max_bytes: 0 } }),
          configPath: "/tmp/omo.jsonc",
        }),
      },
    })
    await seededRepo(identity, [
      ...SEEDS,
      { relativePath: "reference/a.md", content: "---\ndescription: A\n---\na\n" },
      { relativePath: "reference/b.md", content: "---\ndescription: B\n---\nb\n" },
    ])

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toMatch(
      /^\[warn\] projection: 1 entries shown, 1 omitted, \d+ bytes \(limits 1\/dir, no byte limit\)$/m,
    )
  })

  test("#given a byte limit no listing fits #when doctor runs #then the overflow is reported with the smallest listing", async () => {
    // given
    const { identity, pi, ctx } = await harness({
      seeded: false,
      deps: {
        loadSettings: () => ({
          settings: memorySettings({ projection: { max_entries_per_directory: 40, max_bytes: 10 } }),
          configPath: "/tmp/omo.jsonc",
        }),
      },
    })
    await seededRepo(identity, [...SEEDS, { relativePath: "reference/a.md", content: "---\ndescription: A\n---\na\n" }])

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toMatch(
      /^\[warn\] projection: 1 entries shown, 0 omitted, \d+ bytes \(limits 40\/dir, 10 bytes\); no listing fits max_bytes, the smallest is \d+ bytes over$/m,
    )
  })

  test("#given a skill missing name frontmatter #when doctor runs #then the repair helper reports the fix", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    await mkdir(join(identity.identityPaths.repo, "skills", "commit"), { recursive: true })
    await writeFile(join(identity.identityPaths.repo, "skills", "commit", "SKILL.md"), "---\ndescription: x\n---\n")

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("skills/commit/SKILL.md")
    expect(text).toContain("name:")
  })

  test("#given parked facts batches #when doctor runs #then one bounded advisory line names /facts retry", async () => {
    // given
    const { identity, pi, ctx } = await harness()
    const store = new FactsFailureStore({ identityPaths: identity.identityPaths })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await store.recordFailure({
        targets: [{ conversationId: "conv-a", endMessageId: "msg-a", endSnapshotLine: 2 }],
        failureId: `run-${attempt}`,
        reason: "child_exit",
      })
    }

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    const factsLines = text.split("\n").filter((line) => line.includes("] facts:"))
    expect(factsLines).toHaveLength(1)
    expect(factsLines[0]).toContain("1 parked")
    expect(factsLines[0]).toContain("/facts retry")
  })

  test("#given a parked batch whose child timed out #when doctor runs #then the facts line names the timeout and the run log path", async () => {
    // given: the newest failure id is a batch id, so the run dir is found via its ledger,
    // not by joining the failure id into a path
    const { identity, pi, ctx } = await harness()
    const store = new FactsFailureStore({ identityPaths: identity.identityPaths })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await store.recordFailure({
        targets: [{ conversationId: "conv-a", endMessageId: "msg-a", endSnapshotLine: 2 }],
        failureId: `facts-run-${attempt}`,
        reason: "deadline_exceeded",
      })
    }
    const runDir = join(identity.identityPaths.facts, "runs", "facts-abcdef-1")
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, "ledger.json"),
      `${JSON.stringify({ version: 1, runId: "facts-abcdef-1", kind: "facts", batchId: "facts-run-4", queued: [] }, null, 2)}\n`,
      "utf8",
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    const factsLines = text.split("\n").filter((line) => line.includes("] facts:"))
    expect(factsLines).toHaveLength(1)
    expect(factsLines[0]).toContain("cause: timeout x1")
    expect(factsLines[0]).toContain(runDir)
  })

  test("#given no facts failures #when doctor runs #then no facts advisory line is rendered", async () => {
    // given
    const { pi, ctx } = await harness()

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text.split("\n").filter((line) => line.includes("] facts:"))).toEqual([])
  })

  test("#given an unbound session #when doctor runs #then an actionable error is returned", async () => {
    // given
    const pi = new MemoryFakeExtensionAPI()
    registerDoctorCommand(pi, fakeDeps(undefined))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("not bound")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })
})

describe("doctor receipts and quarantined runs", () => {
  const NOW_MS = Date.parse("2026-10-06T12:00:00.000Z")
  const HOUR_MS = 60 * 60_000

  async function writeReceipts(
    runtimeDir: string,
    lines: readonly Record<string, unknown>[],
    tail = "",
  ): Promise<void> {
    await mkdir(runtimeDir, { recursive: true })
    const base = { v: 1, host: "fixture-host", pid: 1 }
    await writeFile(
      join(runtimeDir, "receipts.jsonl"),
      `${lines.map((line) => JSON.stringify({ ...base, ...line })).join("\n")}\n${tail}`,
    )
  }

  function at(msBeforeNow: number): string {
    return new Date(NOW_MS - msBeforeNow).toISOString()
  }

  test("#given receipts for dream and reflection #when doctor runs #then each kind shows its newest terminal receipt and facts shows never", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => NOW_MS } })
    await writeReceipts(identity.identityPaths.runtime, [
      {
        at: at(72 * HOUR_MS),
        kind: "reflection",
        runId: "reflection-older",
        trigger: "step-count",
        event: "merged",
        generation: at(73 * HOUR_MS),
      },
      {
        at: at(48 * HOUR_MS),
        kind: "dream",
        runId: "dream-run-abcdef",
        trigger: "idle",
        event: "merged",
        generation: at(49 * HOUR_MS),
        sha: "abc123",
      },
      {
        at: at(HOUR_MS),
        kind: "reflection",
        runId: "reflection-newer",
        trigger: "step-count",
        event: "failed",
        generation: at(2 * HOUR_MS),
        reason: "validation_failed",
      },
      {
        at: at(60_000),
        kind: "dream",
        runId: "dream-run-next",
        trigger: "idle",
        event: "launched",
        generation: at(60_000),
      },
    ])

    // when
    const text = await invoke(pi, "doctor", "", ctx)
    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    // then
    expect(text).toContain(
      "[ok] receipts: dream merged 2d ago (run dream-ru); reflection failed 1h ago (validation_failed); facts never",
    )
    expect(report.receipts).toEqual({
      dream: { event: "merged", at: at(48 * HOUR_MS), runId: "dream-run-abcdef", trigger: "idle", sha: "abc123" },
      reflection: {
        event: "failed",
        at: at(HOUR_MS),
        runId: "reflection-newer",
        trigger: "step-count",
        reason: "validation_failed",
      },
      facts: null,
    })
  })

  test("#given a run reconciliation quarantined #when doctor runs #then it is listed for manual disposal with its reason", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => NOW_MS } })
    const runDir = join(identity.identityPaths.reflection, "runs", "run-quarantined")
    await mkdir(runDir, { recursive: true })
    const record = {
      version: 1,
      runId: "run-quarantined",
      kind: "reflection",
      trigger: "step-count",
      generation: at(3 * HOUR_MS),
      reason: "ledger_unreadable",
      quarantinedAt: at(2 * HOUR_MS),
      evidence: ["final.json", "ledger.json"],
    }
    await writeFile(join(runDir, "quarantined.json"), JSON.stringify(record))

    // when
    const text = await invoke(pi, "doctor", "", ctx)
    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    // then
    expect(text).toContain(`[warn] quarantined-runs: 1 run needs manual disposal: ${runDir} (ledger_unreadable)`)
    expect(report.quarantinedRuns).toEqual([
      {
        runId: "run-quarantined",
        reason: "ledger_unreadable",
        at: record.quarantinedAt,
        dir: runDir,
        evidence: record.evidence,
      },
    ])
    expect(report.level).toBe("warn")
  })

  test("#given a quarantine record whose evidence name holds a credential next to a quote #when doctor runs with --json #then the report still parses and the credential is masked", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => NOW_MS } })
    const runDir = join(identity.identityPaths.reflection, "runs", "run-quoted")
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, "quarantined.json"),
      JSON.stringify({
        version: 1,
        runId: "run-quoted",
        kind: "reflection",
        trigger: "step-count",
        generation: at(3 * HOUR_MS),
        reason: "ledger_unreadable",
        quarantinedAt: at(2 * HOUR_MS),
        evidence: ['notes/token=abc\\x"def.md', "ledger.json"],
      }),
    )

    // when
    const text = await invoke(pi, "doctor", "--json", ctx)

    // then
    const report = JSON.parse(text)
    expect(report.quarantinedRuns[0].evidence).toEqual(['notes/***"def.md', "ledger.json"])
    expect(text).not.toContain("token=abc")
  })

  test("#given a receipts file ending in a partial line #when doctor runs #then the receipts check warns and counts the skipped line", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => NOW_MS } })
    await writeReceipts(
      identity.identityPaths.runtime,
      [{ at: at(HOUR_MS), kind: "facts", batchId: "batch-0001", trigger: "settle", event: "committed" }],
      '{"v":1,"at":"2026-10-06T11:59',
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain(
      "[warn] receipts: dream never; reflection never; facts committed 1h ago (batch batch-00) (1 partial line skipped)",
    )
  })

  test("#given receipts, a quarantined run and projection omissions together #when doctor runs with --json #then one parsed report carries all three", async () => {
    // given
    const { identity, pi, ctx } = await harness({
      seeded: false,
      deps: {
        now: () => NOW_MS,
        loadSettings: () => ({
          settings: memorySettings({ projection: { max_entries_per_directory: 1, max_bytes: 0 } }),
          configPath: "/tmp/omo.jsonc",
        }),
      },
    })
    await seededRepo(identity, [
      ...SEEDS,
      { relativePath: "reference/a.md", content: "---\ndescription: A\n---\na\n" },
      { relativePath: "reference/b.md", content: "---\ndescription: B\n---\nb\n" },
    ])
    await writeReceipts(identity.identityPaths.runtime, [
      {
        at: at(HOUR_MS),
        kind: "reflection",
        runId: "reflection-run-1",
        trigger: "step-count",
        event: "merged",
        generation: at(2 * HOUR_MS),
        sha: "abc",
      },
    ])
    const runDir = join(identity.identityPaths.reflection, "runs", "run-quarantined")
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, "quarantined.json"),
      JSON.stringify({
        version: 1,
        runId: "run-quarantined",
        kind: "reflection",
        trigger: "step-count",
        generation: at(3 * HOUR_MS),
        reason: "ledger_unreadable",
        quarantinedAt: at(2 * HOUR_MS),
        evidence: ["ledger.json"],
      }),
    )

    // when
    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    // then
    expect(report.receipts.reflection).toMatchObject({ event: "merged", runId: "reflection-run-1" })
    expect(report.quarantinedRuns).toEqual([
      expect.objectContaining({ runId: "run-quarantined", reason: "ledger_unreadable" }),
    ])
    expect(report.checks).toContainEqual(
      expect.objectContaining({ name: "projection", level: "warn", detail: expect.stringMatching(/1 omitted/) }),
    )
  })

  test("#given a launch the reconciler recorded as interrupted #when doctor runs #then it is not a run needing manual disposal", async () => {
    // given
    const { identity, pi, ctx } = await harness({ deps: { now: () => NOW_MS } })
    const runDir = join(identity.identityPaths.reflection, "runs", "run-interrupted")
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, "abandoned.json"),
      JSON.stringify({
        version: 1,
        runId: "run-interrupted",
        abandonedAt: at(HOUR_MS),
        reason: "launch_interrupted",
        generation: at(2 * HOUR_MS),
        kind: "reflection",
        trigger: "step-count",
      }),
    )

    // when
    const text = await invoke(pi, "doctor", "", ctx)

    // then
    expect(text).toContain("[ok] abandoned-runs: no abandoned runs")
  })
})

describe("doctor runtime size: measurement over budget (B16, r4 R5)", () => {
  test("#given a measurement deadline that has passed #when the runtime-size check runs #then it reports size unknown with the budget and the date", async () => {
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await mkdir(join(identity.identityPaths.transcripts, "s1"), { recursive: true })
    await writeFile(join(identity.identityPaths.transcripts, "s1", "transcript.jsonl"), "{}\n")

    const { check, report } = await checkRuntimeSize(identity.identityPaths, {
      maxBytes: 1024,
      policy: {
        retentionDays: 7,
        abandonedJournalDays: 14,
        completionsDays: 30,
        discardUnreflectedJournals: true,
        passBudgetMs: 60_000,
      },
      now: Date.parse("2026-11-05T07:00:00.000Z"),
      reflectionEnabled: true,
      discardUnreflectedJournals: true,
      measureBudgetMs: 60_000,
      measureSignal: AbortSignal.abort(),
    })

    expect(report.sizeUnknown).toEqual({ budgetMs: 60_000, at: "2026-11-05T07:00:00.000Z" })
    expect(check.level).toBe("warn")
  })
})

describe("doctor runtime size: last cleanup (#12932)", () => {
  test("#given a runtime with a logged cleanup and one without #when the runtime-size check runs #then the report and the detail say when it last cleaned, or that none is recorded", async () => {
    const input = {
      maxBytes: 0,
      policy: {
        retentionDays: 7,
        abandonedJournalDays: 14,
        completionsDays: 30,
        discardUnreflectedJournals: false,
        passBudgetMs: 60_000,
      },
      now: Date.parse("2026-11-05T07:00:00.000Z"),
      reflectionEnabled: true,
      discardUnreflectedJournals: false,
    }
    const cleaned = await tempIdentity()
    const never = await tempIdentity()
    tempDirs.push(cleaned.root, never.root)
    for (const { identity } of [cleaned, never]) {
      await mkdir(join(identity.identityPaths.transcripts, "s1"), { recursive: true })
      await writeFile(join(identity.identityPaths.transcripts, "s1", "transcript.jsonl"), "{}\n")
    }
    await writeFile(
      join(cleaned.identity.identityPaths.runtime, "retention-log.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-05T00:00:00.000Z", total: 2, removed: { journals: ["a", "b"] } })}\n`,
    )

    const withLog = await checkRuntimeSize(cleaned.identity.identityPaths, input)
    const withoutLog = await checkRuntimeSize(never.identity.identityPaths, input)

    expect(withLog.report.lastCleanup).toEqual({ at: "2026-11-05T00:00:00.000Z", total: 2 })
    expect(withLog.check.detail).toContain("last cleanup 2026-11-05T00:00:00.000Z removed 2")
    expect(withoutLog.report.lastCleanup).toBeUndefined()
    expect(withoutLog.check.detail).toContain("no cleanup recorded")
  })
})

describe("doctor runtime size (B10)", () => {
  async function sizedIdentity(
    maxBytesFor: (bytes: number) => number,
    runtime: Partial<ReturnType<typeof memorySettings>["runtime"]> = {},
  ) {
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await seededRepo(identity, SEEDS)
    const session = join(identity.identityPaths.transcripts, "s-big")
    await mkdir(session, { recursive: true })
    await writeFile(join(session, "transcript.jsonl"), Buffer.alloc(4 * 1024 * 1024, 1))
    const bytes = (await measureRuntimeSize(identity.identityPaths.runtime)).bytes
    const maxBytes = maxBytesFor(bytes)
    const deps = fakeDeps(identity, {
      loadSettings: () => ({
        settings: memorySettings({ runtime: { ...memorySettings().runtime, ...runtime, max_bytes: maxBytes } }),
        configPath: "/tmp/omo.jsonc",
      }),
    })
    const pi = new MemoryFakeExtensionAPI()
    registerDoctorCommand(pi, deps)
    return { pi, ctx: fakeCommandContext(), maxBytes, identityPaths: identity.identityPaths }
  }

  test("#given a runtime at 85 % of its cap #when doctor runs #then the runtime-size check warns with bytes, cap, top stores and past-retention counts", async () => {
    const { pi, ctx, maxBytes } = await sizedIdentity((bytes) => Math.floor(bytes / 0.85))

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")?.level).toBe("warn")
    expect(report.runtimeSize.maxBytes).toBe(maxBytes)
    expect(report.runtimeSize.percent).toBeGreaterThanOrEqual(80)
    expect(report.runtimeSize.stores[0].store).toBe("transcripts")
    expect(report.runtimeSize.stores.length).toBeLessThanOrEqual(3)
    expect(report.runtimeSize.pastRetention).toEqual({ runs: 0, journals: 0, sidecars: 0, unclassifiedJournals: 0 })
  })

  test("#given the switch on, failing reflection and a journal no retention row classifies #when doctor runs #then runtime-size reports the suspension and the unclassified count (r2 item 7)", async () => {
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => bytes * 2, { discard_unreflected_journals: true })
    const finishedAt = new Date(1_782_000_000_000 - 2 * 24 * 60 * 60 * 1000).toISOString()
    await mkdir(join(identityPaths.reflection, "completions"), { recursive: true })
    await writeFile(
      join(identityPaths.reflection, "completions", "reflection-run-2.json"),
      JSON.stringify({ runId: "reflection-run-2", outcome: "failed", finishedAt }),
    )
    const odd = join(identityPaths.transcripts, "s-odd")
    await mkdir(odd, { recursive: true })
    await writeFile(
      join(odd, "state.json"),
      JSON.stringify({
        total_completed_steps: 2,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 2,
        reflected_through_message_id: "m1",
      }),
    )

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.suspendedSince).toBe(finishedAt)
    expect(report.runtimeSize.unclassifiedJournals).toBe(1)
  })

  test("#given a runtime under its cap holding an unreflected journal #when doctor runs #then the unreflected bytes, which only the over-cap line prints, are not measured (#12538 review r3 M2)", async () => {
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => bytes * 4)
    await writeFile(
      join(identityPaths.transcripts, "s-big", "state.json"),
      JSON.stringify({
        total_completed_steps: 3,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 3,
      }),
    )

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.bytes).toBeGreaterThan(4 * 1024 * 1024)
    expect(report.runtimeSize.unreflectedBytes).toBeUndefined()
  })

  test("#given transcripts holding a stray file and an unreadable state.json #when doctor runs #then the runtime-size check still reports (#12538 review r3 M1)", async () => {
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => Math.floor(bytes / 2))
    await writeFile(join(identityPaths.transcripts, ".DS_Store"), "x")
    await mkdir(join(identityPaths.transcripts, "s-torn", "state.json"), { recursive: true })

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.bytes).toBeGreaterThan(4 * 1024 * 1024)
    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")).toBeDefined()
  })

  test("#given a runtime over its cap held by unreflected journals and the default switch (off) #when doctor runs #then runtime-size reports the held bytes (r4 R1)", async () => {
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => Math.floor(bytes / 2))
    await writeFile(
      join(identityPaths.transcripts, "s-big", "state.json"),
      JSON.stringify({
        total_completed_steps: 3,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 3,
      }),
    )

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.unreflectedBytes).toBeGreaterThan(4 * 1024 * 1024)
    expect(report.runtimeSize.discardUnreflectedJournals).toBe(false)
    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")?.detail).toContain(
      "discard_unreflected_journals off",
    )
  })

  test("#given a runtime over its cap with folded runs to evict and an unreflected journal, switch off #when doctor runs #then it reports the evictable bytes and does not blame the unreflected journals (#12538 review M1)", async () => {
    const RUN_BYTES = 2 * 1024 * 1024
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => bytes + 5 * 1024 * 1024)
    await writeFile(
      join(identityPaths.transcripts, "s-big", "state.json"),
      JSON.stringify({
        total_completed_steps: 3,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 3,
      }),
    )
    for (const index of [1, 2, 3]) {
      const dir = join(identityPaths.reflection, "runs", `reflection-run-${index}`)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, "final.json"),
        JSON.stringify({
          runId: `reflection-run-${index}`,
          outcome: "merged",
          finishedAt: new Date(Date.parse("2026-11-01T00:00:00.000Z") + index * 1000).toISOString(),
        }),
      )
      await writeFile(join(dir, "child-1.log"), Buffer.alloc(RUN_BYTES, 1))
    }

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.bytes).toBeGreaterThan(report.runtimeSize.maxBytes)
    expect(report.runtimeSize.evictableBytes).toBeGreaterThanOrEqual(2 * RUN_BYTES)
    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")?.detail).not.toContain(
      "discard_unreflected_journals off",
    )
  })

  test("#given the switch on over its cap #when doctor runs #then no held-by-unreflected remainder is reported", async () => {
    const { pi, ctx, identityPaths } = await sizedIdentity((bytes) => Math.floor(bytes / 2), {
      discard_unreflected_journals: true,
    })
    await writeFile(
      join(identityPaths.transcripts, "s-big", "state.json"),
      JSON.stringify({
        total_completed_steps: 3,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 3,
      }),
    )

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.runtimeSize.discardUnreflectedJournals).toBe(true)
    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")?.detail).not.toContain(
      "discard_unreflected_journals off",
    )
  })

  test("#given a runtime at 50 % of its cap #when doctor runs #then the runtime-size check is ok", async () => {
    const { pi, ctx } = await sizedIdentity((bytes) => bytes * 2)

    const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

    expect(report.checks.find((check: { name: string }) => check.name === "runtime-size")?.level).toBe("ok")
    expect(report.runtimeSize.percent).toBeLessThan(80)
  })
})
