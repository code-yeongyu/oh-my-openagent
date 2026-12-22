/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JS_KERNEL_GUARD_GLOBAL,
  jsKernelGuardDocumentation,
  jsKernelGuardPreludeSource,
  PROCESS_EXIT_IN_CELL,
  WEBKIT_BLOCKED_ON_CHROME_FREE_MAC,
} from "./prelude"

interface GuardProcess {
  exit: (code?: number) => never
  platform?: string
  env?: Record<string, string | undefined>
  getBuiltinModule?: (id: string) => unknown
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function install(proc: GuardProcess, target: Record<string, unknown>): void {
  const run = new Function("process", "globalThis", jsKernelGuardPreludeSource()) as (
    proc: GuardProcess,
    target: Record<string, unknown>,
  ) => void
  run(proc, target)
}

describe("js kernel guard prelude", () => {
  test("#given the kernel already bound process.exit #when a cell calls process.exit #then the kernel binding still exits and the cell call throws", () => {
    const calls: Array<number | undefined> = []
    const proc: GuardProcess = {
      platform: "linux",
      exit(code?: number): never {
        calls.push(code)
        return undefined as never
      },
    }
    const kernelExit = proc.exit.bind(proc)
    const target: Record<string, unknown> = {}

    install(proc, target)
    kernelExit(0)
    let cellError: Error | undefined
    try {
      proc.exit(1)
    } catch (error) {
      if (error instanceof Error) cellError = error
      else throw error
    }

    expect(calls).toEqual([0])
    expect(target[JS_KERNEL_GUARD_GLOBAL]).toBe(true)
    expect(cellError).toBeInstanceOf(Error)
    expect(cellError?.name).toBe(PROCESS_EXIT_IN_CELL)
  })

  test("#given an imported module whose catch calls process.exit #when the guard is installed #then the exit becomes a thrown error and the original exit is not called", () => {
    const calls: number[] = []
    const proc: GuardProcess = {
      platform: "linux",
      exit(code?: number): never {
        calls.push(code ?? 0)
        return undefined as never
      },
    }
    install(proc, {})

    const imported = (): void => {
      try {
        throw new Error("node-agent: missing required environment variable BUNSHIN_HUB_URL")
      } catch {
        proc.exit(1)
      }
    }

    let caught: Error | undefined
    try {
      imported()
    } catch (error) {
      if (error instanceof Error) caught = error
      else throw error
    }

    expect(calls).toEqual([])
    expect(caught).toBeInstanceOf(Error)
    expect(caught?.name).toBe(PROCESS_EXIT_IN_CELL)
  })

  test("#given a Chrome-free macOS eval kernel with no OMO_BROWSER_ENGINE #when a cell calls new Bun.WebView() #then WebKit is blocked and redirects to withManagedChromium", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "omo-webview-guard-"))
    tempDirs.push(fakeHome)

    const constructed: unknown[] = []
    class FakeWebView {
      constructor(readonly options?: unknown) {
        constructed.push(options)
      }
    }
    const fakeBun: { WebView: new (options?: unknown) => unknown } = { WebView: FakeWebView }
    const target: Record<string, unknown> = { Bun: fakeBun }
    const proc: GuardProcess = {
      platform: "darwin",
      env: { HOME: fakeHome },
      getBuiltinModule: (id: string) => process.getBuiltinModule(id),
      exit(): never {
        return undefined as never
      },
    }

    install(proc, target)

    let caughtDefault: Error | undefined
    try {
      new fakeBun.WebView({ width: 1280, height: 900 })
    } catch (error) {
      if (error instanceof Error) caughtDefault = error
      else throw error
    }
    expect(caughtDefault).toBeInstanceOf(Error)
    expect(caughtDefault?.name).toBe(WEBKIT_BLOCKED_ON_CHROME_FREE_MAC)
    expect(caughtDefault?.message).toContain("withManagedChromium")
    expect(constructed).toHaveLength(0)

    let caughtExternal: Error | undefined
    try {
      new fakeBun.WebView({ url: "https://join.slack.com/t/dori-qa-sandbox/shared_invite/zt-00000000-test" })
    } catch (error) {
      if (error instanceof Error) caughtExternal = error
      else throw error
    }
    expect(caughtExternal?.name).toBe(WEBKIT_BLOCKED_ON_CHROME_FREE_MAC)
    expect(constructed).toHaveLength(0)

    new fakeBun.WebView({ backend: "chrome", width: 1280, height: 900 })
    new fakeBun.WebView({ url: "http://127.0.0.1:3000/" })
    new fakeBun.WebView({ url: "about:blank" })
    new fakeBun.WebView({ allowWebKit: true })
    expect(constructed).toHaveLength(4)
  })

  test("#given macOS with Chrome installed under user Applications #when a cell calls new Bun.WebView() #then it passes through", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "omo-webview-has-chrome-"))
    tempDirs.push(fakeHome)
    mkdirSync(join(fakeHome, "Applications", "Google Chrome.app"), { recursive: true })

    const constructed: unknown[] = []
    class FakeWebView {
      constructor(readonly options?: unknown) {
        constructed.push(options)
      }
    }
    const fakeBun: { WebView: new (options?: unknown) => unknown } = { WebView: FakeWebView }
    const proc: GuardProcess = {
      platform: "darwin",
      env: { HOME: fakeHome },
      getBuiltinModule: (id: string) => process.getBuiltinModule(id),
      exit(): never {
        return undefined as never
      },
    }

    install(proc, { Bun: fakeBun })
    new fakeBun.WebView({ width: 1280, height: 900 })
    expect(constructed).toHaveLength(1)
  })

  test("#given platform-scoped prelude documentation #when built for darwin vs linux #then only darwin includes the Chrome-free WebView guard token", () => {
    expect(jsKernelGuardDocumentation("darwin")).toContain(WEBKIT_BLOCKED_ON_CHROME_FREE_MAC)
    expect(jsKernelGuardDocumentation("linux")).not.toContain(WEBKIT_BLOCKED_ON_CHROME_FREE_MAC)
  })
})
