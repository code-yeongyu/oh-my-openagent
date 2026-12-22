/**
 * POSIX-ERE copies of the TypeScript secret pattern classes in `sync/redact.ts`, kept in the
 * SAME ORDER. The hook is a regex-only defense in depth for hand commits: no zero-width or
 * format-character normalisation exists here (that is the authoritative TypeScript gates'
 * job), and ERE has no `\\b`, `(?:...)` or `\\S`, so boundaries and alternations are spelled out.
 *
 * ERE cannot look ahead, so the reference-value exclusion of sync/redact.ts runs as a second stage: each
 * match printed by grep -o is filtered, case-insensitively, through an exclude expression, and only a match
 * that survives counts. The value a match carries ends where the TypeScript value tail ends (whitespace,
 * quotes, angle brackets, commas, closing delimiters), so what follows a value is scanned as its own match
 * (token=$FOO,api_key=hunter2 refuses on api_key) and is never read as part of the value. A balanced
 * reference that itself holds a closing delimiter (${X}, {{x}}, [FILTERED]) is taken whole, with any literal
 * glued after it, so ${X}hunter2 is still one value. The exclusion is anchored to the match's OWN keyword and
 * separator, allows a closing quote on the key (a quoted JSON or YAML key) and one opening quote on the value,
 * and must consume the whole value; the token list mirrors REFERENCE_TOKEN in sync/redact.ts. A value opening
 * with a quote or a delimiter is still screened.
 */
const VALUE_TAIL = `[^]"'<>,})[:space:]]`
const BALANCED_REFERENCE = "(\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\{\\{[^}]*\\}\\}|\\[[A-Za-z]+\\])"
const VALUE = `([^[:space:]]${BALANCED_REFERENCE}?|${BALANCED_REFERENCE})${VALUE_TAIL}{0,255}`
const REFERENCE_TOKEN =
  "(process\\.env\\.[A-Za-z_][A-Za-z0-9_]*|os\\.environ(\\.get\\(|\\[)?|env\\.[A-Za-z_][A-Za-z0-9_]*|" +
  "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\$[A-Za-z_][A-Za-z0-9_]*|\\{\\{[^}]*\\}\\}|\\[(redacted|filtered)\\]|(redacted|filtered)|" +
  "(bearer|changeme|placeholder|example|none|null|undefined|true|false))"
const QUOTED_REFERENCE = `["']?${REFERENCE_TOKEN}$`
const MATCH_START = "^[^A-Za-z0-9_]?"

/** Letters of `word` in either case, each optionally separated by whitespace, as split_credential_assignment reads keys. */
const spacedKey = (word: string): string =>
  [...word].map((letter) => `[${letter.toUpperCase()}${letter}]`).join("[[:space:]]*")

const SPLIT_KEY = [
  spacedKey("authorization"),
  `${spacedKey("passw")}[[:space:]]*(${spacedKey("or")}[[:space:]]*)?[Dd]`,
  spacedKey("secret"),
  spacedKey("token"),
  `${spacedKey("api")}[[:space:]]*[-_]?[[:space:]]*${spacedKey("key")}`,
].join("|")

export const HOOK_SECRET_PATTERNS: ReadonlyArray<{
  readonly class: string
  readonly ere: string
  readonly exclude?: string
}> = [
  { class: "aws_access_key", ere: "(^|[^A-Za-z0-9_])AKIA[0-9A-Z]{16}([^A-Za-z0-9_]|$)" },
  {
    class: "credential_assignment",
    ere: `(^|[^A-Za-z0-9_])([Bb][Ee][Aa][Rr][Ee][Rr]|[Tt][Oo][Kk][Ee][Nn]|[Aa][Pp][Ii][-_]?[Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss][Ww][Dd]|[Pp][Ww][Dd])["']?[[:space:]]*[=:][[:space:]]*${VALUE}`,
    exclude: `${MATCH_START}[A-Za-z_-]+["']?[[:space:]]*[=:][[:space:]]*${QUOTED_REFERENCE}`,
  },
  {
    class: "authorization_header",
    ere: `(^|[^A-Za-z0-9_])[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn][[:space:]]*:[[:space:]]*[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+${VALUE}`,
    // TS stops the Bearer value at a quote, bracket or comma, so a value starting with one is never a hit there either.
    exclude: `${MATCH_START}authorization[[:space:]]*:[[:space:]]*bearer[[:space:]]+([]"'<>,})]|${REFERENCE_TOKEN}$)`,
  },
  { class: "openai_key", ere: "(^|[^A-Za-z0-9_])sk-(proj-)?[-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)" },
  {
    class: "vendor_token",
    ere: "(^|[^A-Za-z0-9_])(ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)",
  },
  {
    // No leading boundary (client_secret=...), so like the TypeScript class it needs six value characters.
    class: "split_credential_assignment",
    ere: `(${SPLIT_KEY})[[:space:]]*[=:][[:space:]]*${VALUE}`,
    exclude: `^[A-Za-z_[:space:]-]+[=:][[:space:]]*(${QUOTED_REFERENCE}|[^[:space:]]{1,5}$)`,
  },
]

/** `expression` as one single-quoted sh word: each `'` it holds closes the quote, adds `\'` and reopens it. */
const shellWord = (expression: string): string => `'${expression.replaceAll("'", "'\\''")}'`

export const SECRET_SCAN_LINES: string = HOOK_SECRET_PATTERNS.map(({ class: patternClass, ere, exclude }) =>
  [
    exclude === undefined
      ? `      if printf '%s' "$blob" | grep -E -q -e ${shellWord(ere)}; then`
      : `      if printf '%s' "$blob" | grep -E -o -e ${shellWord(ere)} | grep -E -v -i -e ${shellWord(exclude)} | grep -q .; then`,
    `        printf 'memory pre-commit: %s contains secret-like content (${patternClass})\\n' "$p"`,
    "      fi",
  ].join("\n"),
).join("\n")
