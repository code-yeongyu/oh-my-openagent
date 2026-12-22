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

gql_call() {
  local label="$1"
  shift
  local attempt=1 rc=0 body="" err="" err_file="" transient_reason=""
  err_file="$(mktemp "$stage/gql-err.XXXXXX")"
  while true; do
    body=""
    rc=0
    if body="$(gh api graphql "$@" 2>"$err_file")"; then rc=0; else rc=$?; fi
    err="$(cat "$err_file")"
    transient_reason=""

    if [ "$rc" -ne 0 ]; then
      if printf '%s' "$err" | grep -Eiq 'HTTP 403\b' && printf '%s' "$err" | grep -Eiq 'rate limit'; then
        transient_reason="gh_403_rate_limit"
      elif printf '%s' "$err" | grep -Eiq 'HTTP 4[0-9]{2}\b|Bad credentials|Resource not accessible|Could not resolve to a Repository'; then
        rm -f "$err_file"
        fatal "http_client_error" "${label} (attempt ${attempt}/${max_attempts}): ${err:-$body}"
      elif printf '%s\n%s' "$err" "$body" | grep -Eiq 'HTTP 5[0-9]{2}\b|\b50[0234]\b|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|TLS handshake timeout|i/o timeout|connection reset|connection refused|socket hang up|unexpected EOF|\bEOF\b|dial tcp|no such host|timed out|invalid character .<|<html|<!doctype html|RATE_LIMITED|rate limit|TIMEOUT|Something went wrong while executing your query'; then
        transient_reason="gh_transient_exit_${rc}"
      else
        rm -f "$err_file"
        fatal "gh_error" "${label} (attempt ${attempt}/${max_attempts}): ${err:-$body}"
      fi
    elif [ -z "$body" ] || ! printf '%s' "$body" | jq -e 'type == "object"' >/dev/null 2>&1; then
      transient_reason="non_json_body"
    elif printf '%s' "$body" | jq -e '(.errors | type == "array") and (.errors | length > 0)' >/dev/null 2>&1; then
      if printf '%s' "$body" | jq -e '.errors | all(((.type // "") | test("^(TIMEOUT|RATE_LIMITED|SERVICE_UNAVAILABLE|INTERNAL)$"; "i")) or ((.message // "") | test("timeout|timed out|rate limit|Something went wrong while executing your query|temporarily unavailable"; "i")))' >/dev/null 2>&1; then
        transient_reason="graphql_transient_error"
      else
        local err_summary
        err_summary="$(printf '%s' "$body" | jq -c '.errors')"
        rm -f "$err_file"
        fatal "graphql_error" "${label} (attempt ${attempt}/${max_attempts}): ${err_summary}"
      fi
    else
      rm -f "$err_file"
      printf '%s' "$body"
      return 0
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      rm -f "$err_file"
      fatal "transient_exhausted:${transient_reason}" "${label} failed after ${attempt}/${max_attempts} attempts: ${err:-${body:0:300}}"
    fi
    echo "release-state-inventory: transient [${transient_reason}] on ${label} (attempt ${attempt}/${max_attempts}); retrying" >&2
    if [ "$retry_base" -gt 0 ]; then sleep $(( retry_base * attempt )); fi
    attempt=$(( attempt + 1 ))
  done
}

require_jq() {
  if ! printf '%s' "$2" | jq -e "$3" >/dev/null 2>&1; then
    fatal "malformed_payload" "$1 failed shape check: $3"
  fi
}

check_page_info() {
  require_jq "$1" "$2" "(${3}.nodes | type == \"array\") and (${3}.pageInfo | type == \"object\")"
  if printf '%s' "$2" | jq -e "(${3}.pageInfo.hasNextPage == true) and (((${3}.pageInfo.endCursor // \"\") | length) == 0)" >/dev/null 2>&1; then
    fatal "malformed_payload" "$1 reported hasNextPage=true without endCursor"
  fi
}

read_snapshot_once() {
  snapshot_skew=0
  local search_q="repo:${GITHUB_REPOSITORY} is:pr is:open base:dev head:release/"
  local page next
  page="$(gql_call "initial_inventory" -F owner="$owner" -F name="$name" -F searchQ="$search_q" -f query="query(\$owner:String!, \$name:String!, \$searchQ:String!) { repository(owner:\$owner, name:\$name) { devRef: ref(qualifiedName:\"refs/heads/dev\") { target { oid } } masterRef: ref(qualifiedName:\"refs/heads/master\") { target { oid } } releaseRefs: refs(refPrefix:\"refs/heads/release/\", first:100) { nodes { name target { oid } } pageInfo { hasNextPage endCursor } } releases(first:100) { nodes { tagName isDraft publishedAt } pageInfo { hasNextPage endCursor } } } search(query:\$searchQ, type:ISSUE, first:100) { nodes { ... on PullRequest { ${pr_fields} } } pageInfo { hasNextPage endCursor } } }")"
  require_jq "initial_inventory" "$page" '.data.repository | type == "object"'
  check_page_info "initial_inventory.releases" "$page" '.data.repository.releases'
  check_page_info "initial_inventory.releaseRefs" "$page" '.data.repository.releaseRefs'
  check_page_info "initial_inventory.search" "$page" '.data.search'

  dev_oid="$(printf '%s' "$page" | jq -r '.data.repository.devRef.target.oid // ""')"
  master_oid="$(printf '%s' "$page" | jq -r '.data.repository.masterRef.target.oid // ""')"
  releases_json="$(printf '%s' "$page" | jq -c '.data.repository.releases.nodes')"
  refs_json="$(printf '%s' "$page" | jq -c '.data.repository.releaseRefs.nodes')"
  search_prs_json="$(printf '%s' "$page" | jq -c '[.data.search.nodes[] | select(type == "object" and (.number? | type == "number"))]')"

  local rel_has_next rel_cursor
  rel_has_next="$(printf '%s' "$page" | jq -r '.data.repository.releases.pageInfo.hasNextPage // false')"
  rel_cursor="$(printf '%s' "$page" | jq -r '.data.repository.releases.pageInfo.endCursor // ""')"
  while [ "$rel_has_next" = "true" ]; do
    next="$(gql_call "releases_page" -F owner="$owner" -F name="$name" -F cursor="$rel_cursor" -f query='query($owner:String!, $name:String!, $cursor:String) { repository(owner:$owner, name:$name) { releases(first:100, after:$cursor) { nodes { tagName isDraft publishedAt } pageInfo { hasNextPage endCursor } } } }')"
    check_page_info "releases_page" "$next" '.data.repository.releases'
    releases_json="$(jq -c -s '.[0] + .[1].data.repository.releases.nodes' <(printf '%s' "$releases_json") <(printf '%s' "$next"))"
    rel_has_next="$(printf '%s' "$next" | jq -r '.data.repository.releases.pageInfo.hasNextPage // false')"
    rel_cursor="$(printf '%s' "$next" | jq -r '.data.repository.releases.pageInfo.endCursor // ""')"
  done

  local ref_has_next ref_cursor
  ref_has_next="$(printf '%s' "$page" | jq -r '.data.repository.releaseRefs.pageInfo.hasNextPage // false')"
  ref_cursor="$(printf '%s' "$page" | jq -r '.data.repository.releaseRefs.pageInfo.endCursor // ""')"
  while [ "$ref_has_next" = "true" ]; do
    next="$(gql_call "release_refs_page" -F owner="$owner" -F name="$name" -F cursor="$ref_cursor" -f query='query($owner:String!, $name:String!, $cursor:String) { repository(owner:$owner, name:$name) { releaseRefs: refs(refPrefix:"refs/heads/release/", first:100, after:$cursor) { nodes { name target { oid } } pageInfo { hasNextPage endCursor } } } }')"
    check_page_info "release_refs_page" "$next" '.data.repository.releaseRefs'
    refs_json="$(jq -c -s '.[0] + .[1].data.repository.releaseRefs.nodes' <(printf '%s' "$refs_json") <(printf '%s' "$next"))"
    ref_has_next="$(printf '%s' "$next" | jq -r '.data.repository.releaseRefs.pageInfo.hasNextPage // false')"
    ref_cursor="$(printf '%s' "$next" | jq -r '.data.repository.releaseRefs.pageInfo.endCursor // ""')"
  done

  local s_has_next s_cursor
  s_has_next="$(printf '%s' "$page" | jq -r '.data.search.pageInfo.hasNextPage // false')"
  s_cursor="$(printf '%s' "$page" | jq -r '.data.search.pageInfo.endCursor // ""')"
  while [ "$s_has_next" = "true" ]; do
    next="$(gql_call "deleted_head_pr_search" -F q="$search_q" -F cursor="$s_cursor" -f query="query(\$q:String!, \$cursor:String) { search(query:\$q, type:ISSUE, first:100, after:\$cursor) { nodes { ... on PullRequest { ${pr_fields} } } pageInfo { hasNextPage endCursor } } }")"
    check_page_info "deleted_head_pr_search" "$next" '.data.search'
    search_prs_json="$(jq -c -s '.[0] + [.[1].data.search.nodes[] | select(type == "object" and (.number? | type == "number"))]' <(printf '%s' "$search_prs_json") <(printf '%s' "$next"))"
    s_has_next="$(printf '%s' "$next" | jq -r '.data.search.pageInfo.hasNextPage // false')"
    s_cursor="$(printf '%s' "$next" | jq -r '.data.search.pageInfo.endCursor // ""')"
  done

  source_refs_json="$(printf '%s' "$refs_json" | jq -c '[.[] | select(.name | test("^v[^/\\\\\"[:space:]]+-source-state$"))]')"
  refs_map="$(printf '%s' "$source_refs_json" | jq -c '[.[] | {key: ("release/" + .name), value: (.target.oid // "")}] | from_entries')"

  assoc_prs_json="[]"
  local total_refs idx=0
  total_refs="$(printf '%s' "$source_refs_json" | jq -r 'length')"
  while [ "$idx" -lt "$total_refs" ]; do
    local batch_end=$(( idx + ref_batch_size )) q_fields="" b_idx=0 ref_name ref_oid
    local -a batch_names=() batch_oids=()
    while [ "$idx" -lt "$batch_end" ] && [ "$idx" -lt "$total_refs" ]; do
      ref_name="$(printf '%s' "$source_refs_json" | jq -r ".[$idx].name")"
      ref_oid="$(printf '%s' "$source_refs_json" | jq -r ".[$idx].target.oid // \"\"")"
      batch_names+=("$ref_name")
      batch_oids+=("$ref_oid")
      q_fields+=" r${b_idx}: ref(qualifiedName:\"refs/heads/release/${ref_name}\") { name target { oid } associatedPullRequests(states:OPEN, first:5) { nodes { ${pr_fields} } pageInfo { hasNextPage endCursor } } }"
      b_idx=$(( b_idx + 1 ))
      idx=$(( idx + 1 ))
    done

    local batch_res batch_dev batch_master
    batch_res="$(gql_call "associated_prs_batch" -F owner="$owner" -F name="$name" -f query="query(\$owner:String!, \$name:String!) { repository(owner:\$owner, name:\$name) { devRef: ref(qualifiedName:\"refs/heads/dev\") { target { oid } } masterRef: ref(qualifiedName:\"refs/heads/master\") { target { oid } }${q_fields} } }")"
    require_jq "associated_prs_batch" "$batch_res" '.data.repository | type == "object"'
    batch_dev="$(printf '%s' "$batch_res" | jq -r '.data.repository.devRef.target.oid // ""')"
    batch_master="$(printf '%s' "$batch_res" | jq -r '.data.repository.masterRef.target.oid // ""')"
    if [ "$batch_dev" != "$dev_oid" ] || [ "$batch_master" != "$master_oid" ]; then snapshot_skew=1; return 0; fi

    local j=0
    while [ "$j" -lt "$b_idx" ]; do
      if ! printf '%s' "$batch_res" | jq -e ".data.repository.r${j} | type == \"object\"" >/dev/null 2>&1; then snapshot_skew=1; return 0; fi
      if [ "$(printf '%s' "$batch_res" | jq -r ".data.repository.r${j}.target.oid // \"\"")" != "${batch_oids[$j]}" ]; then snapshot_skew=1; return 0; fi
      check_page_info "associated_prs.r${j}" "$batch_res" ".data.repository.r${j}.associatedPullRequests"
      assoc_prs_json="$(jq -c -s ".[0] + .[1].data.repository.r${j}.associatedPullRequests.nodes" <(printf '%s' "$assoc_prs_json") <(printf '%s' "$batch_res"))"

      local pr_next pr_cur
      pr_next="$(printf '%s' "$batch_res" | jq -r ".data.repository.r${j}.associatedPullRequests.pageInfo.hasNextPage // false")"
      pr_cur="$(printf '%s' "$batch_res" | jq -r ".data.repository.r${j}.associatedPullRequests.pageInfo.endCursor // \"\"")"
      while [ "$pr_next" = "true" ]; do
        local pr_page
        pr_page="$(gql_call "associated_prs_more" -F owner="$owner" -F name="$name" -F qn="refs/heads/release/${batch_names[$j]}" -F cursor="$pr_cur" -f query="query(\$owner:String!, \$name:String!, \$qn:String!, \$cursor:String) { repository(owner:\$owner, name:\$name) { ref(qualifiedName:\$qn) { target { oid } associatedPullRequests(states:OPEN, first:20, after:\$cursor) { nodes { ${pr_fields} } pageInfo { hasNextPage endCursor } } } } }")"
        if ! printf '%s' "$pr_page" | jq -e '.data.repository.ref | type == "object"' >/dev/null 2>&1; then snapshot_skew=1; return 0; fi
        check_page_info "associated_prs_more" "$pr_page" '.data.repository.ref.associatedPullRequests'
        assoc_prs_json="$(jq -c -s '.[0] + .[1].data.repository.ref.associatedPullRequests.nodes' <(printf '%s' "$assoc_prs_json") <(printf '%s' "$pr_page"))"
        pr_next="$(printf '%s' "$pr_page" | jq -r '.data.repository.ref.associatedPullRequests.pageInfo.hasNextPage // false')"
        pr_cur="$(printf '%s' "$pr_page" | jq -r '.data.repository.ref.associatedPullRequests.pageInfo.endCursor // ""')"
      done
      j=$(( j + 1 ))
    done
  done
}

dev_oid="" master_oid="" releases_json="[]" refs_json="[]" source_refs_json="[]" refs_map="{}" assoc_prs_json="[]" search_prs_json="[]" snapshot_skew=0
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

published_json="$(printf '%s' "$releases_json" | jq -c '[.[] | select(.isDraft == false and .publishedAt != null) | .tagName]')"
open_json="$(jq -c -s --arg repo "$GITHUB_REPOSITORY" '
  (.[0] + .[1])
  | map(select((.state // "OPEN") == "OPEN" and (.baseRefName // "dev") == "dev" and .headRepository.nameWithOwner == $repo and (.headRefName | test("^release/v[^/]+-source-state$"))))
  | group_by(.number) | map(.[0])
  | map({ number, state: (.state // "OPEN"), branch: .headRefName, head: .headRefOid, title: (.title // ""), body: (.body // ""), armed: (.autoMergeRequest != null), mergeable: (.mergeable // "UNKNOWN"), mergeStateStatus: (.mergeStateStatus // "UNKNOWN") })' <(printf '%s' "$assoc_prs_json") <(printf '%s' "$search_prs_json"))"

jq -n --arg devOid "$dev_oid" --arg masterOid "$master_oid" --argjson refs "$refs_map" --argjson published "$published_json" --argjson open "$open_json" \
  '{devOid: $devOid, masterOid: $masterOid, refs: $refs, published: $published, open: $open}' > "$stage/snapshot.json"
printf '%s' "$published_json" | jq -r '.[]' > "$stage/published"
printf '%s' "$open_json" | jq -c '.[]' > "$stage/open"

mkdir -p "$out"
mv "$stage/snapshot.json" "$out/snapshot.json"
mv "$stage/published" "$out/published"
mv "$stage/open" "$out/open"
