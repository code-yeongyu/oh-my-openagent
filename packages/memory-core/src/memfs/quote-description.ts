import { FRONTMATTER_RE, isPlainSafeScalar } from "./frontmatter-scalar"

const DESCRIPTION_LINE_RE = /^(description:[ \t]+)(\S.*?)[ \t]*$/gm

/**
 * `content` with a plain one-line `description` that strict YAML would misread put in double quotes (#17959); undefined
 * when there is nothing to repair. A value that opens with a quote or a block marker is not plain, so what it means is
 * not known and it stays as it is.
 */
export function quoteUnsafeDescription(content: string): string | undefined {
  const header = FRONTMATTER_RE.exec(content)?.[1]
  if (header === undefined) return undefined
  const lines = [...header.matchAll(DESCRIPTION_LINE_RE)]
  const [line, key = "", value = ""] = lines[0] ?? []
  if (line === undefined || lines.length > 1 || /^["'>|]/.test(value) || isPlainSafeScalar(value)) return undefined
  const start = content.indexOf(header) + (lines[0]?.index ?? 0)
  return `${content.slice(0, start)}${key}${JSON.stringify(value)}${content.slice(start + line.length)}`
}
