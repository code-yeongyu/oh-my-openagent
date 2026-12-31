// Fresh-process probe for the lazy memory commands sidecar (`#omo-memory-commands-runtime`).
//
// `bun test` shares one module registry across every test file, so "first use" can only be observed
// in a process that has never imported the sidecar. lazy-runtime.test.ts spawns this script; a Bun
// runtime plugin counts every evaluation of the sidecar entry, and the probe prints one JSON line.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const RUNTIME_ENTRY = /[\\/]memory[\\/]commands[\\/]runtime\.ts$/
const runtimeLoads: string[] = []
const missingBudget = process.argv.includes("--missing-budget")
let budgetLoads = 0

Bun.plugin({
  name: "memory-commands-runtime-load-counter",
  setup(build) {
    build.onLoad({ filter: /[\\/]dream-budget-misses\.ts$/ }, (args) => {
      budgetLoads++
      if (missingBudget) throw new Error("budget runtime unavailable")
      return { contents: readFileSync(args.path, "utf8"), loader: "ts" }
    })
    build.onLoad({ filter: RUNTIME_ENTRY }, (args) => {
      runtimeLoads.push(args.path)
      return { contents: readFileSync(args.path, "utf8"), loader: "ts" }
    })
  },
})

const { removeTree } = await import("../../../../../../test-support/remove-tree")
const { MemoryFakeExtensionAPI } = await import("../memory.test-support")
const { fakeCommandContext, fakeDeps, invoke, seededRepo, tempIdentity } = await import("./commands.test-support")
const { registerMemoryCommands } = await import("./register")
const { registerMemoryCommand } = await import("./memory")
const { registerSleeptimeCommand } = await import("./sleeptime")

const { root, identity } = await tempIdentity(mkdtempSync(join(tmpdir(), "memory-commands-lazy-probe-")))
try {
  await seededRepo(identity, [
    { relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nlazy probe\n" },
  ])
  if (missingBudget) await probeMissingBudget()
  else await probeCommands()
} finally {
  await removeTree(root, { maxRetries: 10, retryDelay: 200 })
}

async function probeMissingBudget() {
  const { ReflectionReservationStore, deliverDreamBudgetMiss, recordDreamBudgetMiss, createNodeGitExec } =
    await import("@oh-my-opencode/memory-core")
  const { identityPaths: paths, identity: id } = identity
  const store = new ReflectionReservationStore({
    identity: { id, safeSlug: id, paths },
    config: { stepCount: 1 },
    getJournal: async () => {
      throw new Error("Unexpected journal")
    },
  })
  let notices = 0
  const append = () => {
    notices++
  }
  await deliverDreamBudgetMiss(paths, append)
  const withoutHistory = budgetLoads
  const tree = await createNodeGitExec().run(["rev-parse", "HEAD:system"], { cwd: paths.repo, timeoutMs: 5000 })
  if (tree.code !== 0) throw new Error(tree.stderr)
  const miss = { totalTokens: 2, targetTokens: 1, files: [], at: new Date().toISOString() }
  const history = join(paths.runtime, "dream", "budget-misses.json")
  mkdirSync(join(paths.runtime, "dream"), { recursive: true })
  const data = JSON.stringify([{ ...miss, systemTree: tree.stdout.trim() }])
  writeFileSync(history, data)
  const warnings: number[] = []
  let count = 0
  const warn = console.warn
  console.warn = () => {
    count++
  }
  try {
    const result = await store.tryReserve({ trigger: "dream", origin: "pressure", conversationIds: [], snapshots: [] })
    warnings.push(count)
    count = 0
    await recordDreamBudgetMiss(paths, "HEAD", "HEAD", miss)
    warnings.push(count)
    count = 0
    await deliverDreamBudgetMiss(paths, append)
    warnings.push(count)
    const untouched = readFileSync(history, "utf8") === data
    console.log(
      `PROBE_RESULT ${JSON.stringify({ withoutHistory, status: result.status, notices, untouched, warnings })}`,
    )
  } finally {
    console.warn = warn
  }
}

async function probeCommands() {
  const deps = fakeDeps(identity)

  const lazyPi = new MemoryFakeExtensionAPI()
  registerMemoryCommands(lazyPi, deps)
  const loadsAfterRegistration = runtimeLoads.length

  const lazyMemoryCtx = fakeCommandContext()
  const lazyMemory = await invoke(lazyPi, "memory", "", lazyMemoryCtx)
  const loadsAfterFirstUse = runtimeLoads.length
  const lazySleeptimeCtx = fakeCommandContext()
  const lazySleeptime = await invoke(lazyPi, "sleeptime", "", lazySleeptimeCtx)

  const eagerPi = new MemoryFakeExtensionAPI()
  registerMemoryCommand(eagerPi, deps)
  registerSleeptimeCommand(eagerPi, deps)
  const eagerMemoryCtx = fakeCommandContext()
  const eagerMemory = await invoke(eagerPi, "memory", "", eagerMemoryCtx)
  const eagerSleeptimeCtx = fakeCommandContext()
  const eagerSleeptime = await invoke(eagerPi, "sleeptime", "", eagerSleeptimeCtx)

  const metadata = (pi: InstanceType<typeof MemoryFakeExtensionAPI>, name: string) => {
    const options = pi.commands.find((command) => command.name === name)?.options
    return { description: options?.description, argumentHint: options?.argumentHint }
  }

  console.log(
    `PROBE_RESULT ${JSON.stringify({
      loadsAfterRegistration,
      loadsAfterFirstUse,
      loadsTotal: runtimeLoads.length,
      lazy: [
        { result: lazyMemory, notifications: lazyMemoryCtx.ui.notifications },
        { result: lazySleeptime, notifications: lazySleeptimeCtx.ui.notifications },
      ],
      eager: [
        { result: eagerMemory, notifications: eagerMemoryCtx.ui.notifications },
        { result: eagerSleeptime, notifications: eagerSleeptimeCtx.ui.notifications },
      ],
      lazyMetadata: [metadata(lazyPi, "memory"), metadata(lazyPi, "sleeptime")],
      eagerMetadata: [metadata(eagerPi, "memory"), metadata(eagerPi, "sleeptime")],
    })}`,
  )
}
