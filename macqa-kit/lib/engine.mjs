// One engine over stdio, as a host speaks to it: a consent file with input allowed, a session and an armed stop path.

import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { engineEnv } from "./exec.mjs"

/** The engine's own test fixture: a sealed consent that allows input, and its key. */
const CONSENT = "crates/omo-computer-session/fixtures/consent-files.json"

export const CONSENT_DIR = "macqa-consent-"

export class Refused extends Error {
  constructor(method, error) {
    super(`${method}: ${error.data?.code ?? error.message} ${error.data?.reason ?? ""}`.trim())
    this.code = error.data?.code
    this.data = error.data
  }
}

export async function startEngine({ command, source, env = process.env, backend = "macos" }) {
  const dir = mkdtempSync(join(tmpdir(), CONSENT_DIR))
  const { key, files } = JSON.parse(readFileSync(join(source, CONSENT), "utf8"))
  const consent = join(dir, "consent.json")
  writeFileSync(consent, files.allowed, { mode: 0o600 })
  const launch = {
    ...engineEnv(env),
    OMO_COMPUTER_BACKEND: backend,
    OMO_COMPUTER_CONSENT_FILE: consent,
    OMO_COMPUTER_CONSENT_KEY: key,
  }
  return connect(command, launch, () => rmSync(dir, { recursive: true, force: true }))
}

/** Speaks to an engine started with exactly this environment. It is spawned before this returns. */
export async function connect(command, env, gone = () => {}) {
  const child = spawn(command, [], { env, stdio: ["pipe", "pipe", "pipe"] })
  let err = ""
  let next = 0
  const waiting = new Map()
  const exited = new Promise((resolve) => child.on("close", resolve))
  child.stderr.on("data", (chunk) => (err += chunk))
  child.stdin.on("error", () => {})
  child.on("error", (error) => (err += error.message))
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, result, error } = JSON.parse(line)
    const call = waiting.get(id)
    waiting.delete(id)
    if (error) call?.reject(new Refused(call.method, error))
    else call?.resolve(result)
  })
  void exited.then(() => {
    for (const { method, reject } of waiting.values()) reject(new Error(`${method}: the engine ended; ${err.trim().slice(-300)}`))
    waiting.clear()
    gone()
  })
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next
      waiting.set(id, { method, resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  const close = async () => {
    child.stdin.end()
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000)
    await exited
    clearTimeout(timer)
  }
  try {
    await call("session.open", { reportMode: "object" })
    const status = await call("stopPath.start")
    if (status.stopPath === "none") throw new Error(`the stop path does not hear: ${status.reason}`)
  } catch (error) {
    await close()
    throw error
  }
  return { pid: child.pid, call, close, exited }
}
