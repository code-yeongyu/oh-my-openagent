// Run by codemode-entry-bundle.test.ts in a process and home of its own: loads the staged codemode package through the
// engine's extension loader, as a start does, and runs one cell in a kernel started from it. Prints one JSON line.
import { join } from "node:path"
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@code-yeongyu/senpi"

const [packageDir, root, request] = process.argv.slice(2)
if (packageDir === undefined || root === undefined || request === undefined) throw new Error("missing arguments")
const cwd = join(root, "work")
const agentDir = join(root, "agent")

const settingsManager = SettingsManager.inMemory()
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  additionalExtensionPaths: [packageDir],
  // The engine adds its installed codemode by itself; only the staged one may answer.
  extensionsOverride: (loaded) => ({
    ...loaded,
    extensions: loaded.extensions.filter((extension) => extension.path.startsWith(packageDir)),
  }),
})
await resourceLoader.reload()
const extensions = resourceLoader.getExtensions().extensions
const beforeSession = extensions.map((extension) => ({ path: extension.path, tools: [...extension.tools.keys()] }))

const { session } = await createAgentSession({
  cwd,
  agentDir,
  settingsManager,
  resourceLoader,
  sessionManager: SessionManager.inMemory(cwd),
})
await session.bindExtensions({})
const evalTool = session.agent.state.tools.find((tool) => tool.name === "eval")
if (evalTool === undefined) throw new Error("the session has no eval tool")
const result = await evalTool.execute("cell", JSON.parse(request))
process.stdout.write(`${JSON.stringify({ beforeSession, content: result.content })}\n`)
process.exit(0)
