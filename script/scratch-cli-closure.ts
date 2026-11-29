import { copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const SCRIPT_DIR = import.meta.dir
const REPO_ROOT = dirname(SCRIPT_DIR)

// A CLI test's scratch repo gets only the CLIs and the files they import, never all of script/ (~900 files):
// committing the whole tree in every case made setup cost grow with script/ and pushed a loaded Windows runner past
// the test budget inside `git add -A` (#15058, #11321).
const importClosure = (clis: readonly string[]): string[] => {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const seen = new Set<string>()
  const pending = clis.map((name) => join(SCRIPT_DIR, name))
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    // scanImports parses a module, which has no shebang line; a CLI's own `#!` line is not an import.
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))) {
      if (path.startsWith(".")) pending.push(Bun.resolveSync(path, dirname(file)))
    }
  }
  return [...seen]
}

export const cliClosureCopier = (clis: readonly string[]): ((dir: string) => void) => {
  const sources = importClosure(clis)
  return (dir) => {
    for (const source of sources) {
      const target = join(dir, relative(REPO_ROOT, source))
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
    }
  }
}
