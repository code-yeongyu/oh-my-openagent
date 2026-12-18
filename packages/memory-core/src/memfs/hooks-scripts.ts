import { getPostCommitHookScript } from "../sync/mirror"
import { MEMORY_FRONTMATTER_KEYS } from "./frontmatter-keys"

/**
 * Git hook scripts installed into memory repositories, kept as data so the
 * installer can rewrite them verbatim on every git operation.
 *
 * Ported from letta-code src/agent/memory-git-hooks.ts. Two deliberate
 * deviations: the scripts are POSIX sh (letta used bash-only constructs such
 * as herestrings, `echo -e` and `$'\t'`, which break under dash on Linux), and
 * the mirror remote is read from the `omo.*` git config namespace.
 *
 * POSIX-ERE copies of the TypeScript secret pattern classes in `sync/redact.ts`, kept in the
 * SAME ORDER. ERE cannot look ahead, so the reference-value exclusion of sync/redact.ts runs
 * as a second stage via `grep -o` + `grep -v -i`.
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

const SECRET_SCAN_LINES: string = HOOK_SECRET_PATTERNS.map(({ class: patternClass, ere, exclude }) =>
  [
    exclude === undefined
      ? `      if printf '%s' "$blob" | grep -E -q -e ${shellWord(ere)}; then`
      : `      if printf '%s' "$blob" | grep -E -o -e ${shellWord(ere)} | grep -E -v -i -e ${shellWord(exclude)} | grep -q .; then`,
    `        printf 'memory pre-commit: %s contains secret-like content (${patternClass})\\n' "$p"`,
    "      fi",
  ].join("\n"),
).join("\n")

// Pre-commit validator for staged memory markdown. Notes kept outside the shell literal so they stay
// out of shipped bundles: `provenance` (#10488) is a quoted JSON string, `expires` (#11450) parses
// leniently, block scalars (`>`/`|`) in `description` are rejected, secret screening reads blobs by
// object id from `--raw`, and an unreadable repo/index refuses the commit with an honest message (#17638).
export const PRE_COMMIT_HOOK_SCRIPT = `#!/bin/sh
# Validate frontmatter in staged memory .md files.
# Installed by omo memory-core. Do not edit by hand - regenerated on startup.

ALL_KNOWN_KEYS="${MEMORY_FRONTMATTER_KEYS.join(" ")}"
TAB=$(printf '\\t')

fail_scan() {
  printf 'memory pre-commit: %s; refusing commit\\n' "$1" >&2
  exit 1
}

fm_value() {
  # $1 = file content, $2 = key. Prints the value of a top-level frontmatter
  # key, or nothing when the key is absent.
  printf '%s\\n' "$1" | awk -v key="$2:" '
    NR > 1 && !closed && $0 == "---" { closed = 1 }
    NR > 1 && !closed && !found && index($0, key) == 1 {
      value = substr($0, length(key) + 1)
      sub(/^ */, "", value); sub(/ *$/, "", value)
      found = 1
    }
    END { if (closed && found) print value }
  '
}

check_plain_scalar() {
  case "$3" in
    \\"*|\\'*|"") return 0 ;;
    *": "*|*":"|*" #"*|"#"*|"["*|"]"*|"{"*|"}"*|"&"*|"*"*|"!"*|"|"*|">"*|"%"*|"@"*|"\\\`"*|","*|"?"*|"-"|"- "*)
      printf "  %s: '%s' is not a safe YAML plain scalar (quote it, or remove ': ' and ' #'): %s\\n" "$1" "$2" "$3"
      ;;
  esac
}

check_keys() {
  printf '%s\\n' "$3" | while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in " "*|"$TAB"*) continue ;; esac

    key=$(printf '%s\\n' "$line" | cut -d: -f1 | tr -d ' ')
    value=$(printf '%s\\n' "$line" | cut -d: -f2- | sed 's/^ *//;s/ *$//')

    if [ "$4" != skill ]; then
      known=false
      for k in $ALL_KNOWN_KEYS; do
        [ "$key" = "$k" ] && known=true && break
      done
      if [ "$known" = false ]; then
        printf "  %s: unknown frontmatter key '%s' (allowed: %s)\\n" "$1" "$key" "$ALL_KNOWN_KEYS"
        continue
      fi
    fi

    if [ "$key" != description ] && [ "$key" != aliases ] && [ "$key" != read_only ]; then
      check_plain_scalar "$1" "$key" "$value"
    fi

    if [ "$key" = read_only ]; then
      if [ -n "$2" ]; then
        [ "$value" != "$(fm_value "$2" read_only)" ] &&
          printf "  %s: 'read_only' is a protected field and cannot be changed by the agent\\n" "$1"
      else
        printf "  %s: 'read_only' is a protected field and cannot be set by the agent\\n" "$1"
      fi
    fi

    if [ "$key" = description ]; then
      case "$value" in
        "") printf "  %s: 'description' must not be empty\\n" "$1" ;;
        [\\>\\|]*) printf "  %s: 'description' must be a non-empty single line\\n" "$1" ;;
        *) check_plain_scalar "$1" description "$value" ;;
      esac
    fi
  done
}

check_file() {
  file="$1"
  policy="\${2:-contract}"
  staged=$(git show ":$file" 2>/dev/null) || {
    printf '  %s: staged file could not be read for frontmatter validation\\n' "$file"
    return 0
  }

  # Read the entire blob even when only the header is needed. An early head
  # closes the pipe while the supervisor's child still has SIGPIPE ignored.
  if [ "$(printf '%s\\n' "$staged" | sed -n '1p')" != "---" ]; then
    printf '  %s: missing frontmatter (must start with ---)\\n' "$file"
    return 0
  fi

  closing_line=$(printf '%s\\n' "$staged" | awk 'NR > 1 && !seen && $0 == "---" { print NR; seen = 1 }')
  if [ -z "$closing_line" ]; then
    printf '  %s: frontmatter opened but never closed (missing closing ---)\\n' "$file"
    return 0
  fi

  head_content=$(git show "HEAD:$file" 2>/dev/null || true)
  if [ -n "$head_content" ] && [ "$(fm_value "$head_content" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$file"
    return 0
  fi

  frontmatter=$(printf '%s\\n' "$staged" | awk -v stop="$closing_line" 'NR > 1 && NR < stop')
  check_keys "$file" "$head_content" "$frontmatter" "$policy"

  if ! printf '%s\\n' "$frontmatter" | grep -q '^description:'; then
    printf "  %s: missing required field 'description'\\n" "$file"
  fi

  if [ -n "$head_content" ] && [ -n "$(fm_value "$head_content" read_only)" ] &&
    [ -z "$(fm_value "$staged" read_only)" ]; then
    printf "  %s: 'read_only' is a protected field and cannot be removed by the agent\\n" "$file"
  fi
}

check_read_only() {
  if [ "$(fm_value "$(git show "HEAD:$1" 2>/dev/null)" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$1"
  fi
}

git rev-parse --git-dir >/dev/null 2>&1 || fail_scan "cannot scan staged changes (not in a git repository)"
staged_names=$(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR 2>/dev/null) ||
  fail_scan "cannot list staged files"

errors=""
if [ -n "$staged_names" ]; then
  errors=$(
    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/[^/]+\\.md$' |
      while IFS= read -r skill_file; do
        printf '  %s: invalid skill path (skills must be folders). Use skills/<name>/SKILL.md\\n' "$skill_file"
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?(system|reference|people)/.*\\.md$' |
      while IFS= read -r file; do
        check_file "$file" contract
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/.+/SKILL\\.md$' |
      while IFS= read -r file; do
        check_file "$file" skill
      done

    printf '%s\\n' "$staged_names" |
      grep '\\.md$' | grep -vE '^(memory/)?((system|reference|people)/|skills/.+/SKILL\\.md$)' |
      while IFS= read -r file; do
        check_read_only "$file"
      done
  )
fi

if [ -n "$errors" ]; then
  echo "Frontmatter validation failed:"
  printf '%s\\n' "$errors"
  exit 1
fi

staged_raw=$(git diff --cached --no-renames --diff-filter=AMT --raw --no-abbrev 2>/dev/null) ||
  fail_scan "cannot read staged changes for secret screening"

secret_failed=""
if [ -n "$staged_raw" ]; then
  secret_failed=$(
    printf '%s\\n' "$staged_raw" |
      while IFS= read -r line; do
        meta=\${line%%"$TAB"*}
        p=\${line#*"$TAB"}
        set -- $meta
        [ "$2" = "160000" ] && continue
        blob=$(git cat-file blob "$4" 2>/dev/null) || {
          printf 'memory pre-commit: %s could not be read for secret screening\\n' "$p"
          continue
        }
${SECRET_SCAN_LINES}
      done
  )
fi
if [ -n "$secret_failed" ]; then
  printf '%s\\n' "$secret_failed"
  exit 1
fi

exit 0
`

// Single source of truth: sync/mirror owns this script (task-16).
export const POST_COMMIT_HOOK_SCRIPT: string = getPostCommitHookScript()
