// Test selection happens after platform selection. A test that imports a changed file can
// expand the test list on an already selected OS, but cannot add another OS.
import { posix } from "node:path"
import { buildImportGraph } from "./ci-platform-reach.mjs"

const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const stem = (path) => path.replace(/\.[cm]?[jt]sx?$/, "")

function indexTests(graph) {
  const byDirectory = new Map()
  for (const file of graph.forward.keys()) {
    if (!testFile.test(file)) continue
    const dir = posix.dirname(file)
    if (!byDirectory.has(dir)) byDirectory.set(dir, [])
    byDirectory.get(dir).push(file)
  }
  return byDirectory
}

function relatedFiles(graph, byDirectory, source) {
  if (!graph.forward.has(source)) return []
  const tests = new Set()
  const queue = new Set([source])
  for (const file of queue) {
    if (testFile.test(file)) tests.add(file)
    else for (const importer of graph.reverse.get(file) ?? []) queue.add(importer)
  }
  // CLI tests often spawn a file instead of importing it. Check sibling test directories
  // as well as colocated tests. Bundled entry points may only be exercised by their directory's suite.
  const dir = posix.dirname(source)
  const siblings = byDirectory.get(dir) ?? []
  const base = posix.basename(stem(source)) + "."
  for (const file of siblings) if (posix.basename(file).startsWith(base)) tests.add(file)
  for (const name of ["test", "tests", "__tests__"]) {
    for (const parent of [dir, posix.dirname(dir)]) {
      const peers = byDirectory.get(posix.join(parent, name)) ?? []
      for (const file of peers) if (posix.basename(file).startsWith(base)) tests.add(file)
    }
  }
  if (!tests.size) return siblings
  return [...tests]
}

// The full shards stage compiled executables and their helpers. A test can reach
// a builder through fixtures or re-exports even when the changed file is pure.
// Spawning a builder by filename or reading a staged executable has no import edge.
const builder = /["'`](?:[^"'\n`]*\/)?build-[\w-]+\.[cm]?[jt]s["'`]/
const compiledOutput = /\btarget\/(?:[\w-]+\/)?release\/|\bOMO_\w+_(?:BINARY|TARGET_DIR)\b/

function needsBuild(graph, tests) {
  const reached = new Set(tests)
  for (const file of reached) {
    if (/^script\/build(?:-|\.)/.test(file) && !testFile.test(file)) return true
    const text = graph.readFile(graph.root, file)
    if (text === undefined || builder.test(text) || compiledOutput.test(text)) return true
    for (const dependency of graph.forward.get(file) ?? []) reached.add(dependency)
  }
  return false
}

// A null entry means full coverage. Never substitute an empty set for a required run.
// Leave headroom for Windows' environment and command-line limits.
export function relatedTests(inputs, makeGraph = () => buildImportGraph(process.cwd())) {
  /** @type {Record<string, string[] | null>} */
  const plan = { macos: null, windows: null }
  let graph
  let byDirectory
  const files = new Map()
  for (const os of ["macos", "windows"]) {
    const sources = inputs[os]
    if (!sources?.length || sources.includes(null)) continue
    graph ??= makeGraph()
    byDirectory ??= indexTests(graph)
    const tests = new Set()
    for (const source of sources) {
      if (!files.has(source)) files.set(source, relatedFiles(graph, byDirectory, source))
      const related = files.get(source)
      if (!related.length) {
        tests.clear()
        break
      }
      for (const test of related) tests.add(test)
    }
    const paths = [...tests].sort()
    if (
      paths.length &&
      JSON.stringify(paths).length < 16000 &&
      paths.every(safeTestPath) &&
      !needsBuild(graph, paths)
    ) {
      plan[os] = paths
    }
  }
  return plan
}

export function safeTestPath(path) {
  return (
    typeof path === "string" &&
    testFile.test(path) &&
    /^[a-zA-Z0-9_@.-][a-zA-Z0-9_@./-]*$/.test(path) &&
    !path.split("/").some((part) => part === ".." || part === "." || !part)
  )
}
