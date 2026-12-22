import { writeFileSync } from "node:fs"
import { join } from "node:path"

export type StaleHeadHookOptions = {
  readonly staleHeadSha: string
  readonly staleHeadPolls?: number | "forever"
  readonly mergeHeadMismatchCount?: number | "forever"
  readonly mergeFatalError?: string
}

export function writeFakeGhShim(binDir: string): void {
  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh
set -eu
if [ "$1" = pr ]; then printf '%s\\n' "$*" >> "$FIXTURE/calls"; fi
if [ -x "$FIXTURE/gh-hook" ]; then
  rc=0
  "$FIXTURE/gh-hook" "$@" || rc=$?
  if [ "$rc" -eq 0 ]; then exit 0; fi
  if [ "$rc" -ne 42 ]; then exit "$rc"; fi
fi
case "$*" in
  'api graphql --paginate '*) cat "$FIXTURE/releases";;
  'api --paginate repos/owner/repo/pulls?state=open&base=dev&per_page=100') cat "$FIXTURE/pulls";;
  'pr create '*)
    prev=""; for arg in "$@"; do [ "$prev" = "--head" ] && printf '%s' "$arg" > "$FIXTURE/pr-branch-42"; prev="$arg"; done
    echo 'https://github.com/owner/repo/pull/42';;
  'pr view '*)
    branch="$(cat "$FIXTURE/pr-branch-$3" 2>/dev/null || jq -r --argjson n "$3" '.[] | select(.number == $n) | .head.ref' "$FIXTURE/pulls")"
    git --git-dir="$FIXTURE/origin.git" rev-parse "refs/heads/$branch";;
  'pr merge '*|'pr close '*) :;;
  *) exit 13;;
esac
`,
    { mode: 0o755 },
  )
}

export function installStaleHeadHook(fixtureRoot: string, options: StaleHeadHookOptions): void {
  if (options.staleHeadPolls !== undefined) {
    writeFileSync(join(fixtureRoot, "stale-head-sha"), options.staleHeadSha)
    writeFileSync(join(fixtureRoot, "stale-head-polls"), String(options.staleHeadPolls))
  }
  if (options.mergeHeadMismatchCount !== undefined) {
    writeFileSync(join(fixtureRoot, "merge-head-mismatch-count"), String(options.mergeHeadMismatchCount))
  }
  if (options.mergeFatalError !== undefined) {
    writeFileSync(join(fixtureRoot, "merge-fatal-error"), options.mergeFatalError)
  }
  writeFileSync(
    join(fixtureRoot, "gh-hook"),
    `#!/bin/sh
set -eu
case "$*" in
  'pr view '*)
    if [ -f "$FIXTURE/stale-head-polls" ]; then
      left="$(cat "$FIXTURE/stale-head-polls")"
      if [ "$left" = "forever" ]; then cat "$FIXTURE/stale-head-sha"; exit 0; fi
      if [ "$left" -gt 0 ]; then
        printf '%s' "$((left - 1))" > "$FIXTURE/stale-head-polls"
        cat "$FIXTURE/stale-head-sha"
        exit 0
      fi
    fi
    exit 42
    ;;
  'pr merge '*'--auto '*'--match-head-commit '*)
    num="$3"
    if [ -f "$FIXTURE/stale-head-polls" ]; then
      left="$(cat "$FIXTURE/stale-head-polls")"
      if [ "$left" = "forever" ] || [ "$left" -gt 0 ]; then
        printf 'GraphQL: Failed to add PR #%s: expected head oid does not match the current head oid (enablePullRequestAutoMerge)\\n' "$num" >&2
        exit 1
      fi
    fi
    if [ -f "$FIXTURE/merge-head-mismatch-count" ]; then
      left="$(cat "$FIXTURE/merge-head-mismatch-count")"
      if [ "$left" = "forever" ]; then
        printf 'GraphQL: Failed to add PR #%s: expected head oid does not match the current head oid (enablePullRequestAutoMerge)\\n' "$num" >&2
        exit 1
      fi
      if [ "$left" -gt 0 ]; then
        printf '%s' "$((left - 1))" > "$FIXTURE/merge-head-mismatch-count"
        printf 'GraphQL: Failed to add PR #%s: expected head oid does not match the current head oid (enablePullRequestAutoMerge)\\n' "$num" >&2
        exit 1
      fi
    fi
    if [ -f "$FIXTURE/merge-fatal-error" ]; then
      cat "$FIXTURE/merge-fatal-error" >&2
      exit 1
    fi
    exit 42
    ;;
  *) exit 42 ;;
esac
`,
    { mode: 0o755 },
  )
}
