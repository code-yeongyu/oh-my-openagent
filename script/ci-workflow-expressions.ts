import { data, Evaluator, Lexer, Parser } from "@actions/expressions"
import { TokenType } from "@actions/expressions/lexer"

import type { CiMode } from "./ci-fast-path.mjs"

export type Matrix = Record<string, string>

export type LegScope = { readonly matrix: Matrix; readonly ciModeOutputs: ReadonlyMap<string, string> }

export function ciModeOutputs(mode: CiMode): ReadonlyMap<string, string> {
  return new Map([
    ["run_heavy", String(mode.runHeavy)],
    ["run_tests", String(mode.runTests)],
    ["full_matrix", String(mode.fullMatrix)],
    ["macos_matrix", String(mode.macosMatrix)],
    ["windows_matrix", String(mode.windowsMatrix)],
    ["runtime_touching", String(mode.runtimeTouching)],
    ["generated_release_push", String(mode.generatedReleasePush)],
    ["web_only", String(mode.webOnly)],
    ["web_doc_tests", String(mode.webDocTests)],
    ["linux_runner", '"ubuntu-26.04"'],
    ["macos_runner", "macos-latest"],
    ["shard_timings_key", ""],
  ])
}

export function substitute(text: string, scope: LegScope, problems: string[], where: string): string {
  return text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (whole, expression: string) => {
    const matrixKey = /^matrix\.(\w+)$/.exec(expression)?.[1]
    if (matrixKey !== undefined && Object.hasOwn(scope.matrix, matrixKey)) return scope.matrix[matrixKey] ?? ""
    if (expression === "github.event_name") return "pull_request"
    if (expression === "github.run_id") return "0"
    if (expression === "github.run_attempt") return "1"
    problems.push(`${where}: unresolved ${whole}`)
    return whole
  })
}

// ci.yml comes from the commit under test, so its `if:` expressions are untrusted input: they are parsed and evaluated
// by GitHub's own expression grammar (@actions/expressions), never as JavaScript, against the pull request context.
// Function names are checked against this own-key set first: upstream resolves names through a plain object, so a
// name such as `constructor` would otherwise reach Object.
const EXPRESSION_CONTEXTS = ["github", "runner", "matrix", "needs", "inputs"]
const STATUS_FUNCTIONS = new Map(
  Object.entries({ always: true, success: true, cancelled: false, failure: false }).map(([name, value]) => [
    name,
    { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) },
  ]),
)
const ALLOWED_FUNCTIONS = new Set([
  ...STATUS_FUNCTIONS.keys(),
  "contains",
  "startswith",
  "endswith",
  "format",
  "join",
  "tojson",
  "fromjson",
])

function isTruthy(value: data.ExpressionData): boolean {
  switch (value.kind) {
    case data.Kind.Null:
      return false
    case data.Kind.Boolean:
      return value.coerceString() === "true"
    case data.Kind.Number:
      return value.number() !== 0 && !Number.isNaN(value.number())
    case data.Kind.String:
      return value.coerceString() !== ""
    default:
      return true
  }
}

function parseCondition(expression: string): ReturnType<Parser["parse"]> {
  const { tokens } = new Lexer(expression).lex()
  tokens.forEach((token, index) => {
    const name = token.lexeme.toLowerCase()
    if (
      token.type === TokenType.IDENTIFIER &&
      tokens[index + 1]?.type === TokenType.LEFT_PAREN &&
      !ALLOWED_FUNCTIONS.has(name)
    )
      throw new Error(`function ${token.lexeme}() is not allowed`)
  })
  return new Parser(tokens, EXPRESSION_CONTEXTS, [...STATUS_FUNCTIONS.values()]).parse()
}

export function evaluateIf(condition: string | undefined, scope: LegScope, problems: string[], where: string): boolean {
  if (condition === undefined) return true
  const expression = String(condition)
    .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")
    .trim()
  for (const [whole, key] of expression.matchAll(/needs\.ci-mode\.outputs\.(\w+)/g)) {
    if (key === undefined || !scope.ciModeOutputs.has(key)) problems.push(`${where}: no modeled value for ${whole}`)
  }
  const context = JSON.parse(
    JSON.stringify({
      github: { event_name: "pull_request" },
      runner: { os: "Linux" },
      matrix: scope.matrix,
      needs: { "ci-mode": { outputs: Object.fromEntries(scope.ciModeOutputs) } },
      inputs: { platform_run: false },
    }),
    data.reviver,
  )
  try {
    return isTruthy(new Evaluator(parseCondition(expression), context, STATUS_FUNCTIONS).evaluate())
  } catch (error) {
    problems.push(
      `${where}: cannot evaluate if: ${condition} (${error instanceof Error ? error.message : String(error)})`,
    )
    return true
  }
}
