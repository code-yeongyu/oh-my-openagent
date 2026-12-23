#!/usr/bin/env bash
set -euo pipefail
out="${1:?usage: release-state-inventory.sh <directory>}"

owner="${GITHUB_REPOSITORY%/*}"
name="${GITHUB_REPOSITORY#*/}"
max_attempts="${RELEASE_STATE_INVENTORY_MAX_ATTEMPTS:-3}"
retry_base="${RELEASE_STATE_INVENTORY_RETRY_BASE_SECONDS:-2}"
snapshot_max_passes="${RELEASE_STATE_INVENTORY_SNAPSHOT_PASSES:-2}"
ref_batch_size="${RELEASE_STATE_INVENTORY_REF_BATCH_SIZE:-20}"
pr_fields='number state baseRefName headRefName headRefOid headRepository { nameWithOwner } title body mergeable mergeStateStatus autoMergeRequest { enabledAt }'

stage="$(mktemp -d "${TMPDIR:-/tmp}/release-state-inventory.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

fatal() {
  echo "release-state-inventory: FATAL [$1] $2" >&2
  exit 1
}

# Every accepted response stays in a file and is read as a whole. A jq process per field or per ref cost a third of a
# second per run on macOS and grew with the release history (#17697): one jq classifies a response, one reads it.
responses=()
response=""

classify_response='
  if length != 1 or (.[0] | type) != "object" then "non_json_body"
  else (.[0].errors | if type == "array" then . else [] end) as $errors
  | if ($errors | length) == 0 then "ok"
    elif ($errors | all(((.type // "") | test("^(TIMEOUT|RATE_LIMITED|SERVICE_UNAVAILABLE|INTERNAL)$"; "i")) or ((.message // "") | test("timeout|timed out|rate limit|Something went wrong while executing your query|temporarily unavailable"; "i")))) then "graphql_transient_error"
    else "graphql_error \($errors | tojson)" end
  end'

# Runs one GraphQL request with bounded retries, leaves its body in $response and records it in responses.
gql_call() {
  local label="$1"
  shift
  local attempt=1 rc verdict err_file="$stage/gql-err" err="" body="" transient_reason=""
  response="$stage/response-${#responses[@]}.json"
  while true; do
    rc=0
    gh api graphql "$@" >"$response" 2>"$err_file" || rc=$?
    if [ "$rc" -eq 0 ]; then
      verdict="$(jq -rs "$classify_response" "$response" 2>/dev/null)" || verdict="non_json_body"
      case "$verdict" in
        ok)
          responses+=("$response")
          return 0
          ;;
        "graphql_error "*) fatal "graphql_error" "${label} (attempt ${attempt}/${max_attempts}): ${verdict#graphql_error }" ;;
        *) transient_reason="$verdict" ;;
      esac
    fi

    err="$(<"$err_file")"
    body="$(<"$response")"
    if [ "$rc" -ne 0 ]; then
      if printf '%s' "$err" | grep -Eiq 'HTTP 403\b' && printf '%s' "$err" | grep -Eiq 'rate limit'; then
        transient_reason="gh_403_rate_limit"
      elif printf '%s' "$err" | grep -Eiq 'HTTP 4[0-9]{2}\b|Bad credentials|Resource not accessible|Could not resolve to a Repository'; then
        fatal "http_client_error" "${label} (attempt ${attempt}/${max_attempts}): ${err:-$body}"
      elif printf '%s\n%s' "$err" "$body" | grep -Eiq 'HTTP 5[0-9]{2}\b|\b50[0234]\b|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|TLS handshake timeout|i/o timeout|connection reset|connection refused|socket hang up|unexpected EOF|\bEOF\b|dial tcp|no such host|timed out|invalid character .<|<html|<!doctype html|RATE_LIMITED|rate limit|TIMEOUT|Something went wrong while executing your query'; then
        transient_reason="gh_transient_exit_${rc}"
      else
        fatal "gh_error" "${label} (attempt ${attempt}/${max_attempts}): ${err:-$body}"
      fi
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      fatal "transient_exhausted:${transient_reason}" "${label} failed after ${attempt}/${max_attempts} attempts: ${err:-${body:0:300}}"
    fi
    echo "release-state-inventory: transient [${transient_reason}] on ${label} (attempt ${attempt}/${max_attempts}); retrying" >&2
    if [ "$retry_base" -gt 0 ]; then sleep $(( retry_base * attempt )); fi
    attempt=$(( attempt + 1 ))
  done
}

# next_cursor: "" on the last page. A malformed connection raises, and read_response turns that into a red run.
jq_defs='
  def next_cursor($at):
    if (type != "object") or (.nodes | type != "array") or (.pageInfo | type != "object") then error("\($at) is not a connection")
    elif .pageInfo.hasNextPage != true then ""
    elif ((.pageInfo.endCursor // "") | length) == 0 then error("\($at) reported hasNextPage=true without endCursor")
    else .pageInfo.endCursor end;
  def repository: .data.repository | if type == "object" then . else error("missing repository") end;
  def source_refs: .data.repository.releaseRefs?.nodes[]? | select(.name | test("^v[^/\\\\\"[:space:]]+-source-state$"));'

# Reads $response with one jq program and leaves its lines in $stage/fields.
read_response() {
  local label="$1" program="$2"
  shift 2
  if ! jq -r "$jq_defs $program" "$response" "$@" >"$stage/fields" 2>"$stage/jq-err"; then
    fatal "malformed_payload" "${label} failed shape check: $(<"$stage/jq-err")"
  fi
}

# Follows one connection from the cursor of its first page: read_more <label> <cursor> <jq path> <gh args...>
read_more() {
  local label="$1" cursor="$2" path="$3"
  shift 3
  while [ -n "$cursor" ]; do
    gql_call "$label" -F cursor="$cursor" "$@"
    read_response "$label" "$path | next_cursor(\"$label\")"
    read -r cursor <"$stage/fields"
  done
}

read_snapshot_once() {
  snapshot_skew=0
  responses=()
  local search_q="repo:${GITHUB_REPOSITORY} is:pr is:open base:dev head:release/"
  local dev_oid master_oid rel_cursor ref_cursor search_cursor
  gql_call "initial_inventory" -F owner="$owner" -F name="$name" -F searchQ="$search_q" -f query="query(\$owner:String!, \$name:String!, \$searchQ:String!) { repository(owner:\$owner, name:\$name) { devRef: ref(qualifiedName:\"refs/heads/dev\") { target { oid } } masterRef: ref(qualifiedName:\"refs/heads/master\") { target { oid } } releaseRefs: refs(refPrefix:\"refs/heads/release/\", first:100) { nodes { name target { oid } } pageInfo { hasNextPage endCursor } } releases(first:100) { nodes { tagName isDraft publishedAt } pageInfo { hasNextPage endCursor } } } search(query:\$searchQ, type:ISSUE, first:100) { nodes { ... on PullRequest { ${pr_fields} } } pageInfo { hasNextPage endCursor } } }"
  read_response "initial_inventory" 'repository as $r
    | ($r.devRef.target.oid // ""), ($r.masterRef.target.oid // ""),
      ($r.releases | next_cursor("releases")), ($r.releaseRefs | next_cursor("releaseRefs")), (.data.search | next_cursor("search"))'
  { read -r dev_oid; read -r master_oid; read -r rel_cursor; read -r ref_cursor; read -r search_cursor; } <"$stage/fields"

  read_more "releases_page" "$rel_cursor" '.data.repository.releases' -F owner="$owner" -F name="$name" -f query='query($owner:String!, $name:String!, $cursor:String) { repository(owner:$owner, name:$name) { releases(first:100, after:$cursor) { nodes { tagName isDraft publishedAt } pageInfo { hasNextPage endCursor } } } }'
  read_more "release_refs_page" "$ref_cursor" '.data.repository.releaseRefs' -F owner="$owner" -F name="$name" -f query='query($owner:String!, $name:String!, $cursor:String) { repository(owner:$owner, name:$name) { releaseRefs: refs(refPrefix:"refs/heads/release/", first:100, after:$cursor) { nodes { name target { oid } } pageInfo { hasNextPage endCursor } } } }'
  read_more "deleted_head_pr_search" "$search_cursor" '.data.search' -F q="$search_q" -f query="query(\$q:String!, \$cursor:String) { search(query:\$q, type:ISSUE, first:100, after:\$cursor) { nodes { ... on PullRequest { ${pr_fields} } } pageInfo { hasNextPage endCursor } } }"

  local ref_name ref_oid
  local -a ref_names=() ref_oids=()
  jq -r "$jq_defs"'source_refs | "\(.name) \(.target.oid // "")"' "${responses[@]}" >"$stage/source-refs"
  while read -r ref_name ref_oid; do
    ref_names+=("$ref_name")
    ref_oids+=("$ref_oid")
  done <"$stage/source-refs"

  local idx=0 total_refs="${#ref_names[@]}"
  while [ "$idx" -lt "$total_refs" ]; do
    local first="$idx" q_fields="" verdict pr_cursor
    local -a pr_cursors=()
    while [ "$idx" -lt $(( first + ref_batch_size )) ] && [ "$idx" -lt "$total_refs" ]; do
      q_fields+=" r$(( idx - first )): ref(qualifiedName:\"refs/heads/release/${ref_names[$idx]}\") { name target { oid } associatedPullRequests(states:OPEN, first:5) { nodes { ${pr_fields} } pageInfo { hasNextPage endCursor } } }"
      idx=$(( idx + 1 ))
    done

    gql_call "associated_prs_batch" -F owner="$owner" -F name="$name" -f query="query(\$owner:String!, \$name:String!) { repository(owner:\$owner, name:\$name) { devRef: ref(qualifiedName:\"refs/heads/dev\") { target { oid } } masterRef: ref(qualifiedName:\"refs/heads/master\") { target { oid } }${q_fields} } }"
    read_response "associated_prs_batch" 'repository as $r
      | [$ARGS.positional | to_entries[] | . as $want | $r["r\($want.key)"] | select((type != "object") or (.target.oid // "") != $want.value)] as $moved
      | if ($r.devRef.target.oid // "") != $dev or ($r.masterRef.target.oid // "") != $master or ($moved | length) > 0 then "moved"
        else "same", ($ARGS.positional | keys[] | $r["r\(.)"].associatedPullRequests | next_cursor("associated_prs")) end' \
      --arg dev "$dev_oid" --arg master "$master_oid" --args "${ref_oids[@]:$first:$(( idx - first ))}"
    {
      read -r verdict
      while read -r pr_cursor; do pr_cursors+=("$pr_cursor"); done
    } <"$stage/fields"
    if [ "$verdict" = "moved" ]; then snapshot_skew=1; return 0; fi

    local j=0
    while [ "$j" -lt "${#pr_cursors[@]}" ]; do
      pr_cursor="${pr_cursors[$j]}"
      while [ -n "$pr_cursor" ]; do
        gql_call "associated_prs_more" -F owner="$owner" -F name="$name" -F qn="refs/heads/release/${ref_names[$(( first + j ))]}" -F cursor="$pr_cursor" -f query="query(\$owner:String!, \$name:String!, \$qn:String!, \$cursor:String) { repository(owner:\$owner, name:\$name) { ref(qualifiedName:\$qn) { target { oid } associatedPullRequests(states:OPEN, first:20, after:\$cursor) { nodes { ${pr_fields} } pageInfo { hasNextPage endCursor } } } } }"
        read_response "associated_prs_more" '.data.repository.ref | if type == "object" then "same", (.associatedPullRequests | next_cursor("associated_prs_more")) else "moved" end'
        { read -r verdict; read -r pr_cursor || true; } <"$stage/fields"
        if [ "$verdict" = "moved" ]; then snapshot_skew=1; return 0; fi
      done
      j=$(( j + 1 ))
    done
  done
}

snapshot_skew=0
pass=1
while true; do
  read_snapshot_once
  if [ "$snapshot_skew" -eq 0 ]; then break; fi
  if [ "$pass" -lt "$snapshot_max_passes" ]; then
    echo "release-state-inventory: ref moved mid-snapshot (pass ${pass}/${snapshot_max_passes}); re-reading" >&2
    pass=$(( pass + 1 ))
    continue
  fi
  fatal "snapshot_skew" "repository refs moved across ${pass}/${snapshot_max_passes} snapshot passes"
done

# The first response holds dev and master; every response adds the releases, refs and pull requests it carries.
jq -s --arg repo "$GITHUB_REPOSITORY" "$jq_defs"'
  [.[].data.repository] as $repos
  | ([$repos[] | to_entries[]? | .value | objects | .associatedPullRequests?.nodes[]?] + [.[].data.search?.nodes[]? | select(type == "object" and (.number? | type == "number"))]) as $prs
  | {
      devOid: ($repos[0].devRef.target.oid // ""),
      masterOid: ($repos[0].masterRef.target.oid // ""),
      refs: ([.[] | source_refs | {key: ("release/" + .name), value: (.target.oid // "")}] | from_entries),
      published: [$repos[].releases?.nodes[]? | select(.isDraft == false and .publishedAt != null) | .tagName],
      open: ($prs
        | map(select((.state // "OPEN") == "OPEN" and (.baseRefName // "dev") == "dev" and .headRepository.nameWithOwner == $repo and (.headRefName | test("^release/v[^/]+-source-state$"))))
        | group_by(.number) | map(.[0])
        | map({ number, state: (.state // "OPEN"), branch: .headRefName, head: .headRefOid, title: (.title // ""), body: (.body // ""), armed: (.autoMergeRequest != null), mergeable: (.mergeable // "UNKNOWN"), mergeStateStatus: (.mergeStateStatus // "UNKNOWN") }))
    }' "${responses[@]}" >"$stage/snapshot.json"

# mergeStateStatus is BLOCKED while a check is pending, too, so ask for the required checks themselves (#17615). isRequired
# needs the pull request's number, which only the snapshot knows.
check_responses="${#responses[@]}"
while read -r pr_number; do
  check_cursor=""
  while true; do
    gql_call "required_checks" -F owner="$owner" -F name="$name" -F number="$pr_number" ${check_cursor:+-F cursor="$check_cursor"} -f query='query($owner:String!, $name:String!, $number:Int!, $cursor:String) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { number commits(last:1) { nodes { commit { oid statusCheckRollup { contexts(first:100, after:$cursor) { nodes { __typename ... on CheckRun { name status conclusion startedAt isRequired(pullRequestNumber:$number) } ... on StatusContext { context state isRequired(pullRequestNumber:$number) } } pageInfo { hasNextPage endCursor } } } } } } } } }'
    read_response "required_checks" '.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup | if . == null then "" else .contexts | next_cursor("required_checks") end'
    read -r check_cursor <"$stage/fields"
    if [ -z "$check_cursor" ]; then break; fi
  done
done < <(jq -r '.open[].number' "$stage/snapshot.json")

if [ "${#responses[@]}" -gt "$check_responses" ]; then
  # Red means completed and not passed. A check that runs again is pending, whatever its earlier run said.
  jq -s '
    def red: if any(.[]; .__typename == "CheckRun" and .status != "COMPLETED") then false
      else max_by(.startedAt // "") | (.conclusion // .state) | IN("SUCCESS", "NEUTRAL", "SKIPPED", "PENDING", "EXPECTED") | not end;
    [.[1:][].data.repository.pullRequest] as $pulls
    | .[0]
    | .open |= map(. as $pr | .requiredCheckFailed = ([
        $pulls[] | select(.number == $pr.number) | .commits.nodes[0].commit | select(.oid == $pr.head)
        | .statusCheckRollup.contexts.nodes[]? | select(.isRequired)
      ] | group_by(.name // .context) | any(.[]; red)))' \
    "$stage/snapshot.json" "${responses[@]:$check_responses}" >"$stage/snapshot-checked.json"
  mv "$stage/snapshot-checked.json" "$stage/snapshot.json"
fi
jq -r '.published[]' "$stage/snapshot.json" >"$stage/published"
jq -c '.open[]' "$stage/snapshot.json" >"$stage/open"

mkdir -p "$out"
mv "$stage/snapshot.json" "$stage/published" "$stage/open" "$out/"
