import { describe, expect, it, onTestFinished, spyOn } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdtempSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { testTempCwd } from "../../../test-support/temp-dir"
import { toolCallStart } from "../task/tool-call-start.test-support"
import { SENPI_ULTRAWORK_DIRECTIVE } from "./generated-directive"
import {
  cleanUpReloadRun,
  ownsHostSocket,
  RELOAD_CLEANUP_HOOK_TIMEOUT_MS,
  type ReloadHost,
  reloadRootParent,
} from "./packaged-reload-cleanup.test-support"
import { dispatchInput, sessionEventCtx } from "./ultrawork.test-support"

describe("omo-senpi ultrawork packaged reload", () => {
  it("#given the packaged extension reloaded uncached #when the same session triggers on the second load #then injects the reminder not the full directive", async () => {
    // The full plugin also warms a real task host once the session starts a delegating call (#15558). Own its short
    // socket/temp root, observe each warmup's directory removal, and retain its spawn handle (#9766).
    const root = mkdtempSync(join(reloadRootParent(), "omo-ulw-reload-"))
    const hosts: ReloadHost[] = []
    const otherChildren: Promise<void>[] = []
    const sessions: FakeExtensionAPI[] = []
    const pinned = {
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      OMO_CODING_AGENT_DIR: join(root, "agent"),
      OMO_RPC_SHARD_ROOT: join(root, "shards"),
    }
    const previous = Object.fromEntries(Object.keys(pinned).map((name) => [name, process.env[name]]))
    const restores: Array<() => void> = [
      () => {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      },
    ]
    onTestFinished(
      () =>
        cleanUpReloadRun({
          root,
          shutdowns: sessions.map((pi) => () => pi.dispatch("session_shutdown", {})),
          hosts,
          restore: () => {
            for (const restore of restores) restore()
          },
        }),
      { timeout: RELOAD_CLEANUP_HOOK_TIMEOUT_MS },
    )
    // Children started without a cwd inherit the temp one, and Windows refuses to remove a live process's working
    // directory: the extension lists processes at startup and does not wait for it (PowerShell on Windows). So these run
    // in order after the cleanup above has stopped the hosts: every other child exits, then the directory goes. It is
    // created before the TMPDIR pin, outside root.
    onTestFinished(() => Promise.all(otherChildren).then(() => undefined), { timeout: RELOAD_CLEANUP_HOOK_TIMEOUT_MS })
    testTempCwd("omo-ulw-reload-cwd-")
    const trackChild = (child: childProcess.ChildProcess): void => {
      otherChildren.push(
        new Promise((resolve) => {
          child.once("exit", () => resolve())
          child.once("error", () => resolve())
        }),
      )
    }
    Object.assign(process.env, pinned)
    // The warmups below are observed by their directory, which warmTaskHost creates under os.tmpdir(). If an earlier
    // file detached process.env, the pin never reaches os.tmpdir() and the wait would hang until the body timeout (#10846).
    expect(tmpdir()).toBe(root)
    const spawn = childProcess.spawn
    const spawnSpy = spyOn(childProcess, "spawn")
    restores.push(() => spawnSpy.mockRestore())
    spawnSpy.mockImplementation(
      new Proxy(spawn, {
        apply(target, thisArg, args) {
          const child: childProcess.ChildProcess = Reflect.apply(target, thisArg, args)
          if (ownsHostSocket(args[1], root)) {
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
            hosts.push({ child, exited })
          } else trackChild(child)
          return child
        },
      }),
    )
    const execFile = childProcess.execFile
    const execFileSpy = spyOn(childProcess, "execFile")
    restores.push(() => execFileSpy.mockRestore())
    execFileSpy.mockImplementation(
      new Proxy(execFile, {
        apply(target, thisArg, args) {
          const child: childProcess.ChildProcess = Reflect.apply(target, thisArg, args)
          trackChild(child)
          return child
        },
      }),
    )
    const warmups = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let completedWarmups = 0
    const remove = fs.rm
    const rmSpy = spyOn(fs, "rm")
    restores.push(() => rmSpy.mockRestore())
    rmSpy.mockImplementation(async (...args: Parameters<typeof remove>) => {
      await remove(...args)
      const path = args[0]
      if (typeof path === "string" && path.startsWith(`${root}/`) && basename(path).startsWith("omo-host-warmup-")) {
        warmups[completedWarmups++]?.resolve()
      }
    })

    // A query-suffixed relative import reproduces Senpi's uncached Jiti importer:
    // Bun keys its module cache on the full specifier (a file URL drops the query).
    const loadPackagedExtension = async (reload: number): Promise<(pi: unknown) => Promise<void>> => {
      const module = (await import(`../../../plugin/extensions/omo.js?reload=${reload}`)) as {
        default: (pi: unknown) => Promise<void>
      }
      return module.default
    }
    const ctx = { ...sessionEventCtx("session-reload"), cwd: root }
    const piBeforeReload = new FakeExtensionAPI()
    piBeforeReload.cwd = root
    sessions.push(piBeforeReload)
    await (
      await loadPackagedExtension(1)
    )(piBeforeReload)
    await piBeforeReload.dispatch("session_start", {}, ctx)
    await dispatchInput(piBeforeReload, "ulw first pass")
    await piBeforeReload.dispatch("message_update", toolCallStart("task"), ctx)
    if (process.platform !== "win32") await warmups[0]?.promise
    const firstInjection = piBeforeReload.messages.find(
      (call) => call.message["customType"] === "omo-ultrawork:directive",
    )
    expect(firstInjection?.message["content"]).toBe(SENPI_ULTRAWORK_DIRECTIVE)

    // Reload the entire packaged extension for the same session, whose transcript
    // already contains the directive, and await this registration's own warmup.
    const piAfterReload = new FakeExtensionAPI()
    piAfterReload.cwd = root
    sessions.push(piAfterReload)
    await (
      await loadPackagedExtension(2)
    )(piAfterReload)
    await piAfterReload.dispatch("session_start", {}, ctx)
    await dispatchInput(piAfterReload, "ulw keep going")
    await piAfterReload.dispatch("message_update", toolCallStart("task"), ctx)
    if (process.platform !== "win32") await warmups[1]?.promise
    if (process.platform !== "win32") expect(hosts).toHaveLength(1)

    const reinjection = piAfterReload.messages.find((call) => call.message["customType"] === "omo-ultrawork:directive")
    const content = reinjection?.message["content"]
    if (typeof content !== "string") throw new Error("expected one ultrawork injection after reload")
    expect(content.length).toBeLessThan(400)
    expect(content).not.toContain("<ultrawork-mode>")
  }, 90_000)
})
