import { execSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { expect, test } from "bun:test"

import { runCategoryChildren } from "../../manager/__fixtures__/designated-child"
import { cleanupProjects } from "../../manager/__fixtures__/manager-fakes"
import { chainIds } from "../../manager/__fixtures__/model-chain-ids"
import { diagTree, type ModelChainWorld, type RunnerKind } from "../../manager/__fixtures__/model-chain-world"

type Diag = { root: string; stamps: string[]; leftAtRm: string[] }

function registry(): Diag[] {
  return Reflect.get(globalThis, Symbol.for("diag16736")) ?? []
}

function senpiProcesses(): string {
  if (process.platform !== "win32") return execSync("ps -eo pid,ppid,args | grep -F rpc-entry | grep -v grep || true").toString()
  return execSync(
    `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*senpi*' -or $_.CommandLine -like '*rpc-entry*' } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }"`,
  ).toString()
}

async function oneCase(kind: RunnerKind, pair: boolean): Promise<string> {
  const { primary, second, parent, opus55 } = chainIds(kind)
  const scripts = { [primary]: ["quota"], [second]: ["quota"], [opus55]: ["quota"] } as const
  const userFallbackChains = { [primary]: [parent, second], [opus55]: [parent, second] }
  let world: ModelChainWorld | undefined
  try {
    await runCategoryChildren(
      pair
        ? [
            { runner: kind, category: "unspecified-low", chain: [primary, second], scripts, userFallbackChains },
            { runner: kind, category: "deep", chain: [opus55], scripts, userFallbackChains },
          ]
        : [{ runner: kind, category: "deep", chain: [primary], scripts, userFallbackChains }],
      (adopted) => {
        world = adopted
      },
    )
  } finally {
    await world?.dispose()
  }
  if (world === undefined) throw new Error("no world")
  return dirname(world.settingsPath).replace(/[\\/]agent$/, "")
}

test("DIAG #16736 model-chain roots stay removed", async () => {
  const leakedAll: unknown[] = []
  for (let round = 1; round <= 30; round++) {
  const kinds: [RunnerKind, boolean][] = [
    ["host", true],
    ["host", true],
    ["host", false],
    ["process", false],
    ["process", true],
    ["in-process", false],
  ]
  const roots = await Promise.all(kinds.map(([kind, pair]) => oneCase(kind, pair)))
  cleanupProjects()
  const disposedAt = Date.now()
  console.log("DIAG16736 PROCS-AFTER-DISPOSE\n" + senpiProcesses())
  const seen = new Map<string, string[]>()
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    for (const root of roots) if (existsSync(root) && !seen.has(root)) seen.set(root, [`${Date.now() - disposedAt}ms`, ...diagTree(root)])
    await Bun.sleep(50)
  }
  const diags = registry().filter((entry) => roots.includes(entry.root))
  const leaked = roots.filter((root) => existsSync(root) || seen.has(root))
  for (const root of leaked) {
    console.log(
      "DIAG16736 LEAK " +
        JSON.stringify({
          root,
          kind: kinds[roots.indexOf(root)],
          existsNow: existsSync(root),
          seen: seen.get(root),
          treeNow: existsSync(root) ? diagTree(root) : [],
          dispose: diags.find((entry) => entry.root === root),
        }),
    )
  }
  if (leaked.length > 0) console.log("DIAG16736 PROCS-AT-LEAK\n" + senpiProcesses())
  console.log(`DIAG16736 ROUND ${round} roots=${roots.length} leaked=${leaked.length}`)
  leakedAll.push(...leaked)
  }
  expect(leakedAll).toEqual([])
}, 2_700_000)
