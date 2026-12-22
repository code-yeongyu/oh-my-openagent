import { getPostCommitHookScript } from "../sync/mirror"
import { MEMORY_FRONTMATTER_KEYS } from "./frontmatter-keys"
import { SECRET_SCAN_LINES } from "./hooks-secret-patterns"

export { HOOK_SECRET_PATTERNS } from "./hooks-secret-patterns"

/**
 * Git hook scripts installed into memory repositories, kept as data so the
 * installer can rewrite them verbatim on every git operation.
 *
 * Ported from letta-code src/agent/memory-git-hooks.ts. Two deliberate
 * deviations: the scripts are POSIX sh (letta used bash-only constructs such
 * as herestrings, `echo -e` and `$'\t'`, which break under dash on Linux), and
 * the mirror remote is read from the `omo.*` git config namespace.
 */

/**
 * Pre-commit validator for staged memory markdown.
 *
 * Rules (letta parity plus the strict-YAML contract shared with the skill loader):
 * - Scope is `.md` under `system/`, `reference/` or `people/`, plus
 *   `skills/<name>/SKILL.md`, with an optional legacy `memory/` prefix. Root
 *   markdown is intentionally NOT validated.
 * - Frontmatter is required, must open and close with `---`.
 * - `description` is required and must be a non-empty single line.
 * - Every value must be a quoted scalar or a plain scalar that strict YAML
 *   reads verbatim: no `: `, no ` #`, no trailing `:`, no leading indicator.
 * - Known keys are `description`, `read_only`, the legacy `limit`, the
 *   people-record keys `kind` and `aliases`, the claim receipt `provenance`,
 *   and `expires` (#11450); any other key fails the commit.
 *   SKILL.md may carry any additional key (`name`, `version`, `deprecated`).
 * - `read_only` is protected: it cannot be added, changed or removed by the
 *   agent, and a file that is `read_only: true` in HEAD cannot be modified.
 * - Skills must be folders: `skills/<name>/SKILL.md`. Flat `skills/<name>.md`
 *   is rejected.
 * - If git cannot inspect the staged index (missing repo, bad GIT_DIR,
 *   unreadable index), refuse the commit with an honest message instead of
 *   leaking `git diff --no-index` usage or passing silently (#17638).
 */
// Notes kept outside the shell literal so they stay out of shipped bundles:
// - `provenance` (#10488) is always a quoted JSON string; `expires` (#11450) is parsed leniently.
// - `check_keys` runs in a pipeline subshell and prints one error line per offending key.
// - Deviation from letta: block scalars (`>` or `|`) in `description` are rejected.
// - Secret screening reads blobs by object id from `--raw` so file names are never evaluated.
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
  closing=$(printf '%s\\n' "$1" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  [ -z "$closing" ] && return 0
  printf '%s\\n' "$1" | tail -n +2 | head -n $((closing - 1)) |
    grep "^$2:" | head -1 | cut -d: -f2- | sed 's/^ *//;s/ *$//'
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

  if [ "$(printf '%s\\n' "$staged" | head -1)" != "---" ]; then
    printf '  %s: missing frontmatter (must start with ---)\\n' "$file"
    return 0
  fi

  closing_line=$(printf '%s\\n' "$staged" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  if [ -z "$closing_line" ]; then
    printf '  %s: frontmatter opened but never closed (missing closing ---)\\n' "$file"
    return 0
  fi

  head_content=$(git show "HEAD:$file" 2>/dev/null || true)
  if [ -n "$head_content" ] && [ "$(fm_value "$head_content" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$file"
    return 0
  fi

  frontmatter=$(printf '%s\\n' "$staged" | tail -n +2 | head -n $((closing_line - 1)))
  check_keys "$file" "$head_content" "$frontmatter" "$policy"

  if ! printf '%s\\n' "$frontmatter" | grep -q '^description:'; then
    printf "  %s: missing required field 'description'\\n" "$file"
  fi

  if [ -n "$head_content" ] && [ -n "$(fm_value "$head_content" read_only)" ] &&
    [ -z "$(fm_value "$staged" read_only)" ]; then
    printf "  %s: 'read_only' is a protected field and cannot be removed by the agent\\n" "$file"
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

/**
 * Post-commit mirror push to an optional user-owned remote.
 *
 * The remote URL is read from the repo-local git config key
 * `omo.memoryRepository.url` (letta used `letta.*`). The hook no-ops when the
 * key is unset, when HEAD is detached, or when the commit landed on a branch
 * other than `main` - reflection worktrees commit on temporary branches and
 * must not mirror. Push output is appended to `.git/memory-repository-push.log`
 * and failures never block the commit.
 *
 * The push is backgrounded so commits never wait on the network. Setting
 * `OMO_MEMORY_PUSH_SYNC=1` runs it in the foreground, which tests use to keep
 * assertions deterministic.
 */
// Single source of truth: sync/mirror owns this script (task-16).
export const POST_COMMIT_HOOK_SCRIPT: string = getPostCommitHookScript()
