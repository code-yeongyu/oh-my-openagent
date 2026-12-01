#!/usr/bin/env bash

# Publish sources this file only from the dispatch commit, extracted next to release-push-proof.mjs and
# release-proof-contract.json; the helper is resolved here, so a later checkout cannot substitute candidate code.
RELEASE_PUSH_PROOF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
RELEASE_PUSH_PROOF_HELPER="${RELEASE_PUSH_PROOF_DIR}/release-push-proof.mjs"

# Prints one side of the platform waiver evidence (#15970) for job $4: the JUnit reports in its artifact on run $2,
# attempt $3, as {"reports": [...]}, or {"problem": ...} when the artifact is missing, expired or unreadable.
# A missing artifact is never read as a failure: the judge refuses the job.
platform_junit_side() {
  local repo="$1" run="$2" attempt="$3" job="$4" pattern name meta id expired expires dir
  pattern="$(jq -r --arg job "$job" '.platformWaivers.jobs[$job].artifact' "${RELEASE_PUSH_PROOF_DIR}/release-proof-contract.json")"
  name="${pattern//\{run\}/$run}" name="${name//\{attempt\}/$attempt}"
  if ! meta="$(gh api --method GET "repos/${repo}/actions/runs/${run}/artifacts" -f name="$name" -f per_page=100 \
    --jq '[.artifacts[] | [.id, .expired, .expires_at] | @tsv] | first // empty')"; then
    jq -cn --arg p "cannot list artifact ${name}" '{problem: $p}'
    return 0
  fi
  IFS=$'\t' read -r id expired expires <<< "$meta"
  if ! [[ "$id" =~ ^[0-9]+$ ]]; then
    jq -cn --arg p "has no artifact ${name} for ${job}" '{problem: $p}'
    return 0
  fi
  if [ "$expired" = true ]; then
    jq -cn --arg p "artifact ${name} for ${job} expired at ${expires}" '{problem: $p}'
    return 0
  fi
  dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/platform-junit.XXXXXXXXXX")"
  if ! gh api "repos/${repo}/actions/artifacts/${id}/zip" > "${dir}/a.zip" || ! unzip -q -o "${dir}/a.zip" -d "${dir}/x" ||
    ! node "${RELEASE_PUSH_PROOF_DIR}/release-platform-junit.mjs" "${dir}/x"; then
    jq -cn --arg p "cannot read the JUnit reports in artifact ${name} for ${job}" '{problem: $p}'
  fi
  rm -rf "$dir"
}

# Prints the evidence object the proof judges a platform waiver with: for every job the waiver names, its JUnit
# reports on the judged run attempt ($2, $3) and on the waiver's base run.
platform_waiver_evidence() {
  local repo="$1" run="$2" attempt="$3" waiver="$4" base base_attempt job dir
  base="$(jq -r '.baseRun' <<< "$waiver")"
  base_attempt="$(gh api "repos/${repo}/actions/runs/${base}" --jq .run_attempt)" || base_attempt=1
  # Each side holds every test file's name, too large for a command line: it is combined from files.
  dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/platform-evidence.XXXXXXXXXX")"
  printf '{}' > "${dir}/evidence.json"
  while IFS= read -r job; do
    [ -n "$job" ] || continue
    [ "$(jq -r --arg job "$job" '.platformWaivers.jobs | has($job)' "${RELEASE_PUSH_PROOF_DIR}/release-proof-contract.json")" = true ] || continue
    platform_junit_side "$repo" "$run" "$attempt" "$job" > "${dir}/release.json"
    platform_junit_side "$repo" "$base" "$base_attempt" "$job" > "${dir}/base.json"
    jq -c --arg job "$job" --slurpfile r "${dir}/release.json" --slurpfile b "${dir}/base.json" \
      '.[$job] = {release: $r[0], base: $b[0]}' "${dir}/evidence.json" > "${dir}/next.json"
    mv "${dir}/next.json" "${dir}/evidence.json"
  done < <(jq -r '[.pairs[].job] | unique | .[]' <<< "$waiver")
  cat "${dir}/evidence.json"
  rm -rf "$dir"
}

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

# Closed world: every job and step the attempt reports, materialized from ci.yml at its exact SHA, must
# match release-proof-contract.json and have passed (see release-push-proof.mjs).
# The jobs that decide the release now, from "<job>=<conclusion>" lines ($1) of a running release CI run: every red,
# except a failed job the contract lists as waivable while a platform waiver ($2) is admitted (#15970). Those wait for
# the finished run, which the push proof then judges with the waiver; a timed_out or startup_failure job always counts.
release_ci_deciding_reds() {
  local reds="$1" waiver="${2:-}" waivable='[]'
  if [ -n "$waiver" ]; then
    waivable="$(jq -c '.platformWaivers | (.jobs | keys) + (.aggregates | keys)' "${RELEASE_PUSH_PROOF_DIR}/release-proof-contract.json")"
  fi
  jq -nRr --argjson waivable "$waivable" '[inputs | select(. != "")
    | select((split("=") | .[-1]) != "failure" or ((split("=")[:-1] | join("=")) as $n | $waivable | index($n) | not))]
    | join(", ")' <<< "$reds"
}

# Writes the pairs the push proof accepted (its WAIVED lines in $1) as the platform_waived step output: the tracker
# record and the release notes list exactly these, never the comment's own lines.
record_platform_waived() {
  local delim
  [ -n "${GITHUB_OUTPUT:-}" ] || return 0
  delim="WAIVED_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  {
    echo "platform_waived<<${delim}"
    # shellcheck disable=SC2016 # literal Markdown code spans
    awk -F '\t' '$1 == "WAIVED" { printf "- `%s`: `%s`\n", $2, $3 }' <<< "$1"
    echo "$delim"
  } >> "$GITHUB_OUTPUT"
}

# $3, optional: the admitted platform waiver JSON (#15970); only a run that did not pass is judged with it.
require_push_validation() {
  local repo="$1" run="$2" waiver="${3:-}" id attempt sha jobs workflow evidence="null"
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
  if [ -n "$waiver" ]; then
    evidence="$(platform_waiver_evidence "$repo" "$id" "$attempt" "$waiver")" || return 1
  else
    waiver="null"
  fi
  { printf '{"workflow":%s,"jobs":%s,"waiver":%s,"evidence":%s}' "$workflow" "$jobs" "$waiver" "$evidence"; } |
    node "$RELEASE_PUSH_PROOF_HELPER" "$id" "$attempt" "$sha"
}
