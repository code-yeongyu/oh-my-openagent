#!/usr/bin/env bash

# Publish sources this file only from the dispatch commit, extracted next to release-push-proof.mjs and
# release-proof-contract.json; the helper is resolved here, so a later checkout cannot substitute candidate code.
RELEASE_PUSH_PROOF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
RELEASE_PUSH_PROOF_HELPER="${RELEASE_PUSH_PROOF_DIR}/release-push-proof.mjs"

# An exact overall-green push is only a candidate. Keep its run attempt so a
# rerun cannot substitute jobs from a different attempt of the same run.
select_green_push() {
  jq -r --arg sha "$1" '
    [
      .workflow_runs[]
      | select(.event == "push" and .head_sha == $sha and .status == "completed" and .conclusion == "success")
    ]
    | sort_by(.created_at, .id)
    | last
    | select((.id | type) == "number" and (.run_attempt | type) == "number")
    | [.id, .run_attempt, .head_sha] | @tsv
  '
}

# The jobs that decide a running release CI run now, from "<job>=<conclusion>" lines ($1): every red except a failed
# macOS/Windows job platformAdvisory lists (release-platform-advisory.mjs). Those wait for the finished run, which the
# push proof judges; a timed_out or startup_failure job always decides.
release_ci_deciding_reds() {
  local advisory
  advisory="$(jq -c '.platformAdvisory | (.jobs | keys) + (.aggregates | keys)' "${RELEASE_PUSH_PROOF_DIR}/release-proof-contract.json")"
  jq -nRr --argjson advisory "$advisory" '[inputs | select(. != "")
    | select((split("=") | .[-1]) != "failure" or ((split("=")[:-1] | join("=")) as $n | $advisory | index($n) | not))]
    | join(", ")' <<< "$1"
}

# Writes the advisory jobs the push proof accepted (its ADVISORY lines in $2) and the judged run ($1) as step outputs;
# the record-platform-advisory job files one issue per failing test of each.
record_platform_advisory() {
  local delim jobs
  [ -n "${GITHUB_OUTPUT:-}" ] || return 0
  jobs="$(awk -F '\t' '$1 == "ADVISORY" { print $2 }' <<< "$2")"
  [ -n "$jobs" ] || return 0
  delim="ADVISORY_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  { echo "platform_advisory<<${delim}"; echo "$jobs"; echo "$delim"; echo "platform_advisory_run=$1"; } >> "$GITHUB_OUTPUT"
}

# The release proof contract the judged commit ($2) committed, printed only when that commit is the dispatch commit or
# one of its ancestors and the file parses as a contract. A source cut before a ci.yml change is then judged against the
# contract reviewed with its own ci.yml (5.1.91 from 4dd5a371 after #16077); anything else prints nothing, so the dispatch
# commit's contract judges it, the stricter of the two. The advisory table and rules always come from the dispatch commit.
source_release_contract() {
  local repo="$1" ref="$2" relation contract
  [ -n "${GITHUB_SHA:-}" ] || return 0
  relation="$(gh api "repos/${repo}/compare/${ref}...${GITHUB_SHA}" --jq .status 2>/dev/null)" || return 0
  case "$relation" in ahead | identical) ;; *) return 0 ;; esac
  contract="$(gh api -H "Accept: application/vnd.github.raw+json" "repos/${repo}/contents/.github/scripts/release-proof-contract.json?ref=${ref}" 2>/dev/null)" || return 0
  jq -e 'type == "object" and (.jobs | type) == "object" and (.workflowSha256 | type) == "string"' <<< "$contract" > /dev/null 2>&1 || return 0
  jq -c '{jobs, allowedSkips, workflowSha256}' <<< "$contract"
}

# Closed world: every job and step the attempt reports, materialized from ci.yml at its exact SHA, must
# match release-proof-contract.json and have passed, or failed only advisorily (see release-push-proof.mjs).
require_push_validation() {
  local repo="$1" run="$2" id attempt sha jobs workflow source_contract
  IFS=$'\t' read -r id attempt sha <<< "$run"
  if ! [[ "$id" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ && "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::Missing or invalid CI run attempt for release push proof." >&2
    return 1
  fi
  if ! jobs="$(gh api --paginate --slurp "repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100")"; then
    echo "::error::Cannot read validation jobs for push CI run ${id}, attempt ${attempt}." >&2
    return 1
  fi
  if ! workflow="$(gh api -H "Accept: application/vnd.github.raw+json" "repos/${repo}/contents/.github/workflows/ci.yml?ref=${sha}")"; then
    echo "::error::Cannot read ci.yml at ${sha} for push CI run ${id}." >&2
    return 1
  fi
  # ci.yml is candidate data: yq only parses it, and only the dispatch-side helper interprets it.
  if ! workflow="$(yq -o=json 'explode(.)' - <<< "$workflow")"; then
    echo "::error::Cannot parse ci.yml at ${sha}; update the release proof contract to a supported ci.yml." >&2
    return 1
  fi
  source_contract="$(source_release_contract "$repo" "$sha")"
  { printf '{"workflow":%s,"jobs":%s,"sourceContract":%s}' "$workflow" "$jobs" "${source_contract:-null}"; } |
    node "$RELEASE_PUSH_PROOF_HELPER" "$id" "$attempt" "$sha"
}
