// One real agent session with a real model, over senpi's RPC mode, with the engine under test. After live2.mjs of 23 December.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { sleep } from "./exec.mjs"

const COMPONENT = "packages/omo-senpi/src/components/computer-use"
const QA = "packages/omo-senpi/scripts/qa"

/** What a model run needs and this machine lacks, or undefined. */
export function modelFault({ build, env }) {
  if (!existsSync(join(build.source, COMPONENT, "eval-registration.ts"))) return "this commit has no computer helpers for the eval tool"
  if (!existsSync(join(build.source, "node_modules"))) return "bun install was not run in the source tree"
  const dir = env.MACQA_MODEL_DIR
  if (!dir) return "MACQA_MODEL_DIR is not set (models.json and auth.json)"
  const lacks = ["models.json", "auth.json"].filter((name) => !existsSync(join(dir, name)))
  if (lacks.length > 0) return `${lacks.join(", ")} missing in MACQA_MODEL_DIR`
  return env.MACQA_PROVIDER ? undefined : "MACQA_PROVIDER is not set"
}

/** Computer use as an eval binding for a live model. It lies outside the source tree, which has to stay clean. */
export function writeExtension(source, dir) {
  const at = (path) => JSON.stringify(join(source, path))
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "live-ext.ts")
  writeFileSync(
    path,
    `import { resolveComputerSettings } from ${at("packages/senpi-desktop-tool/src/registration.ts")}
import { registerComputerEval } from ${at(`${COMPONENT}/eval-registration.ts`)}
import { createComputerUseComponent } from ${at(`${COMPONENT}/index.ts`)}

export default function register(pi) {
  createComputerUseComponent({
    registerEval: registerComputerEval,
    loadSettings: (_cwd, platform) => resolveComputerSettings({ enginePath: process.env.QA_COMPUTER_ENGINE }, platform),
    evalAdmission: async () => ({ release() {} }),
  }).register(pi, {
    logger: { info() {}, warn: console.error, error: console.error },
    config: { getFlag: () => undefined },
  })
}
`,
  )
  return path
}

export async function openSession(ctx, { permission, answers = () => true }) {
  const { source } = ctx.build
  const { env } = ctx
  const { createSandbox, seedSandbox } = await import(join(source, QA, "drive.mjs"))
  const { isolatedChildEnv } = await import(join(source, QA, "sandbox-child-env.mjs"))
  const box = createSandbox()
  seedSandbox(box)
  writeFileSync(join(box.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "ask", packages: [] }))
  for (const name of ["models.json", "auth.json"])
    writeFileSync(join(box.agentDir, name), readFileSync(join(env.MACQA_MODEL_DIR, name)), { mode: 0o600 })
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(OMO|SENPI|PI|MACQA)_/.test(name)))
  const flags = ["--mode", "rpc", "--provider", env.MACQA_PROVIDER, "--model", env.MACQA_MODEL ?? "claude-opus-5-6"]
  const rights = ["--thinking", "medium", "--permission-preset", "full-access", "--permission", permission]
  const extension = writeExtension(source, join(ctx.out, "model"))
  const senpi = env.MACQA_SENPI ?? join(source, "node_modules/.bin/senpi")
  const child = spawn("bun", [senpi, "-e", extension, ...flags, ...rights], {
    cwd: box.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: {
      ...isolatedChildEnv(clean, box.agentDir),
      OMO_CODING_AGENT_DIR: box.agentDir,
      SENPI_CODING_AGENT_DIR: box.agentDir,
      PI_CODING_AGENT_DIR: box.agentDir,
      HOME: env.HOME,
      OMO_SENPI_QA: "1",
      QA_COMPUTER_ENGINE: join(ctx.bin, "omo-computer-engine"),
      OMO_COMPUTER_BACKEND: "macos",
    },
  })
  const events = []
  const asked = []
  const waiters = new Set()
  let err = ""
  child.stderr.on("data", (chunk) => (err += chunk))
  child.stdin.on("error", () => {})
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) return
    const event = { ...JSON.parse(line), at: Date.now() }
    events.push(event)
    if (event.type === "extension_ui_request" && event.method === "confirm") {
      const confirmed = answers(event.title)
      asked.push({ title: event.title, confirmed })
      child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, confirmed })}\n`)
    }
    for (const look of [...waiters]) look()
  })
  const from = (start, isWanted, what, ms) =>
    new Promise((resolve, reject) => {
      const look = () => {
        const event = events.slice(start).find(isWanted)
        if (!event) return
        clearTimeout(timer)
        waiters.delete(look)
        resolve(event)
      }
      const timer = setTimeout(() => {
        waiters.delete(look)
        reject(new Error(`no ${what} in ${ms} ms; ${err.slice(-400)}`))
      }, ms)
      waiters.add(look)
      look()
    })
  const send = (command) => {
    const start = events.length
    const id = `q${start}${command.type}`
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`)
    return from(start, (event) => event.type === "response" && event.id === id, command.type, 60_000)
  }
  return {
    events,
    asked,
    send,
    async ask(message, limitMs = 240_000) {
      await send({ type: "set_client_info", width: 80, capabilities: ["interactive_user"] })
      const start = events.length
      const began = Date.now()
      const done = from(start, (event) => event.type === "agent_end" && event.willRetry !== true, "agent_end", limitMs).then(
        () => false,
        () => true,
      )
      await send({ type: "prompt", message })
      const timedOut = await done
      if (timedOut) await send({ type: "abort" }).catch(() => undefined)
      return { seconds: (Date.now() - began) / 1000, timedOut, said: said(events.slice(start)) }
    },
    async close() {
      child.stdin.end()
      await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(15_000)])
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch (error) {
        if (error.code !== "ESRCH") throw error
      }
    },
  }
}

const said = (events) =>
  events
    .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
    .flatMap((event) => (Array.isArray(event.message.content) ? event.message.content : []))
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
