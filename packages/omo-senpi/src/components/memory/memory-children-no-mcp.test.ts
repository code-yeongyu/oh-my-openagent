// #18487: a reflection, a dream and a people-ask run cannot use an MCP server, so they start none. Each is the real
// senpi with the arguments omo gives it, and two configured servers write down their starts.
import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { createPeopleAskRunner } from "./commands/people-ask"
import { rmEfaultTolerant } from "./teardown.test-support"
import { prepareReflectionSpawn } from "./worker/spawn-payload"

const senpiCli = join(
  dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json")),
  "dist",
  "bundle",
  "cli.js",
)
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function host() {
  const home = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-no-mcp-")))
  cleanups.push(() => rmEfaultTolerant(home, { recursive: true, force: true }))
  const agent = join(home, "agent")
  const starts = join(home, "starts.txt")
  const server = join(home, "server.mjs")
  await mkdir(join(agent, "extensions"), { recursive: true })
  await writeFile(
    server,
    `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(starts)}, process.argv[2] + "\\n"); process.stdin.resume()`,
  )
  const mcpServers = Object.fromEntries(
    ["one", "two"].map((name) => [name, { command: process.execPath, args: [server, name], lifecycle: "eager" }]),
  )
  await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers }))
  const model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      await request.text()
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      return new Response(`${chunk({ role: "assistant", content: "answered" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  cleanups.push(() => model.stop(true))
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const provider = {
    baseUrl: `http://127.0.0.1:${model.port}/v1`,
    apiKey: "none",
    api: "openai-completions",
    models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost, contextWindow: 100000, maxTokens: 1000 }],
  }
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { plain: provider } }))
  await writeFile(
    join(agent, "extensions", "provider.ts"),
    `export default (pi) => pi.registerProvider("fromextension", ${JSON.stringify(provider)})`,
  )
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    SENPI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
  }
  const started = async () => (existsSync(starts) ? (await readFile(starts, "utf8")).trim().split("\n").sort() : [])
  return { home, env, started }
}

async function run(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(process.execPath, [senpiCli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  // A run that hangs ends with its test.
  cleanups.push(() => void child.kill("SIGKILL"))
  let output = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()))
  await once(child, "close")
  return output
}

test("#given two configured MCP servers #when senpi runs without --no-mcp #then it starts both, so the counter counts", async () => {
  const { home, env, started } = await host()

  const output = await run(["-p", "--no-extensions", "--model", "plain/m", "hi"], home, env)

  expect(output).toContain("answered")
  expect(await started()).toEqual(["one", "two"])
}, 60_000)

for (const trigger of ["manual", "dream"] as const) {
  for (const [model, loadExtensions] of [["plain/m", false], ["fromextension/m", true]] as const) {
    test(`#given two configured MCP servers #when a ${trigger} memory run on ${model} starts #then it starts neither and the model answers`, async () => {
      const { home, env, started } = await host()
      const repo = new GitMemoryRepo({ dir: join(home, "repo"), agentId: "no-mcp" })
      await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nText.\n" }] })
      const worktree = await createReflectionWorktree(repo, "no-mcp", join(home, "worktrees"))
      const source = { conversationIds: [], snapshots: [] }
      const prepared = await prepareReflectionSpawn({
        run: {
          runId: "no-mcp",
          request: trigger === "dream" ? { trigger, origin: "manual", ...source } : { trigger, ...source },
        },
        worktree,
        reflectionSessionsDir: join(home, "sessions"),
        category: "quick",
        model,
        env,
        mergePolicy: "auto",
        skillsUsageSource: join(home, "skills.json"),
        memoryUsageSource: join(home, "usage.json"),
        dreamStateSource: join(home, "dream.json"),
        peoplePolicy: { enabled: false, max_entries: 40, max_entry_chars: 200 },
        systemTokenBudget: 30000,
        systemTokenTarget: 24000,
        ...(loadExtensions ? { loadExtensions } : {}),
      })

      const output = await run(prepared.args.slice(prepared.args.indexOf("-p")), prepared.cwd, prepared.env)

      expect(output).toContain("answered")
      expect(await started()).toEqual([])
    }, 60_000)
  }
}

test("#given two configured MCP servers #when people-ask runs #then it starts neither and the model answers", async () => {
  const { env, started } = await host()
  const model = { provider: "plain", id: "m" }
  const ask = createPeopleAskRunner({
    config: { categories: { quick: { model: "plain/m" } } } as never,
    registry: { find: () => model, getAvailable: () => [model], getAll: () => [model] } as never,
    env,
    senpiCommand: process.execPath,
    senpiPrefixArgs: [senpiCli],
  })

  const answer = await ask({
    slug: "nia",
    displayName: "Nia",
    question: "Does Nia ship on Fridays?",
    evidence: { card: ["Ships on Fridays."], observations: [], searchHits: [] },
  })

  expect(answer).toContain("answered")
  expect(await started()).toEqual([])
}, 60_000)
