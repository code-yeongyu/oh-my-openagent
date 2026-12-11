// Whether a diff changes a process invocation (#16412 review): a hunk may edit an argument line of a multi-line call
// whose opening line is outside it, through a local alias (`spawn as spawnChild`) or a namespace (`cp.spawn`). The
// file's child_process bindings are read from the whole file; the call spans run from the callee through its matching
// close paren. `undefined` means the answer is not certain, and the caller then probes the whole file.

const moduleName = String.raw`["'](?:node:)?child_process["']`
const namedImport = new RegExp(String.raw`import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+${moduleName}`, "g")
const namespaceImport = new RegExp(String.raw`import\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s+${moduleName}`, "g")
const destructuredRequire = new RegExp(String.raw`\{([^}]*)\}\s*=\s*require\(\s*${moduleName}\s*\)`, "g")
const namespaceRequire = new RegExp(String.raw`([\w$]+)\s*=\s*require\(\s*${moduleName}\s*\)`, "g")
const anyChildProcess = new RegExp(moduleName)

function bindings(content) {
  const calls = new Set()
  const namespaces = new Set()
  let resolved = 0
  for (const match of content.matchAll(namedImport)) {
    resolved += 1
    for (const part of (match[1] ?? "").split(",")) {
      const [, local] = /^\s*(?:type\s+)?[\w$]+(?:\s+as\s+([\w$]+))?\s*$/.exec(part) ?? []
      const name = local ?? part.trim().replace(/^type\s+/, "")
      if (name) calls.add(name)
    }
  }
  for (const match of content.matchAll(destructuredRequire)) {
    resolved += 1
    for (const part of (match[1] ?? "").split(",")) {
      const name = part.includes(":") ? part.split(":")[1]?.trim() : part.trim()
      if (name) calls.add(name)
    }
  }
  for (const pattern of [namespaceImport, namespaceRequire]) {
    for (const match of content.matchAll(pattern)) {
      resolved += 1
      if (match[1]) namespaces.add(match[1])
    }
  }
  const mentions = content.split(anyChildProcess).length - 1
  return { calls, namespaces, certain: resolved >= mentions }
}

const escape = (name) => name.replace(/\$/g, "\\$")

// Index of the paren closing the one at `open`, skipping strings, templates and comments; -1 when unbalanced.
function closingParen(content, open) {
  let depth = 0
  for (let index = open; index < content.length; index += 1) {
    const char = content[index]
    if (char === "/" && (content[index + 1] === "/" || content[index + 1] === "*")) {
      const end = content[index + 1] === "/" ? content.indexOf("\n", index) : content.indexOf("*/", index + 2) + 1
      if (end <= 0) return -1
      index = end
    } else if (char === '"' || char === "'" || char === "`") {
      for (index += 1; index < content.length && content[index] !== char; index += 1) {
        if (content[index] === "\\") index += 1
      }
    } else if (char === "(") depth += 1
    else if (char === ")" && --depth === 0) return index
  }
  return -1
}

const lineOf = (content, offset) => content.slice(0, offset).split("\n").length

/** Line spans (1-based, inclusive) of every process call in the file, or undefined when one cannot be closed. */
function callSpans(content, { calls, namespaces }) {
  const callees = [
    ...[...calls].map((name) => String.raw`(?<![\w$.])${escape(name)}`),
    ...[...namespaces].map((name) => String.raw`(?<![\w$.])${escape(name)}\.[\w$]+`),
    String.raw`\bBun\.(?:spawn|spawnSync)`,
  ]
  const spans = []
  for (const match of content.matchAll(new RegExp(String.raw`(?:${callees.join("|")})\s*\(`, "g"))) {
    const open = (match.index ?? 0) + match[0].length - 1
    const close = closingParen(content, open)
    if (close === -1) return undefined
    spans.push([lineOf(content, match.index ?? 0), lineOf(content, close)])
  }
  return spans
}

/** New-file line numbers a unified diff changes; a deletion marks the lines on both sides of where it was. */
function changedLines(diff) {
  const lines = new Set()
  let next = 0
  for (const line of diff.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (header) next = Number(header[1])
    else if (next === 0 || line.startsWith("+++") || line.startsWith("---")) continue
    else if (line.startsWith("+")) lines.add(next++)
    else if (line.startsWith("-")) lines.add(next - 1).add(next)
    else if (line.startsWith(" ")) next += 1
  }
  return lines
}

/** True when the diff changes a process call of `content`, false when it does not, undefined when unsure. */
export function changesProcessCall(content, diff) {
  const found = bindings(content)
  if (!found.certain) return undefined
  const spans = callSpans(content, found)
  if (spans === undefined) return undefined
  const changed = changedLines(diff)
  return spans.some(([start, end]) => [...changed].some((line) => line >= start && line <= end))
}
