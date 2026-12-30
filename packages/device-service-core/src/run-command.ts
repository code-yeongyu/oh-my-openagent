import { spawn } from "node:child_process"

export type RunCommand = (argv: readonly string[]) => Promise<{ readonly exitCode: number; readonly output: string }>

const TIMEOUT_MS = 120_000

export const runCommand: RunCommand = ([command, ...args]) =>
  new Promise((resolve) => {
    if (command === undefined) return resolve({ exitCode: 1, output: "no command" })
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: TIMEOUT_MS,
      windowsHide: true,
    })
    const chunks: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.on("error", (error) => resolve({ exitCode: 1, output: error.message }))
    child.on("close", (code) => resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString("utf8") }))
  })
