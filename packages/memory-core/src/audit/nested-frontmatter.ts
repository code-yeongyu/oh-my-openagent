import { describeHeaderViolation } from "../memfs/frontmatter-validation"
import { isMemoryContentPath } from "../memfs/paths"

const NOTES_PATH_RE = /^notes\/[\s\S]+\.md$/
const EXACT_FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

export function hasNestedFrontmatter(path: string, content: string): boolean {
  if (!isNestedFrontmatterScope(path)) return false
  const outer = exactFrontmatterAtStart(content)
  if (outer === null || describeHeaderViolation(outer.header) !== null) return false
  const body = outer.body.replace(/^(?:[ \t]*\r?\n)+/, "")
  const inner = exactFrontmatterAtStart(body)
  return inner !== null && describeHeaderViolation(inner.header) === null
}

function isNestedFrontmatterScope(path: string): boolean {
  if (path.includes("\\")) return false
  if (isMemoryContentPath(path)) return true
  const normalized = path.replace(/^memory\//, "")
  return NOTES_PATH_RE.test(normalized)
}

interface ExactFrontmatter {
  readonly header: string
  readonly body: string
}

function exactFrontmatterAtStart(content: string): ExactFrontmatter | null {
  const match = EXACT_FRONTMATTER_RE.exec(content)
  if (match === null) return null
  return { header: (match[1] ?? "").replace(/\r\n?/g, "\n"), body: content.slice(match[0].length) }
}
