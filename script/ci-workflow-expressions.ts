import { data, Evaluator, Lexer, Parser } from "@actions/expressions"

export type Matrix = Record<string, string>

// ci-mode's outputs for a pull request that runs the heavy Linux legs.
const CI_MODE_OUTPUTS: Record<string, string> = {
  run_heavy: "true",
  run_tests: "true",
  full_matrix: "false",
  runtime_touching: "true",
  generated_release_push: "false",
  web_only: "false",
  linux_runner: '"ubuntu-26.04"',
  macos_runner: "macos-latest",
  shard_timings_key: "",
}

export function substitute(text: string, matrix: Matrix, problems: string[], where: string): string {
  return text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (whole, expression: string) => {
    const matrixKey = /^matrix\.(\w+)$/.exec(expression)?.[1]
    if (matrixKey !== undefined) return matrix[matrixKey] ?? ""
    if (expression === "github.event_name") return "pull_request"
    if (expression === "github.run_id") return "0"
    if (expression === "github.run_attempt") return "1"
    problems.push(`${where}: unresolved ${whole}`)
    return whole
  })
}

// ci.yml comes from the commit under test, so its `if:` expressions are untrusted input: they are parsed and evaluated
// by GitHub's own expression grammar (@actions/expressions), never as JavaScript, against the pull request context.
const EXPRESSION_CONTEXTS = ["github", "runner", "matrix", "needs", "inputs"]
const STATUS_FUNCTIONS = new Map(
  Object.entries({ always: true, success: true, cancelled: false, failure: false }).map(([name, value]) => [
    name,
    { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) },
  ]),
)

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

export function evaluateIf(condition: string | undefined, matrix: Matrix, problems: string[], where: string): boolean {
  if (condition === undefined) return true
  const expression = String(condition)
    .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")
    .trim()
  for (const [whole, key] of expression.matchAll(/needs\.ci-mode\.outputs\.(\w+)/g)) {
    if (key === undefined || CI_MODE_OUTPUTS[key] === undefined)
      problems.push(`${where}: no modeled value for ${whole}`)
  }
  const context = JSON.parse(
    JSON.stringify({
      github: { event_name: "pull_request" },
      runner: { os: "Linux" },
      matrix,
      needs: { "ci-mode": { outputs: CI_MODE_OUTPUTS } },
      inputs: { platform_run: false },
    }),
    data.reviver,
  )
  try {
    const parsed = new Parser(new Lexer(expression).lex().tokens, EXPRESSION_CONTEXTS, [
      ...STATUS_FUNCTIONS.values(),
    ]).parse()
    return isTruthy(new Evaluator(parsed, context, STATUS_FUNCTIONS).evaluate())
  } catch (error) {
    problems.push(
      `${where}: cannot evaluate if: ${condition} (${error instanceof Error ? error.message : String(error)})`,
    )
    return true
  }
}
