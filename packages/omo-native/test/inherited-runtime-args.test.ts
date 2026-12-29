import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, test } from "bun:test"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const source = (path: string) => JSON.stringify(fileURLToPath(new URL(`../../${path}`, import.meta.url)))

test("#given a process the launcher started with runtime options #when it starts omo or the engine again #then each start gets them", () => {
  // given: an omo.js that answers with the options it was started with
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-inherited-args-")))
  roots.push(root)
  const [config, tsconfig, omo, probe] = ["own.toml", "own.json", "omo.js", "probe.ts"].map((name) => join(root, name))
  writeFileSync(config ?? "", "")
  writeFileSync(tsconfig ?? "", "{}")
  // It reads its input to the end, as the real omo does: a caller still writing would otherwise get EPIPE.
  writeFileSync(
    omo ?? "",
    "await Bun.stdin.text()\nconsole.log(JSON.stringify({ state: 'seen', notice: process.execArgv.join(' ') }))\n",
  )
  writeFileSync(
    probe ?? "",
    `
import { omoRunner } from ${source("omo-senpi/src/components/remote/tui/run-omo.ts")}
import { runBootstrapWorker } from ${source("omo-senpi/src/components/device-service/runner.ts")}
import { launcherSignInProcess } from ${source("omo-senpi/src/components/omo-sdk/account/sign-in-process.ts")}
import { resolveSenpiLaunch } from ${source("omo-senpi/src/components/memory/worker/senpi-command.ts")}
import { backgroundRemote } from ${source("omo-native/remote-background-enable.ts")}
const omo = ${JSON.stringify(omo)}
const seen: Record<string, string | undefined> = {}
seen.remote = JSON.parse((await omoRunner(omo)(["remote"], { deadlineMs: 15_000 })).stdout).notice
seen.deviceService = (await runBootstrapWorker(omo))?.notice
const line = Promise.withResolvers<string>()
await launcherSignInProcess(omo)?.({ args: ["login"], stdin: "", env: process.env, onLine: line.resolve, signal: new AbortController().signal })
seen.login = JSON.parse(await line.promise).notice
backgroundRemote(omo, { spawn: (_command, args) => { seen.remoteStart = args.slice(0, args.indexOf(omo)).join(" "); return { once() {}, unref() {} } } })("enable")
const runtime = { isBunBinary: false, isCompiledEngine: false, execPath: process.execPath, platform: process.platform, argv: process.argv, resolveInstalledCli: () => "/engine/cli.js" }
seen.memory = resolveSenpiLaunch({ PATH: "" }, runtime).prefixArgs.slice(0, -1).join(" ")
console.log(JSON.stringify(seen))
`,
  )
  const options = [`--config=${config}`, "--no-env-file", `--tsconfig-override=${tsconfig}`]

  // when
  const result = spawnSync(process.execPath, [...options, probe ?? ""], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  })

  // then
  expect(result.stderr).toBe("")
  const line = options.join(" ")
  expect(JSON.parse(result.stdout)).toEqual({
    remote: line,
    deviceService: line,
    login: line,
    remoteStart: line,
    memory: line,
  })
})
