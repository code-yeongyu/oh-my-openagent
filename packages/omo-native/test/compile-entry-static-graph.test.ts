import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"

// omo#17922: both processes of every start evaluate the entry's static import graph, so a module only some command
// needs must be imported by the branch that runs it.

const native = resolve(import.meta.dir, "..")
const packages = resolve(native, "..")
const entry = join(native, "compile-entry.ts")

/** What a branch of the entry imports when it runs. None of it may be reachable by a static import. */
const LOADED_BY_THEIR_BRANCH = [
  "omo-native/account-cli.ts",
  "omo-native/bin/lib/daemon.js",
  "omo-native/bin/lib/daemon-force-stop.js",
  "omo-native/bin/lib/sdk-daemon.js",
  "omo-native/bin/lib/daemon-stop-port.js",
  "omo-native/bin/lib/doctor.js",
  "omo-native/bin/lib/setup-detect.js",
  "omo-native/bin/lib/setup-import.js",
  "omo-native/bin/lib/thread.js",
  "omo-native/compiled-diagnostic-runtime.ts",
  "omo-native/compiled-doctor.ts",
  "omo-native/compiled-rollback.ts",
  "omo-native/device-service-bootstrap-entry.ts",
  "omo-native/launch-prune.ts",
  "omo-native/loro-smoke.ts",
  "omo-native/remote-entry.ts",
  "omo-native/remote-topic.ts",
  "omo-native/service-auth-command.ts",
  "omo-native/sync-cli.ts",
] as const

/**
 * The omo modules in the graph; dependencies and the engine are left out, since an engine update may split its bundle
 * differently. It was 133 when the limit was set. Raise it only for a module that every start runs.
 */
const OWN_MODULE_LIMIT = 140

type Graph = { readonly inputs: Readonly<Record<string, { readonly imports: readonly Edge[] }>> }
type Edge = { readonly path: string; readonly kind: string; readonly external?: boolean }

const isOwn = (path: string): boolean => !path.includes("node_modules")
const label = (path: string): string => relative(packages, resolve(path)).split(sep).join("/")

/** Every module the entry reaches by static imports, with the module that first imported it. */
function staticGraph(graph: Graph, root: string, without?: string): ReadonlyMap<string, string | undefined> {
  const importedBy = new Map<string, string | undefined>([[root, undefined]])
  const queue = [root]
  for (const path of queue) {
    for (const edge of graph.inputs[path]?.imports ?? []) {
      if (edge.kind === "dynamic-import" || edge.external === true || graph.inputs[edge.path] === undefined) continue
      if (importedBy.has(edge.path) || (path === root && edge.path === without)) continue
      importedBy.set(edge.path, path)
      queue.push(edge.path)
    }
  }
  return importedBy
}

function chainTo(path: string, importedBy: ReadonlyMap<string, string | undefined>): string {
  const chain: string[] = []
  for (let at: string | undefined = path; at !== undefined; at = importedBy.get(at)) chain.unshift(label(at))
  return chain.join(" -> ")
}

/** The entry's own imports, each with the omo modules only it brings in, heaviest first. */
function costByImport(graph: Graph, root: string, all: ReadonlyMap<string, string | undefined>): string {
  const own = [...all.keys()].filter(isOwn)
  return [...new Set((graph.inputs[root]?.imports ?? []).map((edge) => edge.path))]
    .filter((path) => all.get(path) === root)
    .map((path) => {
      const rest = staticGraph(graph, root, path)
      return { path, only: own.filter((module) => !rest.has(module)).length }
    })
    .filter(({ only }) => only > 0)
    .sort((left, right) => right.only - left.only)
    .map(({ path, only }) => `${String(only).padStart(4)} ${label(path)}`)
    .join("\n")
}

const built = await Bun.build({ entrypoints: [entry], target: "bun", format: "esm", splitting: true, metafile: true })
const graph: Graph | undefined = built.metafile
if (graph === undefined) throw new Error("the bundler reported no module graph")
const root = Object.keys(graph.inputs).find((path) => label(path) === "omo-native/compile-entry.ts")
if (root === undefined) throw new Error("the module graph does not hold compile-entry.ts")
const reached = staticGraph(graph, root)

test("#given the compiled entry #when its static imports are followed #then no module of a single command is reached", () => {
  const byLabel = new Map(Object.keys(graph.inputs).map((path) => [label(path), path]))
  const offenders = LOADED_BY_THEIR_BRANCH.flatMap((name) => {
    const path = byLabel.get(name)
    // A renamed or removed command would otherwise pass here unseen.
    if (path === undefined) return [`${name} is not in the entry's graph at all: update LOADED_BY_THEIR_BRANCH`]
    return reached.has(path) ? [chainTo(path, reached)] : []
  })
  expect(offenders).toEqual([])
})

test("#given the compiled entry #when its static imports are followed #then the graph stays within its limit", () => {
  const own = [...reached.keys()].filter(isOwn)
  // The walk itself worked: far fewer modules than an ordinary start needs means a broken graph, not a lean one.
  expect(own.length).toBeGreaterThan(50)
  if (own.length > OWN_MODULE_LIMIT) {
    throw new Error(
      `every start would evaluate ${own.length} omo modules, over the limit of ${OWN_MODULE_LIMIT}. Import what only one command needs in its branch. Modules only this import brings in:\n${costByImport(graph, root, reached)}`,
    )
  }
})

// Each answer below is printed by the command's own module, reached through the entry's real branch.
test.each([
  [["loro-smoke"], "loro-smoke ok"],
  [["login", "--help"], "Sign in to OmO from this terminal"],
  [["logout", "--help"], "revoke this machine's device"],
  [["whoami", "--help"], "Show the current OmO device sign-in"],
  [["sync", "--help"], "End-to-end encrypted memory sync"],
  [["account", "--help"], "usage: omo account <command>"],
  [["remote", "--help"], "usage: omo remote <command>"],
  [["remote", "attach"], "usage: omo remote attach <device>/<session>"],
  [["remote", "topic"], "usage: omo remote topic send"],
  [["thread", "--help"], "usage: omo thread <list|send|read"],
  [
    ["daemon", "rollback-prepare"],
    process.platform === "win32" ? "a task host needs a unix socket" : "stores: 0 discovered",
  ],
  [["doctor"], "plugin manifest"],
  [["setup", "--dry-run"], "No OpenCode setup found"],
  [["__device-service-bootstrap"], "Sign in to OmO first"],
] as const)("#given `omo %p` #when it runs #then its own code answers", async (args, answer) => {
  const home = mkdtempSync(join(tmpdir(), "omo-entry-command-"))
  try {
    await using run = Bun.spawn([process.execPath, entry, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr] = await Promise.all([run.stdout.text(), run.stderr.text(), run.exited])
    expect(`${stdout}${stderr}`).toContain(answer)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
