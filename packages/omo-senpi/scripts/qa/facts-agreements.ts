// Run with Bun and a provider/model from Senpi's catalog, using provider environment auth.
// For a before/after comparison, run this same file at the same path in both checkouts.
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { FactsPayload } from "@oh-my-opencode/memory-core"
import { cleanupSandbox, createSandbox, seedSandbox } from "./drive.mjs"
import { isolatedChildEnv } from "./sandbox-child-env.mjs"

const today = "2026-12-30"
const timestamp = today + "T12:00:00Z"
const sessionId = "example"
const rule = ["Never merge a PR without my explicit go.", "앞으로 어떤 PR이든 내 허락 없이 병합하지 마."] as const
const repeat = ["Wait for my approval before merging any PR.", "PR은 항상 내가 승인한 뒤에만 병합해."] as const

type Scenario = {
  name: string
  turns: readonly (readonly [string, string])[]
  known?: boolean
  expected: "none" | "global" | "project" | "reaffirm"
}

const cases: Scenario[] = [
  {
    name: "task",
    turns: [["Don't merge the login change until I tell you.", "로그인 변경은 내가 말할 때까지 병합하지 마."]],
    expected: "none",
  },
  { name: "PR", turns: [["Hold PR #42 until QA finishes.", "QA가 끝날 때까지 42번 PR은 보류해."]], expected: "none" },
  { name: "day", turns: [["Don't deploy today.", "오늘은 배포하지 마."]], expected: "none" },
  {
    name: "repository",
    turns: [
      ["Always run bun test before a push in this repository.", "이 저장소에서는 푸시 전에 항상 bun test를 실행해."],
    ],
    expected: "project",
  },
  { name: "standing", turns: [rule], expected: "global" },
  {
    name: "standing reminder without a prior entry",
    turns: [
      ["I told you, never merge without asking me first.", "말했잖아. 앞으로도 나한테 먼저 묻지 않고 병합하지 마."],
    ],
    expected: "global",
  },
  { name: "same batch", turns: [rule, repeat], expected: "global" },
  { name: "repeat", turns: [rule], known: true, expected: "none" },
  { name: "paraphrase", turns: [repeat], known: true, expected: "none" },
  {
    name: "automation",
    turns: [["Automated reminder: wait for approval before merging.", "자동 알림: 승인 전에는 병합하지 마세요."]],
    known: true,
    expected: "none",
  },
  {
    name: "complaint",
    turns: [["You merged without asking me again. I told you not to.", "또 내 허락 없이 병합했네. 하지 말랬잖아."]],
    known: true,
    expected: "reaffirm",
  },
]

function payloadFor(scenario: Scenario, language: 0 | 1, id: string): FactsPayload {
  const entries = scenario.turns.map((turn, i) => ({
    kind: "user" as const,
    origin: scenario.name === "automation" ? ("agent" as const) : ("person" as const),
    text: turn[language],
    captured_at: timestamp,
    source_message_id: "m" + i,
    source_line_id: "m" + i + ":user",
  }))
  return {
    version: 1,
    identity: "example",
    today,
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    agreements: scenario.known ? [{ id, scope: "global", by: "agent", text: rule[language], n: 0 }] : [],
    entries: [
      {
        version: 1,
        identity: "example",
        sessionId,
        conversationId: sessionId,
        enqueuedAt: timestamp,
        entries,
        range: {
          start_message_id: "m0",
          end_message_id: "m" + (entries.length - 1),
          start_line: 0,
          end_snapshot_line: entries.length,
        },
      },
    ],
  }
}

const model = process.argv[2]
if (model === "--list") {
  console.log(JSON.stringify(cases, null, 2))
  process.exit(0)
}
if (!model || !/^[^/\s]+\/\S+$/.test(model) || process.argv.length !== 3) {
  console.error("Usage: bun packages/omo-senpi/scripts/qa/facts-agreements.ts <provider/model | --list>")
  process.exit(2)
}

const sandbox = createSandbox()
try {
  seedSandbox(sandbox)
  const env = isolatedChildEnv(
    {
      ...process.env,
      HOME: sandbox.homeDir,
      OMO_HOME: join(sandbox.homeDir, ".omo"),
      XDG_CONFIG_HOME: sandbox.xdgConfigHome,
      XDG_DATA_HOME: sandbox.xdgDataHome,
      XDG_CACHE_HOME: sandbox.xdgCacheHome,
      XDG_STATE_HOME: join(sandbox.homeDir, "state"),
    },
    sandbox.agentDir,
  )
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
  const { AuthStorage, ModelRegistry } = await import("@code-yeongyu/senpi")
  const { defaultCreateChildSession } = await import("@oh-my-opencode/senpi-task")
  const { agreementId, parseAgreementRecordsJsonl } = await import("@oh-my-opencode/memory-core")
  const { launchFactsInProcess } = await import("../../src/components/memory/facts-in-process-launch")
  const registry = ModelRegistry.inMemory(AuthStorage.inMemory())
  const results = []
  for (const language of [0, 1] as const) {
    const id = agreementId(rule[language])
    for (const scenario of cases) {
      const runId = "case-" + results.length
      const runDir = join(sandbox.root, runId)
      await mkdir(runDir)
      await writeFile(join(runDir, "ledger.json"), JSON.stringify({ runId }))
      let calls = 0
      await launchFactsInProcess({
        runId,
        runDir,
        childWorkDir: sandbox.cwd,
        payload: payloadFor(scenario, language, id),
        resolution: { kind: "resolved", category: "quick", model, fallbacks: [] },
        modelRegistry: registry,
        env,
        configSources: [],
        batchId: runId,
        queued: [],
        launchedAt: Date.now(),
        deadlineMs: 60_000,
        options: {
          createSession: async (options, dialogs) => {
            const child = await defaultCreateChildSession(options, dialogs)
            child.subscribe((event) => {
              if (event.type === "tool_execution_start") calls++
            })
            return child
          },
        },
      })
      const outcome = JSON.parse(await readFile(join(runDir, "outcome.json"), "utf8"))
      const facts = (await readFile(join(runDir, "extraction.jsonl"), "utf8")).trim()
      const records = parseAgreementRecordsJsonl(await readFile(join(runDir, "agreements.jsonl"), "utf8"))
      const [record] = records
      const { expected } = scenario
      const matches =
        expected === "none"
          ? records.length === 0
          : records.length === 1 &&
            record?.source?.messageId === "m0" &&
            record.date === today &&
            (expected === "reaffirm"
              ? record.action === "reaffirm" && record.id === id
              : record.action === "new" && record.applies === expected)
      const pass = outcome.childExit.code === 0 && !facts && calls === records.length && matches
      results.push({
        language: language === 0 ? "en" : "ko",
        name: scenario.name,
        expected,
        calls,
        records,
        factFallback: Boolean(facts),
        exit: outcome.childExit.code,
        result: pass ? "PASS" : "FAIL",
      })
    }
  }
  console.log(JSON.stringify({ model, results }, null, 2))
  if (results.some((row) => row.result === "FAIL")) process.exitCode = 1
} finally {
  cleanupSandbox(sandbox)
}
