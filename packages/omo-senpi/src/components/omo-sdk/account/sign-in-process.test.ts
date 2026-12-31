import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { launcherSignInProcess } from "./sign-in-process"

const dirs: string[] = []
afterEach(() => {
  jest.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function launcher(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-sdk-sign-in-"))
  dirs.push(dir)
  const path = join(dir, "omo.js")
  writeFileSync(path, body)
  return path
}

describe("launcherSignInProcess", () => {
  // #14523 finding 1: a sign-in child that ignores SIGTERM must not leave account.signIn pending forever.
  test("#given a child that ignores SIGTERM #when the sign-in is aborted and its grace passes on the clock #then the child is killed and the run settles", async () => {
    // given
    const omo = launcher("process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)")
    const run = launcherSignInProcess(omo)
    if (run === undefined) throw new Error("an absolute launcher path must give a sign-in process")
    const controller = new AbortController()
    let ready: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      ready = resolve
    })
    jest.useFakeTimers()

    // when
    const settled = run({
      args: ["account", "sign-in", "--stdin"],
      stdin: "{}",
      env: { PATH: process.env["PATH"] },
      onLine: (line) => {
        if (line === "ready") ready()
      },
      signal: controller.signal,
    })
    await started
    controller.abort()
    jest.runOnlyPendingTimers()

    // then
    expect(await settled).toEqual({ code: null })
  })

  test("#given a child that ends before it reads its input #when it is asked to sign in #then the run answers with its exit code", async () => {
    const run = launcherSignInProcess(launcher("process.exit(3)"))
    if (run === undefined) throw new Error("an absolute launcher path must give a sign-in process")
    const ended = await run({
      args: ["account", "sign-in", "--stdin"],
      // More than a pipe holds, so that the end of the child always meets a write that is still under way.
      stdin: "x".repeat(4 * 1024 * 1024),
      env: { PATH: process.env["PATH"] },
      onLine: () => undefined,
      signal: new AbortController().signal,
    })
    expect(ended).toEqual({ code: 3 })
  })
})
