#!/usr/bin/env bun
// allow: SIZE_OK single AST traversal owns all no-excuse rules.
/**
 * Check TypeScript files for no-excuse violations.
 *
 * Rules:
 *   no-any-assertion       - `as any`
 *   no-unknown-assertion    - `as unknown`
 *   no-ts-ignore            - `@ts-ignore` comments
 *   no-ts-expect-error      - `@ts-expect-error` comments
 *   no-enum                 - `enum` declarations
 *   no-non-null-assertion   - `x!` postfix operator
 *   no-throw-literal        - `throw "string"` / `throw 123`
 *   no-mutable-export       - `export let` / `export var`
 *   no-any-annotation       - `: any` in annotations (opt out: `// no-excuse-ok: any`)
 *   no-explicit-any-return  - `(): any` return types (opt out: `// no-excuse-ok: any`)
 *   empty-catch             - `catch { }` or `catch (e) { }` with empty body
 *   catch-without-narrowing - catch block that uses error without instanceof narrowing
 *   oversized-file          - more than 250 pure LOC without a SIZE_OK marker
 *
 * Usage:
 *   bun run scripts/check-no-excuse-rules.ts <file-or-dir>...
 *
 * The `typescript` package is resolved from the caller project (process.cwd()),
 * not from this script's location, so the script works when executed from an
 * installed skill-cache path (e.g. ~/.codex/...) against a project checkout.
 *
 * Exit codes:
 *   0 - no violations
 *   1 - violations found
 *   2 - input error
 */

import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import type * as tsTypes from "typescript/ast"

type TsApiModule = typeof import("typescript/async")
type TsAstModule = typeof import("typescript/ast")
type TsModule = {
  readonly api: TsApiModule
  readonly ast: TsAstModule
  readonly tsc?: TsCompilerLaunch
}

type TsCompilerLaunch = {
  readonly executable: string
  readonly args: readonly string[]
}

function loadCompilerLaunch(
  resolve: (request: string) => string,
  load: (request: string) => unknown,
): TsCompilerLaunch | undefined {
  try {
    const typescriptDir = path.dirname(resolve("typescript/package.json"))
    const nodeProcess = load(path.join(typescriptDir, "dist/api/nodeProcess.js"))
    const options = load(path.join(typescriptDir, "dist/api/options.js"))
    if (
      typeof nodeProcess !== "object" ||
      nodeProcess === null ||
      !("getDefaultExePath" in nodeProcess) ||
      typeof nodeProcess.getDefaultExePath !== "function" ||
      typeof options !== "object" ||
      options === null ||
      !("getAPIProcessArgs" in options) ||
      typeof options.getAPIProcessArgs !== "function"
    ) {
      return undefined
    }
    const executable: unknown = nodeProcess.getDefaultExePath()
    const args: unknown = options.getAPIProcessArgs({ cwd: process.cwd() }, true)
    if (typeof executable !== "string" || !Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
      return undefined
    }
    return { executable, args }
  } catch {
    return undefined
  }
}

function loadTypescriptFromCaller(): TsModule {
  // A static import resolves from this script's installed skill-cache path
  // instead of the caller project. Resolve each TypeScript 7 API subpath from
  // the caller so the script uses the project it audits.
  const callerRequire = createRequire(path.join(process.cwd(), "no-excuse-anchor.cjs"))
  try {
    // Look before requiring: without a node_modules folder Bun would auto-install the package into its global cache,
    // where TypeScript 7 cannot find its platform binary.
    const lookupDirs = callerRequire.resolve.paths("typescript") ?? []
    if (!lookupDirs.some((dir) => fs.existsSync(path.join(dir, "typescript")))) return reportMissingTypescript()
    const api: Partial<TsApiModule> = callerRequire("typescript/async")
    const ast: Partial<TsAstModule> = callerRequire("typescript/ast")
    if (typeof api.API === "function" && typeof ast.isAsExpression === "function") {
      const tsc = loadCompilerLaunch(
        (request) => callerRequire.resolve(request),
        (request) => callerRequire(request),
      )
      return { api: api as TsApiModule, ast: ast as TsAstModule, tsc }
    }
  } catch {
    return reportMissingTypescript()
  }
  return reportMissingTypescript()
}

function reportMissingTypescript(): never {
  console.error(
    `error: cannot resolve "typescript" from the caller project (${process.cwd()}). ` +
      "Install it in the project being checked (e.g. `bun add -d typescript`) and re-run.",
  )
  process.exit(2)
}

const typescript = loadTypescriptFromCaller()
const ts = typescript.ast

type RuleId =
  | "no-any-assertion"
  | "no-unknown-assertion"
  | "no-ts-ignore"
  | "no-ts-expect-error"
  | "no-enum"
  | "no-non-null-assertion"
  | "no-throw-literal"
  | "no-mutable-export"
  | "no-any-annotation"
  | "no-explicit-any-return"
  | "empty-catch"
  | "catch-without-narrowing"
  | "oversized-file"

type Violation = {
  readonly ruleId: RuleId
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly message: string
}

const INCLUDED_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"])
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "build",
  "node_modules",
])

const OPT_OUT_RE = /\/\/\s*no-excuse-ok:\s*any/
const CATCH_OK_RE = /\/\/\s*no-excuse-ok:\s*catch/
const SIZE_OK_RE = /\/\/\s*allow:\s*SIZE_OK\b/
const PURE_LOC_LIMIT = 250

function pureLoc(source: string): number {
  let inBlockComment = false
  let count = 0
  for (const line of source.split(/\r?\n/)) {
    let code = ""
    let offset = 0
    while (offset < line.length) {
      if (inBlockComment) {
        const end = line.indexOf("*/", offset)
        if (end < 0) break
        inBlockComment = false
        offset = end + 2
        continue
      }
      const blockStart = line.indexOf("/*", offset)
      const lineStart = line.indexOf("//", offset)
      if (lineStart >= 0 && (blockStart < 0 || lineStart < blockStart)) {
        code += line.slice(offset, lineStart)
        break
      }
      if (blockStart < 0) {
        code += line.slice(offset)
        break
      }
      code += line.slice(offset, blockStart)
      const end = line.indexOf("*/", blockStart + 2)
      if (end < 0) {
        inBlockComment = true
        break
      }
      offset = end + 2
    }
    if (code.trim()) count++
  }
  return count
}

function hasSizeMarker(source: string): boolean {
  return source
    .split(/\r?\n/)
    .slice(0, 10)
    .some((line) => SIZE_OK_RE.test(line))
}

function isIncludedFile(filePath: string): boolean {
  return INCLUDED_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

function isDeclarationFile(filePath: string): boolean {
  return filePath.endsWith(".d.ts") || filePath.endsWith(".d.mts") || filePath.endsWith(".d.cts")
}

function discoverFiles(inputs: string[]): string[] {
  const files: string[] = []
  for (const input of inputs) {
    const resolved = path.resolve(input)
    if (!fs.existsSync(resolved)) {
      console.error(`Path does not exist: ${resolved}`)
      process.exit(2)
    }
    if (fs.statSync(resolved).isFile()) {
      if (isIncludedFile(resolved) && !isDeclarationFile(resolved)) files.push(resolved)
      continue
    }
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!IGNORED_DIRECTORIES.has(entry.name)) walk(path.join(dir, entry.name))
        } else if (isIncludedFile(entry.name) && !isDeclarationFile(entry.name)) {
          files.push(path.join(dir, entry.name))
        }
      }
    }
    walk(resolved)
  }
  return files
}

function getLineText(sourceFile: tsTypes.SourceFile, line: number): string {
  const lineStarts = sourceFile.getLineStarts()
  const start = lineStarts[line]
  const end = line + 1 < lineStarts.length ? lineStarts[line + 1] : sourceFile.getEnd()
  return sourceFile.text.slice(start, end)
}

const POSIX_SOCKET_PATH_LIMIT = 103

type CompilerPipe = {
  readonly argument: string
  readonly path: string
  readonly cleanup: () => void
}

function createPipeDirectory(): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const directory = path.join(tmpdir(), `nc-${randomBytes(3).toString("hex")}`)
    try {
      fs.mkdirSync(directory, { mode: 0o700 })
      fs.chmodSync(directory, 0o700)
      return directory
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
  }
  throw new Error("could not create a compiler pipe directory")
}

function createCompilerPipe(): CompilerPipe | undefined {
  if (process.platform === "win32") {
    const pipePath = `\\\\.\\pipe\\omo-no-excuse-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`
    return {
      argument: pipePath,
      path: pipePath,
      cleanup: () => {},
    }
  }
  // The compiler creates a private socket directory at the path it gets; keep the whole path under the smallest
  // Unix socket limit (103 bytes on macOS) or use the spawning client instead.
  if (Buffer.byteLength(path.join(tmpdir(), "nc-000000", "s", "socket"), "utf8") > POSIX_SOCKET_PATH_LIMIT)
    return undefined
  const directory = createPipeDirectory()
  const argument = path.join(directory, "s")
  return {
    argument,
    path: path.join(argument, "socket"),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  }
}

function isPipeStarting(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Socket error: connect ")
}

async function startCompiler(tsc: TsCompilerLaunch, pipe: CompilerPipe): Promise<ChildProcess> {
  // Own stdio and the API pipe: a compiler that outlives the script must not hold the caller's pipes open (#18089).
  const child = spawn(tsc.executable, [...tsc.args, "--pipe", pipe.argument], {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  })
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk))
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve())
    child.once("error", (error) => reject(new Error(`Failed to start tsc process: ${error.message}`)))
  })
  // The compiler answers every request already; a compiler that stays alive must not keep this process alive.
  unrefIfPossible(child)
  unrefIfPossible(child.stderr)
  return child
}

function unrefIfPossible(handle: object | null): void {
  if (handle !== null && "unref" in handle && typeof handle.unref === "function") {
    handle.unref()
  }
}

async function readSourceFiles(
  compiler: InstanceType<typeof typescript.api.API>,
  filePaths: readonly string[],
): Promise<ReadonlyMap<string, tsTypes.SourceFile>> {
  const snapshot = await compiler.createSnapshot({ openFiles: [...filePaths] })
  try {
    const sourceFiles = await Promise.all(
      filePaths.map(async (filePath) => {
        const project = await snapshot.getDefaultProjectForFile(filePath)
        const sourceFile = await project?.program.getSourceFile(filePath)
        if (!sourceFile) {
          throw new Error(`TypeScript did not parse ${filePath}`)
        }
        return [filePath, sourceFile] as const
      }),
    )
    return new Map(sourceFiles)
  } finally {
    await snapshot.dispose()
  }
}

async function parseSourceFilesWithSpawn(
  filePaths: readonly string[],
): Promise<ReadonlyMap<string, tsTypes.SourceFile>> {
  const compiler = new typescript.api.API({ cwd: process.cwd() })
  try {
    return await readSourceFiles(compiler, filePaths)
  } finally {
    await compiler.close()
  }
}

async function parseSourceFilesWithPipe(
  filePaths: readonly string[],
  tsc: TsCompilerLaunch,
  pipe: CompilerPipe,
): Promise<ReadonlyMap<string, tsTypes.SourceFile>> {
  try {
    const child = await startCompiler(tsc, pipe)
    const compiler = new typescript.api.API({ pipe: pipe.path })
    try {
      for (;;) {
        try {
          return await readSourceFiles(compiler, filePaths)
        } catch (error) {
          if (!isPipeStarting(error) || child.exitCode !== null || child.signalCode !== null) throw error
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    } finally {
      await compiler.close()
    }
  } finally {
    pipe.cleanup()
  }
}

async function parseSourceFiles(filePaths: readonly string[]): Promise<ReadonlyMap<string, tsTypes.SourceFile>> {
  // Versions with typescript/async but no compiler-launch helpers keep their spawning client unchanged.
  const tsc = typescript.tsc
  const pipe = tsc === undefined ? undefined : createCompilerPipe()
  if (tsc === undefined || pipe === undefined) return parseSourceFilesWithSpawn(filePaths)
  return parseSourceFilesWithPipe(filePaths, tsc, pipe)
}

function analyzeFile(filePath: string, sourceFile: tsTypes.SourceFile): Violation[] {
  const source = fs.readFileSync(filePath, "utf-8")
  const violations: Violation[] = []

  if (pureLoc(source) > PURE_LOC_LIMIT && !hasSizeMarker(source)) {
    violations.push({
      ruleId: "oversized-file",
      filePath,
      line: 1,
      column: 1,
      message: `file has more than ${PURE_LOC_LIMIT} pure LOC; split by responsibility or add a justified SIZE_OK marker`,
    })
  }

  function pos(node: tsTypes.Node): { line: number; column: number } {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    return { line: line + 1, column: character + 1 }
  }

  function lineHasOptOut(node: tsTypes.Node): boolean {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    return OPT_OUT_RE.test(getLineText(sourceFile, line))
  }

  function visit(node: tsTypes.Node): void {
    // ── as any / as unknown ──
    if (ts.isAsExpression(node)) {
      const typeText = node.type.getText(sourceFile)
      if (typeText === "any") {
        const p = pos(node)
        violations.push({
          ruleId: "no-any-assertion",
          filePath,
          ...p,
          message: "`as any`: narrow with type guards or redesign the types",
        })
      }
      if (typeText === "unknown") {
        const p = pos(node)
        violations.push({ ruleId: "no-unknown-assertion", filePath, ...p, message: "`as unknown`: redesign the types" })
      }
    }

    // ── enum ──
    if (ts.isEnumDeclaration(node)) {
      const p = pos(node)
      violations.push({
        ruleId: "no-enum",
        filePath,
        ...p,
        message: "`enum`: use `as const` object + literal union type",
      })
    }

    // ── x! non-null assertion ──
    if (ts.isNonNullExpression(node)) {
      const p = pos(node)
      violations.push({
        ruleId: "no-non-null-assertion",
        filePath,
        ...p,
        message: "`x!`: use narrowing or optional chaining",
      })
    }

    // ── throw "literal" ──
    if (ts.isThrowStatement(node) && node.expression) {
      const expr = node.expression
      if (ts.isStringLiteral(expr) || ts.isNumericLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        const p = pos(node)
        violations.push({
          ruleId: "no-throw-literal",
          filePath,
          ...p,
          message: "`throw literal`: throw an Error subclass",
        })
      }
      if (ts.isTemplateExpression(expr)) {
        const p = pos(node)
        violations.push({
          ruleId: "no-throw-literal",
          filePath,
          ...p,
          message: "`throw template`: throw an Error subclass",
        })
      }
    }

    // ── export let / export var ──
    if (ts.isVariableStatement(node)) {
      const hasExport = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      if (hasExport) {
        const flags = node.declarationList.flags
        if (!(flags & ts.NodeFlags.Const)) {
          const p = pos(node)
          violations.push({
            ruleId: "no-mutable-export",
            filePath,
            ...p,
            message: "`export let/var`: use `export const`",
          })
        }
      }
    }

    // ── : any in annotations ──
    if (ts.isTypeReferenceNode(node) || node.kind === ts.SyntaxKind.AnyKeyword) {
      if (node.kind === ts.SyntaxKind.AnyKeyword && !lineHasOptOut(node)) {
        const parent = node.parent
        // Skip `as any` — already caught by no-any-assertion
        if (parent && ts.isAsExpression(parent)) {
          // already handled
        } else if (
          parent &&
          (ts.isParameter(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isPropertySignature(parent))
        ) {
          const p = pos(node)
          violations.push({
            ruleId: "no-any-annotation",
            filePath,
            ...p,
            message: "`: any` annotation: use `unknown` and narrow",
          })
        } else if (
          parent &&
          (ts.isFunctionDeclaration(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isArrowFunction(parent) ||
            ts.isFunctionExpression(parent))
        ) {
          const p = pos(node)
          violations.push({
            ruleId: "no-explicit-any-return",
            filePath,
            ...p,
            message: "`(): any` return: use a specific type",
          })
        }
      }
    }

    // ── empty catch / catch without narrowing ──
    if (ts.isCatchClause(node)) {
      const catchLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line
      const catchLineText = getLineText(sourceFile, catchLine)
      if (!CATCH_OK_RE.test(catchLineText)) {
        const body = node.block
        const stmts = body.statements

        if (stmts.length === 0) {
          // Empty catch — swallows everything silently
          const p = pos(node)
          violations.push({
            ruleId: "empty-catch",
            filePath,
            ...p,
            message: "empty `catch` block: handle, re-throw, or remove the try/catch",
          })
        } else if (node.variableDeclaration) {
          // Has a bound variable — check if it's narrowed with instanceof
          const varName = node.variableDeclaration.name.getText(sourceFile)
          const blockText = body.getText(sourceFile)
          const hasInstanceof = blockText.includes(`instanceof`)
          const hasRethrow = blockText.includes(`throw ${varName}`) || blockText.includes(`throw new`)
          if (!hasInstanceof && !hasRethrow) {
            const p = pos(node)
            violations.push({
              ruleId: "catch-without-narrowing",
              filePath,
              ...p,
              message: "`catch` without `instanceof` narrowing or re-throw: narrow the error type or re-throw",
            })
          }
        }
      }
    }

    node.forEachChild(visit)
  }

  visit(sourceFile)

  // ── @ts-ignore / @ts-expect-error in comments ──
  const commentRanges = [...(ts.getLeadingCommentRanges(source, 0) ?? [])]
  // Scan all comments via regex for reliability
  const commentRegex = /\/\/\s*@ts-(ignore|expect-error)/g
  let match: RegExpExecArray | null
  while ((match = commentRegex.exec(source)) !== null) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(match.index)
    const kind = match[1]
    violations.push({
      ruleId: kind === "ignore" ? "no-ts-ignore" : "no-ts-expect-error",
      filePath,
      line: line + 1,
      column: character + 1,
      message: `\`@ts-${kind}\`: fix the underlying type`,
    })
  }

  return violations
}

function formatViolation(v: Violation): string {
  return `${v.filePath}:${v.line}:${v.column}: [${v.ruleId}] ${v.message}`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error("usage: check-no-excuse-rules.ts <file-or-dir>...")
    process.exit(2)
  }

  const files = discoverFiles(args)
  if (files.length === 0) {
    console.error("No TypeScript files found.")
    process.exit(2)
  }

  const sourceFiles = await parseSourceFiles(files)
  const violations = files.flatMap((filePath) => {
    const sourceFile = sourceFiles.get(filePath)
    if (!sourceFile) {
      throw new Error(`TypeScript did not parse ${filePath}`)
    }
    return analyzeFile(filePath, sourceFile)
  })

  if (violations.length === 0) {
    console.log(`No violations in ${files.length} file(s).`)
    return
  }

  for (const v of violations) {
    console.error(formatViolation(v))
  }
  console.error(`\n${violations.length} violation(s) in ${files.length} file(s).`)
  process.exit(1)
}

await main()
