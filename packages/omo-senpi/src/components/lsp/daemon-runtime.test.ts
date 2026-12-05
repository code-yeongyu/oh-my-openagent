import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { lspInstallDecisionsPath, userLspConfigPath } from "./config-paths"
import { callPackagedDaemonTool } from "./daemon-tool-client"
import { resolveSenpiDaemonRuntime, resolveSenpiPackagedDaemonRuntime } from "./daemon-runtime"

const tempDirs: string[] = []

async function makePackagedExtensionFixture(): Promise<{
  readonly extensionPath: string
  readonly cliPath: string
  readonly distPath: string
}> {
  const pluginRoot = await mkdtemp(join(tmpdir(), "omo-senpi-packaged-runtime-"))
  tempDirs.push(pluginRoot)
  const extensionPath = join(pluginRoot, "extensions", "omo.js")
  const distPath = join(pluginRoot, "runtime", "lsp-daemon", "dist")
  const cliPath = join(distPath, "cli.js")
  await mkdir(join(pluginRoot, "extensions"), { recursive: true })
  await mkdir(distPath, { recursive: true })
  await writeFile(extensionPath, "export default {}\n", "utf8")
  await writeFile(cliPath, "console.log('daemon')\n", "utf8")
  await writeFile(
    join(pluginRoot, "runtime", "lsp-daemon", "dist", "package.json"),
    JSON.stringify({ name: "@code-yeongyu/lsp-daemon", version: "0.1.0", type: "module" }),
    "utf8",
  )
  return { extensionPath, cliPath, distPath }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("Senpi packaged daemon runtime resolver", () => {
  test("#given a shipped extension path #when resolving daemon runtime #then CLI and version are paired from plugin-local runtime", async () => {
    // given
    const fixture = await makePackagedExtensionFixture()

    // when
    const runtime = resolveSenpiPackagedDaemonRuntime(pathToFileURL(fixture.extensionPath).href)

    // then
    expect(runtime).toEqual({ cliPath: fixture.cliPath, version: "0.1.0" })
  })

  test("#given a shipped daemon client #when an LSP tool executes #then canonical alias, signal, and Senpi .omo-first context are forwarded", async () => {
    // given
    const fixture = await makePackagedExtensionFixture()
    await writeFile(
      join(fixture.distPath, "client.js"),
      [
        "export async function callToolViaDaemon(name, args, options) { return { content: [{ type: 'text', text: JSON.stringify({ name, args, context: options.context, signalAborted: options.signal?.aborted === true, signalReason: options.signal?.reason }) }] } }",
      ].join("\n"),
      "utf8",
    )
    const projectDir = await mkdtemp(join(tmpdir(), "omo-senpi-context-project-"))
    const homeDir = await mkdtemp(join(tmpdir(), "omo-senpi-context-home-"))
    tempDirs.push(projectDir, homeDir)
    const signal = AbortSignal.abort("test-abort")

    // when
    const result = await callPackagedDaemonTool(
      "lsp_goto_definition",
      { filePath: "x.ts", line: 1, character: 0 },
      { cwd: projectDir, homeDir, signal },
      pathToFileURL(fixture.extensionPath).href,
    )

    // then
    expect(result?.content[0]?.text).toBe(
      JSON.stringify({
        name: "goto_definition",
        args: { filePath: "x.ts", line: 1, character: 0 },
        context: {
          cwd: realpathSync(resolve(projectDir)),
          projectConfigPaths: [
            join(realpathSync(resolve(projectDir)), ".omo", "lsp-client.json"),
            join(realpathSync(resolve(projectDir)), ".pi", "lsp-client.json"),
          ],
          userConfigPath: join(resolve(homeDir), ".omo", "lsp-client.json"),
          installDecisionsPath: join(resolve(homeDir), ".omo", "lsp-install-decisions.json"),
          capabilities: { installDecisionTool: false },
        },
        signalAborted: true,
        signalReason: "test-abort",
      }),
    )
  })

  test("#given whitespace HOME input #when building a daemon context #then user config stays under the actual home directory", async () => {
    const fixture = await makePackagedExtensionFixture()
    await writeFile(
      join(fixture.distPath, "client.js"),
      "export async function callToolViaDaemon(_name, _args, options) { return { content: [{ type: 'text', text: JSON.stringify(options.context) }] } }\n",
      "utf8",
    )
    const projectDir = await mkdtemp(join(tmpdir(), "omo-senpi-home-project-"))
    tempDirs.push(projectDir)

    const result = await callPackagedDaemonTool(
      "lsp_diagnostics",
      {},
      { cwd: projectDir, env: { HOME: "   " } },
      pathToFileURL(fixture.extensionPath).href,
    )

    const context = JSON.parse(result.content[0]?.text ?? "null") as {
      userConfigPath: string
      installDecisionsPath: string
    }
    expect(context.userConfigPath).toBe(userLspConfigPath(userHomeDir()))
    expect(context.installDecisionsPath).toBe(lspInstallDecisionsPath(userHomeDir()))
  })

  test("#given all six Senpi LSP names #when executing through the packaged client #then canonical Core tool names are used", async () => {
    // given
    const fixture = await makePackagedExtensionFixture()
    await writeFile(
      join(fixture.distPath, "client.js"),
      "export async function callToolViaDaemon(name) { return { content: [{ type: 'text', text: name }] } }\n",
      "utf8",
    )

    const cases = [
      ["lsp_diagnostics", "diagnostics"],
      ["lsp_goto_definition", "goto_definition"],
      ["lsp_find_references", "find_references"],
      ["lsp_symbols", "symbols"],
      ["lsp_prepare_rename", "prepare_rename"],
      ["lsp_rename", "rename"],
    ] as const

    // when
    const results = []
    for (const [senpiName] of cases) {
      results.push(await callPackagedDaemonTool(senpiName, {}, {}, pathToFileURL(fixture.extensionPath).href))
    }

    // then
    expect(results.map((result) => result?.content[0]?.text)).toEqual(cases.map(([, coreName]) => coreName))
  })
  test("#given daemon runtime overrides #when resolved #then the shared daemon contract is enforced", async () => {
    const fixture = await makePackagedExtensionFixture()
    const packagedRuntime = { cliPath: fixture.cliPath, version: "0.1.0" }
    const overrideCli = join(fixture.distPath, "override-cli.js")
    await writeFile(overrideCli, "export {}\n", "utf8")

    expect(
      resolveSenpiDaemonRuntime(
        {
          OMO_LSP_DAEMON_CLI: overrideCli,
          OMO_LSP_DAEMON_VERSION: "9.8.7",
        },
        packagedRuntime,
      ),
    ).toEqual({ cliPath: overrideCli, version: "9.8.7" })
    expect(() =>
      resolveSenpiDaemonRuntime(
        {
          OMO_LSP_DAEMON_CLI: overrideCli,
        },
        packagedRuntime,
      ),
    ).toThrow("must be set together")
    expect(() =>
      resolveSenpiDaemonRuntime(
        {
          OMO_LSP_DAEMON_CLI: "relative-cli.js",
          OMO_LSP_DAEMON_VERSION: "9.8.7",
        },
        packagedRuntime,
      ),
    ).toThrow("absolute path")
    expect(() =>
      resolveSenpiDaemonRuntime(
        {
          OMO_LSP_DAEMON_CLI: fixture.distPath,
          OMO_LSP_DAEMON_VERSION: "9.8.7",
        },
        packagedRuntime,
      ),
    ).toThrow("regular file")
    expect(() =>
      resolveSenpiDaemonRuntime(
        {
          OMO_LSP_DAEMON_CLI: overrideCli,
          OMO_LSP_DAEMON_VERSION: "invalid version",
        },
        packagedRuntime,
      ),
    ).toThrow("must match")
  })
})
