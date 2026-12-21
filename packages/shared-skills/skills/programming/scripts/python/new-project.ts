#!/usr/bin/env bun
/**
 * Scaffold a new Python project with ultra-strict config from pyproject-strict.md.
 *
 * ─── How to run ───
 * 1. Install Bun: curl -fsSL https://bun.sh/install | bash
 * 2. Install uv:  curl -LsSf https://astral.sh/uv/install.sh | sh
 * 3. Run:
 *      bun run new-project.ts myproject
 *      bun run new-project.ts myproject --path ./workspace
 *      bun run new-project.ts myproject --lib   # library (publishable)
 * ──────────────────
 *
 * Creates via `uv init`, then injects basedpyright + ruff ALL + pytest config.
 * Exit codes: 0 created, 1 scaffold or uv failure, 2 usage error.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { assertNever, runTool } from "../shared/run-tool.ts"

const USAGE = `Usage: bun run new-project.ts <name> [--path <dir>] [--lib]

Arguments:
  name          Project name

Options:
  -p, --path    Parent directory (default: current dir)
  --lib         Create as publishable library (uv init --lib)
  -h, --help    Show this help`

const TOOL_CONFIG = `
[dependency-groups]
dev = [
    "basedpyright>=1.40",
    "ruff>=0.17",
    "pytest>=9.2",
    "pytest-cov>=7",
]

[tool.basedpyright]
typeCheckingMode = "all"
pythonVersion = "3.14"
pythonPlatform = "All"
include = ["src", "tests"]
exclude = ["**/__pycache__", "**/.venv", "**/build", "**/dist"]
reportUnusedCallResult = "warning"
reportUnnecessaryTypeIgnoreComment = "error"
reportUnusedVariable = "error"
reportMissingParameterType = "error"
reportPrivateUsage = "error"

[tool.ruff]
target-version = "py314"
line-length = 88
src = ["src", "tests"]

[tool.ruff.lint]
select = ["ALL"]
ignore = [
    "COM812",
    "D203",
    "D213",
    "CPY001",
    "FBT001",
    "FBT002",
    "TD002",
    "TD003",
    "FIX002",
]
fixable = ["ALL"]
unfixable = []

[tool.ruff.lint.per-file-ignores]
"tests/**/*.py" = ["S101", "ARG", "PLR2004", "SLF001", "D"]
"scripts/**/*.py" = ["T201", "INP001"]

[tool.ruff.lint.pydocstyle]
convention = "google"

[tool.ruff.lint.flake8-bugbear]
extend-immutable-calls = [
    "typer.Argument",
    "typer.Option",
    "fastapi.Depends",
    "fastapi.Query",
    "fastapi.Path",
    "fastapi.Body",
    "fastapi.Header",
    "fastapi.Cookie",
    "fastapi.File",
    "fastapi.Form",
]

[tool.ruff.format]
quote-style = "double"
indent-style = "space"
docstring-code-format = true
docstring-code-line-length = "dynamic"

[tool.pytest]
minversion = "9.0"
strict = true
testpaths = ["tests"]
addopts = ["-ra"]
filterwarnings = ["error"]
`

const GITIGNORE = `__pycache__/
*.py[cod]
*.so
.venv/
dist/
*.egg-info/
.coverage
htmlcov/
.basedpyright/
.ruff_cache/
`

type ProjectOptions = { readonly name: string; readonly path: string; readonly lib: boolean }

type Cli =
  | { readonly kind: "run"; readonly options: ProjectOptions }
  | { readonly kind: "help" }
  | { readonly kind: "usage"; readonly problem: string }

class ScaffoldError extends Error {
  constructor(
    readonly kind: "exists" | "uv-unavailable" | "uv-init-failed",
    message: string,
  ) {
    super(message)
    this.name = "ScaffoldError"
  }
}

function parseCli(): Cli {
  try {
    const { values, positionals } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        path: { type: "string", short: "p", default: "." },
        lib: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    })
    if (values.help) return { kind: "help" }
    const [name, ...extra] = positionals
    if (name === undefined || extra.length > 0) return { kind: "usage", problem: "expected exactly one project name" }
    return { kind: "run", options: { name, path: values.path, lib: values.lib } }
  } catch (error) {
    if (error instanceof TypeError) return { kind: "usage", problem: error.message }
    throw error
  }
}

function withoutDependencyGroups(pyproject: string): string {
  const kept: string[] = []
  let skipping = false
  for (const line of pyproject.split(/(?<=\n)/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith("[dependency-groups]")) {
      skipping = true
      continue
    }
    if (skipping && trimmed.startsWith("[")) skipping = false
    if (!skipping) kept.push(line)
  }
  return `${kept.join("").replace(/\n+$/, "")}\n`
}

function initProject(projectDir: string, lib: boolean): void {
  const init = runTool("uv", ["init", lib ? "--lib" : "--app", projectDir])
  switch (init.kind) {
    case "ok":
      return
    case "unavailable":
      throw new ScaffoldError(
        "uv-unavailable",
        `uv could not be started (${init.reason}); install it: curl -LsSf https://astral.sh/uv/install.sh | sh`,
      )
    case "failed":
      throw new ScaffoldError("uv-init-failed", `uv init failed: ${init.stderr}`)
    default:
      return assertNever(init)
  }
}

function addDevTools(projectDir: string): void {
  const added = runTool("uv", ["add", "--dev", "basedpyright", "ruff", "pytest", "pytest-cov"], projectDir)
  switch (added.kind) {
    case "ok":
      return
    case "unavailable":
      console.error(`warn: uv add --dev could not start (${added.reason}); run it once uv is reachable`)
      return
    case "failed":
      console.error(`warn: uv add --dev failed; pyproject.toml still lists the dev tools:\n${added.stderr}`)
      return
    default:
      return assertNever(added)
  }
}

function scaffold({ name, path, lib }: ProjectOptions): void {
  const projectDir = join(path, name)
  if (existsSync(projectDir)) throw new ScaffoldError("exists", `${projectDir} already exists`)
  initProject(projectDir, lib)

  const pyprojectPath = join(projectDir, "pyproject.toml")
  writeFileSync(pyprojectPath, withoutDependencyGroups(readFileSync(pyprojectPath, "utf8")) + TOOL_CONFIG)
  addDevTools(projectDir)

  mkdirSync(join(projectDir, "tests"), { recursive: true })
  appendFileSync(join(projectDir, "tests", "__init__.py"), "")
  writeFileSync(join(projectDir, ".gitignore"), GITIGNORE)

  const srcDir = join(projectDir, "src", name.replaceAll("-", "_"))
  if (existsSync(srcDir)) {
    writeFileSync(join(srcDir, "__init__.py"), '"""Project package."""\n')
    if (lib) appendFileSync(join(srcDir, "py.typed"), "")
  }

  console.log(`✓ Created: ${projectDir}`)
  console.log(`  cd ${name} && uv sync && uv run basedpyright . && uv run ruff check .`)
}

function main(): number {
  const cli = parseCli()
  switch (cli.kind) {
    case "help":
      console.log(USAGE)
      return 0
    case "usage":
      console.error(`Error: ${cli.problem}\n\n${USAGE}`)
      return 2
    case "run":
      break
    default:
      return assertNever(cli)
  }
  try {
    scaffold(cli.options)
    return 0
  } catch (error) {
    if (error instanceof ScaffoldError) {
      console.error(`Error: ${error.message}`)
      return 1
    }
    throw error
  }
}

process.exit(main())
