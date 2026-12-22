#!/usr/bin/env node
// Real-surface QA for computer use as an eval binding: the REAL senpi binary in rpc mode, its own JavaScript and Python
// kernels, and the real omo-computer-engine on its fake desktop. No input reaches this machine.
//
//   first-cell   the first JavaScript cell and the first Python cell get the same app and the same first state
//   compaction   a real compaction of the running session: the next observe is a full tree, an old ref is refused
//   no-compaction  the control: without it the same observe is a diff and the same ref still works
//   stopped-cell  14 steps in one cell, every error caught: the second is refused and the 12 after it send nothing
//   off          /computer off ends the engine, and the next cell reaches none
//   cancel-js, cancel-py  the run is aborted before a reply arrives: nothing after it is sent, no engine stays
//   foreground-js, foreground-py  the run is aborted in the middle of a text in the foreground: the text stops there and
//                the desktop goes back once, without ending the engine
//   engine-killed  the same with an engine that hangs: it is killed, and the user's screen says once what that may mean
//   run-end      the desktop stays in use from cell to cell and goes back once when the run ends
//
// Usage: SENPI_BIN=<senpi or its cli.js> node computer-eval-e2e.mjs --engine <path> [--evidence-dir <dir>] [--only a,b]
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { watch } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

import { enginePid } from "./computer-eval-engine-pid.mjs"
import { createSandbox, seedSandbox } from "./drive.mjs"
import { fileFingerprint } from "./isolation-state.mjs"
import { isolatedChildEnv } from "./sandbox-child-env.mjs"
import { isProcessAlive, killProcessGroup } from "./team-e2e-process.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..", "..", "..", "..")
const fixtures = join(repoRoot, "crates", "omo-computer-backend-fake", "fixtures")
const heldEngine = join(repoRoot, "packages", "omo-computer-sdk", "test", "fixtures", "held-engine.mjs")
const STEP_TIMEOUT_MS = 90_000
const TITLE_CHANGE = "v3-ax-diff-one-title-change.json"

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const senpiBin = process.env.SENPI_BIN?.trim()
const enginePath = argValue("--engine")
const evidenceDir = argValue("--evidence-dir")
const only = argValue("--only")?.split(",")
const protectedFiles = [join(homedir(), ".senpi", "agent", "auth.json"), join(homedir(), ".omo", "agent", "auth.json")]

/** An engine that never started has not ended. */
const hasEnded = (pid) => pid !== undefined && !isProcessAlive(pid)

/** One senpi session over rpc. Every wait ends on an event of that session, with a deadline. */
function openSession({ desktop, extra = {}, holds }) {
  const sandbox = createSandbox()
  seedSandbox(sandbox)
  // The component under test comes from the extension, not from the built plugin. The rest is a default session that
  // keeps almost nothing when it compacts.
  writeFileSync(
    join(sandbox.agentDir, "settings.json"),
    JSON.stringify({ defaultProjectTrust: "ask", packages: [], compaction: { enabled: true, keepRecentTokens: 1 } }),
  )
  const runtime = join(sandbox.root, "computer")
  mkdirSync(runtime)
  const scenario = join(runtime, "scenario.json")
  writeFileSync(scenario, JSON.stringify({ ...JSON.parse(readFileSync(join(fixtures, desktop), "utf8")), ...extra }))
  let engine = resolve(enginePath)
  if (holds !== undefined) {
    engine = join(sandbox.root, "held-engine")
    writeFileSync(engine, `#!/bin/sh\nexec "${process.execPath}" "${heldEngine}" "${resolve(enginePath)}" '${holds}'\n`)
    chmodSync(engine, 0o755)
  }
  const inherited = Object.entries(process.env).filter(([key]) => !/^(OMO|SENPI|PI)_/.test(key))
  const args = [
    ...["-e", join(scriptDir, "computer-eval-extension.ts"), "--mode", "rpc"],
    ...["--provider", "cell-mock", "--model", "cells", "--permission-preset", "full-access"],
  ]
  const script = /\.(?:c|m)?js$/.test(senpiBin)
  const child = spawn(script ? "bun" : senpiBin, script ? [senpiBin, ...args] : args, {
    cwd: sandbox.cwd,
    env: {
      ...isolatedChildEnv(Object.fromEntries(inherited), sandbox.agentDir),
      OMO_CODING_AGENT_DIR: sandbox.agentDir,
      SENPI_CODING_AGENT_DIR: sandbox.agentDir,
      PI_CODING_AGENT_DIR: sandbox.agentDir,
      HOME: sandbox.homeDir,
      USERPROFILE: sandbox.homeDir,
      XDG_CONFIG_HOME: sandbox.xdgConfigHome,
      XDG_DATA_HOME: sandbox.xdgDataHome,
      XDG_CACHE_HOME: sandbox.xdgCacheHome,
      PI_OFFLINE: "1",
      OMO_SENPI_QA: "1",
      QA_COMPUTER_ENGINE: engine,
      OMO_COMPUTER_BACKEND: "fake",
      OMO_COMPUTER_FAKE_STOP_PATH: "live",
      OMO_COMPUTER_FAKE_SCENARIO: scenario,
      OMO_COMPUTER_RUNTIME_DIR: runtime,
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  })
  const events = []
  const waiters = new Set()
  let stderr = ""
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const exited = new Promise((done) => child.once("exit", done))
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) return
    events.push(JSON.parse(line))
    for (const waiter of [...waiters]) waiter()
  })
  const from = (index, matches, what) =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => {
        waiters.delete(look)
        fail(new Error(`no ${what} within ${STEP_TIMEOUT_MS} ms; stderr: ${stderr.slice(-2000)}`))
      }, STEP_TIMEOUT_MS)
      const look = () => {
        const found = events.slice(index).find(matches)
        if (found === undefined) return
        clearTimeout(timer)
        waiters.delete(look)
        done(found)
      }
      waiters.add(look)
      look()
    })
  /** Sends a command and waits for its response, then for `until` when the command starts more. */
  async function send(command, until) {
    const index = events.length
    const id = `qa-${index}-${command.type}`
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`)
    const response = await from(index, (event) => event.type === "response" && event.id === id, command.type)
    if (until !== undefined) await from(index, (event) => event.type === until, until)
    return { response, events: events.slice(index) }
  }
  /** Everything the scripted desktop saw, one line per effect. */
  function seen() {
    const log = readdirSync(runtime).find((name) => name.startsWith("fake-sink-"))
    return log === undefined ? [] : readFileSync(join(runtime, log), "utf8").split("\n").filter(Boolean)
  }
  return {
    runtime,
    send,
    events,
    /** Runs one cell in a new turn and returns its printed text and whether it failed. */
    async cell(language, code) {
      const message = `RUN-CELL ${JSON.stringify({ language, code, summary: "computer eval QA" })}`
      const { events: turn } = await send({ type: "prompt", message }, "agent_end")
      return outputOf(turn)
    },
    enginePid: () => enginePid(runtime),
    seen,
    effects: () => seen().filter((line) => !line.startsWith("presence ")),
    declaredTools: () =>
      [...stderr.matchAll(/^declared-tools (.*)$/gm)].flatMap(([, names]) => JSON.parse(names) ?? []),
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => void killProcessGroup(child.pid), 20_000)
      await exited
      clearTimeout(timer)
      return { events, stderr }
    },
    remove: () => rmSync(sandbox.root, { recursive: true, force: true }),
  }
}

/** The JSON a cell printed on its line that starts with OUT. */
const outputOf = (turn) => {
  const { result, isError } = turn.find(({ type }) => type === "tool_execution_end") ?? {}
  const text = (result?.content ?? []).map((part) => part.text ?? "").join("\n")
  return { text, failed: isError === true || result?.details?.isError === true }
}

function printed({ text }) {
  const line = text.split("\n").find((entry) => entry.startsWith("OUT "))
  return line === undefined ? { missing: text.slice(0, 600) } : JSON.parse(line.slice(4))
}

const FIRST = {
  js: `const app = await computer.getApp("Safari")
print("OUT " + JSON.stringify({ window: app.window.id, reused: app.reused, tree: app.observation.tree, tips: app.tips, audit: app.launch.auditIds.length }))`,
  py: `import json
app = computer.getApp("Safari")
print("OUT " + json.dumps({"window": app.window["id"], "reused": app.reused, "tree": app.observation["tree"], "tips": app.tips, "audit": len(app.launch["auditIds"])}))`,
}
const READ = `const app = await computer.getApp("Notes")
globalThis.kept = { id: app.id, ref: /\\[ref=(s\\d+:e2)\\]/.exec(app.observation.tree)[1], generation: app.observation.generation }
print("OUT " + JSON.stringify(kept))`
// The kernel keeps its variables over a compaction, exactly like a model that still writes an old ref.
const AGAIN = `const code = (call) => call.then(() => "worked", (error) => error.code)
const { value } = await computer.window("101").observe({ since: kept.generation })
print("OUT " + JSON.stringify({ tree: typeof value.tree, diff: typeof value.diff, fallback: value.diffFallback ?? null, oldRef: await code(computer.ax.node(kept.ref)), oldHandle: await code(computer.window(kept.id).observe()) }))`
// The text area takes a value; the Save button has none to set.
const FOURTEEN = {
  js: `const app = await computer.getApp("Notes")
const lines = app.observation.tree.split("\\n")
const ref = (role) => /\\[ref=([^\\]]+)/.exec(lines.find((line) => line.includes("- " + role)))[1]
const outcome = []
for (let step = 1; step <= 14; step += 1) {
  const call = step === 1 ? computer.ax.setValue(ref("textarea"), "one") : step === 2 ? computer.ax.setValue(ref("button"), "two") : app.type(String(step))
  outcome.push(await call.then(({ report }) => report.effect, (error) => error.code))
}
print("OUT " + JSON.stringify(outcome))`,
  py: `import json, re
app = computer.getApp("Notes")
def ref(role):
    return re.search("- " + role + r"[^\\n]*?\\[ref=([^\\]]+)", app.observation["tree"])[1]
outcome = []
for step in range(1, 15):
    try:
        call = computer.ax.set_value(ref("textarea"), "one") if step == 1 else computer.ax.set_value(ref("button"), "two") if step == 2 else app.type(str(step))
        outcome.append(call["report"]["effect"])
    except (computer.ComputerError, computer.ComputerCellStopped) as error:
        outcome.append(error.code)
print("OUT " + json.dumps(outcome))`,
}
const CANCEL = {
  js: `await computer.window("101").batch([{ action: "type", text: "held" }, { action: "type", text: "never" }])
print("OUT " + JSON.stringify({ returned: true }))`,
  py: `computer.window("101").batch([{"action": "type", "text": "held"}, {"action": "type", "text": "never"}])
print('OUT {"returned": true}')`,
}

async function rereads(compact) {
  const session = openSession({ desktop: TITLE_CHANGE })
  try {
    const first = printed(await session.cell("js", READ))
    const compaction = compact ? (await session.send({ type: "compact" })).response : null
    const again = printed(await session.cell("js", AGAIN))
    return { first, compaction, again, session }
  } finally {
    await session.close()
    session.remove()
  }
}

async function cancelled(language) {
  const session = openSession({ desktop: "v3-apps.json", holds: '"held"' })
  try {
    const message = `RUN-CELL ${JSON.stringify({ language, code: CANCEL[language], summary: "cancel QA" })}`
    // Watching starts before the cell does, so the file cannot appear unseen.
    const changes = watch(session.runtime, { signal: AbortSignal.timeout(STEP_TIMEOUT_MS) })[Symbol.asyncIterator]()
    const firstChange = changes.next()
    const turn = session.send({ type: "prompt", message }, "agent_end")
    // The desktop has the input and Senpi does not have its reply.
    for (let change = await firstChange; change.value.filename !== "held"; change = await changes.next());
    await changes.return()
    await session.send({ type: "abort" })
    const { text, failed } = outputOf((await turn).events)
    const pid = session.enginePid()
    await session.close()
    return [
      ["the engine had one request in flight", pid !== undefined],
      ["the cell failed and printed nothing", failed && !text.includes("OUT ")],
      ["the queued step was never sent", !session.effects().some((line) => line.includes("never"))],
      ["at most the request in flight had an effect", session.effects().length <= 1],
      ["no engine is left", hasEnded(pid)],
    ]
  } finally {
    await session.close()
    session.remove()
  }
}

/** Full access lets a call that names no window take the foreground. */
const FOREGROUND = { consent: { fullAccess: true, stopHotkey: null } }
const TYPE = {
  js: 'await computer.type("abcdefgh")\nprint("OUT " + JSON.stringify({ returned: true }))',
  py: 'computer.type("abcdefgh")\nprint(\'OUT {"returned": true}\')',
}
const times = (session, line) => session.seen().filter((entry) => entry === line).length

/** What Senpi asked its client to show the user about the desktop. */
const toldOnScreen = ({ events }) =>
  events.filter(({ type, method, message }) => {
    return type === "extension_ui_request" && method === "notify" && String(message).startsWith("Computer use ")
  })

/** Aborts the run once a text in the foreground stalls after its third character. */
async function abortedInTheForeground(language, stall = {}) {
  const extra = { ...FOREGROUND, input_stall: { after: 3, ...stall } }
  const session = openSession({ desktop: "v3-space-visit-restored.json", extra })
  const message = `RUN-CELL ${JSON.stringify({ language, code: TYPE[language], summary: "foreground QA" })}`
  const watching = new AbortController()
  const signal = AbortSignal.any([watching.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
  const changes = watch(session.runtime, { signal })[Symbol.asyncIterator]()
  let change = changes.next()
  const turn = session.send({ type: "prompt", message }, "agent_end")
  while (times(session, "input stalled") === 0) {
    await change
    change = changes.next()
  }
  // The look that is still open ends with the watch.
  change.catch(() => undefined)
  watching.abort()
  const asked = Date.now()
  await session.send({ type: "abort" })
  const cell = outputOf((await turn).events)
  return { session, cell, pid: session.enginePid(), tookMs: Date.now() - asked }
}

async function foreground(language) {
  const { session, cell, pid, tookMs } = await abortedInTheForeground(language)
  try {
    const checks = [
      ["the cell failed and printed nothing", cell.failed && !cell.text.includes("OUT ")],
      // Senpi ends every call after 55 seconds. This was the abort.
      ["the abort ended it", tookMs < 20_000],
      ["the text stopped where the cancel met it", session.effects().some((line) => line.endsWith(' text "abc"'))],
      ["the desktop went back once", times(session, "presence show") === 1 && times(session, "presence hide") === 1],
      ["the engine was not killed for it", pid !== undefined && isProcessAlive(pid)],
      ["the user is told nothing", toldOnScreen(session).length === 0],
    ]
    await session.close()
    return [
      ...checks,
      ["the session's end does not touch the desktop again", times(session, "presence hide") === 1],
      ["no engine is left", hasEnded(pid)],
    ]
  } finally {
    await session.close()
    session.remove()
  }
}

const scenarios = {
  async "run-end"() {
    const session = openSession({ desktop: "v3-space-visit-restored.json", extra: FOREGROUND })
    try {
      const code = `${TYPE.js}\nawait computer.type("ij")`
      const { failed } = await session.cell("js", code)
      const shown = [times(session, "presence show"), times(session, "presence hide")]
      const pid = session.enginePid()
      const alive = pid !== undefined && isProcessAlive(pid)
      return {
        detail: session.seen(),
        checks: [
          [
            "both texts were typed",
            !failed && session.effects().filter((line) => line.includes(" text ")).length === 2,
          ],
          ["the desktop was taken once and went back once with the run", shown.join() === "1,1"],
          ["the engine lives on for the next run", alive],
        ],
      }
    } finally {
      await session.close()
      session.remove()
    }
  },
  async "first-cell"() {
    const outcomes = {}
    const tools = []
    for (const language of ["js", "py"]) {
      const session = openSession({ desktop: "v3-apps.json" })
      try {
        outcomes[language] = printed(await session.cell(language, FIRST[language]))
        outcomes[`${language}Effects`] = session.effects()
        tools.push(...session.declaredTools())
        const pid = session.enginePid()
        await session.close()
        outcomes[`${language}EngineGone`] = hasEnded(pid)
      } finally {
        await session.close()
        session.remove()
      }
    }
    return {
      detail: outcomes,
      checks: [
        ["the app opened with its first state", outcomes.js.window === "201" && /Address/.test(outcomes.js.tree)],
        ["both kernels got the same", JSON.stringify(outcomes.js) === JSON.stringify(outcomes.py)],
        ["the only effect was opening the app", outcomes.jsEffects.join() === "open_app app=com.apple.Safari"],
        ["both kernels had the same effect", outcomes.jsEffects.join() === outcomes.pyEffects.join()],
        ["the model was offered eval", tools.includes("eval")],
        ["and no computer tool", !tools.some((name) => name.startsWith("computer"))],
        ["no engine is left after the session", outcomes.jsEngineGone && outcomes.pyEngineGone],
      ],
    }
  },
  async "stopped-cell"() {
    const outcomes = {}
    for (const language of ["js", "py"]) {
      const session = openSession({ desktop: "v3-apps.json" })
      try {
        outcomes[language] = printed(await session.cell(language, FOURTEEN[language]))
        outcomes[`${language}Effects`] = session.effects()
      } finally {
        await session.close()
        session.remove()
      }
    }
    const refused = ["confirmed", "AxUnsupported", ...Array.from({ length: 12 }, () => "ControlRequired")]
    return {
      detail: outcomes,
      checks: [
        ["the first step is confirmed, the second refused, the rest blocked", outcomes.js.join?.() === refused.join()],
        ["both kernels got the same", JSON.stringify(outcomes.js) === JSON.stringify(outcomes.py)],
        ["only the first step reached the desktop", outcomes.jsEffects.join() === 'ax_set node="textarea" value="one"'],
        ["both kernels had the same effect", outcomes.jsEffects.join() === outcomes.pyEffects.join()],
      ],
    }
  },
  async compaction() {
    const { first, compaction, again } = await rereads(true)
    return {
      detail: { first, compaction, again },
      checks: [
        ["the session was compacted", compaction.success === true],
        ["the next observe is a full tree", again.tree === "string" && again.diff === "undefined"],
        ["because its baseline is gone", again.fallback === "since_expired"],
        ["an old ref is refused", again.oldRef === "COMPUTER_STALE_REF"],
        ["a handle of an earlier turn is refused", again.oldHandle === "COMPUTER_STALE_HANDLE"],
      ],
    }
  },
  async "no-compaction"() {
    const { first, again } = await rereads(false)
    return {
      detail: { first, again },
      checks: [
        ["the same observe is a diff", again.diff === "string" && again.fallback === null],
        ["the same ref still works", again.oldRef === "worked"],
      ],
    }
  },
  async off() {
    const session = openSession({ desktop: "v3-apps.json" })
    try {
      await session.send({ type: "prompt", message: "/computer off" })
      const before = await session.cell("js", READ)
      const none = session.enginePid()
      await session.send({ type: "prompt", message: "/computer on" })
      const on = printed(await session.cell("js", READ))
      const pid = session.enginePid()
      const ran = pid !== undefined && isProcessAlive(pid)
      await session.send({ type: "prompt", message: "/computer off" })
      const gone = hasEnded(pid)
      const after = await session.cell("js", READ)
      return {
        detail: { before, on, after },
        checks: [
          ["off before the first call starts no engine", none === undefined && before.failed],
          ["on starts one", ran && on.generation === 1],
          ["off ends it", gone],
          ["a cell says why it cannot run", after.failed && after.text.includes("Computer use is off")],
          [
            "and starts no other",
            readdirSync(session.runtime).filter((name) => name.startsWith("fake-sink")).length === 1,
          ],
        ],
      }
    } finally {
      await session.close()
      session.remove()
    }
  },
  "cancel-js": async () => ({ checks: await cancelled("js") }),
  "cancel-py": async () => ({ checks: await cancelled("py") }),
  async "engine-killed"() {
    const { session, pid, tookMs } = await abortedInTheForeground("js", { hangs: true })
    try {
      const gone = hasEnded(pid)
      await session.close()
      const told = toldOnScreen(session)
      return {
        detail: { tookMs, told },
        checks: [
          ["the engine that answers no cancel is killed", gone && tookMs < 20_000],
          ["the desktop did not go back", times(session, "presence hide") === 0],
          ["the user's screen says so once", told.length === 1 && told[0].notifyType === "warning"],
        ],
      }
    } finally {
      await session.close()
      session.remove()
    }
  },
  "foreground-js": async () => ({ checks: await foreground("js") }),
  "foreground-py": async () => ({ checks: await foreground("py") }),
}

if (!senpiBin || enginePath === undefined || !existsSync(enginePath)) {
  const reason = senpiBin ? `no engine at ${enginePath}` : "SENPI_BIN is unset; this is not a pass"
  console.log(JSON.stringify({ verdict: senpiBin ? "FAIL" : "SKIP", reason }))
  process.exit(1)
}

const before = JSON.stringify(protectedFiles.map(fileFingerprint))
const report = []
for (const [scenario, run] of Object.entries(scenarios)) {
  if (only !== undefined && !only.includes(scenario)) continue
  const { checks, detail } = await run().catch((error) => ({
    checks: [["the scenario ran", false]],
    detail: String(error),
  }))
  report.push({ scenario, checks: checks.map(([check, ok]) => ({ check, ok: ok === true })), detail })
}
const realStateUntouched = JSON.stringify(protectedFiles.map(fileFingerprint)) === before
const passed = realStateUntouched && report.length > 0 && report.every(({ checks }) => checks.every(({ ok }) => ok))
const verdict = JSON.stringify({ verdict: passed ? "PASS" : "FAIL", realStateUntouched, report }, null, 2)
if (evidenceDir !== undefined) {
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(evidenceDir, "computer-eval-e2e.json"), `${verdict}\n`)
}
console.log(verdict)
process.exit(passed ? 0 : 1)
