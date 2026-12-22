#!/usr/bin/env bash
set -euo pipefail
out="${1:?usage: release-state-inventory.sh <directory>}"
mkdir -p "$out"

owner="${GITHUB_REPOSITORY%/*}"
name="${GITHUB_REPOSITORY#*/}"

page="$(gh api graphql -F owner="$owner" -F name="$name" -f query='
  query($owner:String!, $name:String!) {
    repository(owner:$owner, name:$name) {
      devRef: ref(qualifiedName:"refs/heads/dev") { target { oid } }
      masterRef: ref(qualifiedName:"refs/heads/master") { target { oid } }
      releaseRefs: refs(refPrefix:"refs/heads/release/", first:100) {
        nodes { name target { oid } }
        pageInfo { hasNextPage endCursor }
      }
      pullRequests(states:OPEN, baseRefName:"dev", first:100) {
        nodes {
          number
          state
          headRefName
          headRefOid
          headRepository { nameWithOwner }
          title
          body
          mergeable
          mergeStateStatus
          autoMergeRequest { enabledAt }
        }
        pageInfo { hasNextPage endCursor }
      }
      releases(first:100) {
        nodes { tagName isDraft publishedAt }
        pageInfo { hasNextPage endCursor }
      }
    }
  }')"

dev_oid="$(printf '%s' "$page" | jq -r '.data.repository.devRef.target.oid // ""')"
master_oid="$(printf '%s' "$page" | jq -r '.data.repository.masterRef.target.oid // ""')"
releases_json="$(printf '%s' "$page" | jq -c '.data.repository.releases.nodes // []')"
prs_json="$(printf '%s' "$page" | jq -c '.data.repository.pullRequests.nodes // []')"
refs_json="$(printf '%s' "$page" | jq -c '.data.repository.releaseRefs.nodes // []')"

rel_has_next="$(printf '%s' "$page" | jq -r '.data.repository.releases.pageInfo.hasNextPage // false')"
rel_cursor="$(printf '%s' "$page" | jq -r '.data.repository.releases.pageInfo.endCursor // ""')"
while [ "$rel_has_next" = "true" ] && [ -n "$rel_cursor" ]; do
  next="$(gh api graphql -F owner="$owner" -F name="$name" -F cursor="$rel_cursor" -f query='
    query($owner:String!, $name:String!, $cursor:String) {
      repository(owner:$owner, name:$name) {
        releases(first:100, after:$cursor) {
          nodes { tagName isDraft publishedAt }
          pageInfo { hasNextPage endCursor }
        }
      }
    }')"
  releases_json="$(jq -c -s '.[0] + (.[1].data.repository.releases.nodes // [])' <(printf '%s' "$releases_json") <(printf '%s' "$next"))"
  rel_has_next="$(printf '%s' "$next" | jq -r '.data.repository.releases.pageInfo.hasNextPage // false')"
  rel_cursor="$(printf '%s' "$next" | jq -r '.data.repository.releases.pageInfo.endCursor // ""')"
done

pr_has_next="$(printf '%s' "$page" | jq -r '.data.repository.pullRequests.pageInfo.hasNextPage // false')"
pr_cursor="$(printf '%s' "$page" | jq -r '.data.repository.pullRequests.pageInfo.endCursor // ""')"
while [ "$pr_has_next" = "true" ] && [ -n "$pr_cursor" ]; do
  next="$(gh api graphql -F owner="$owner" -F name="$name" -F cursor="$pr_cursor" -f query='
    query($owner:String!, $name:String!, $cursor:String) {
      repository(owner:$owner, name:$name) {
        pullRequests(states:OPEN, baseRefName:"dev", first:100, after:$cursor) {
          nodes {
            number
            state
            headRefName
            headRefOid
            headRepository { nameWithOwner }
            title
            body
            mergeable
            mergeStateStatus
            autoMergeRequest { enabledAt }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }')"
  prs_json="$(jq -c -s '.[0] + (.[1].data.repository.pullRequests.nodes // [])' <(printf '%s' "$prs_json") <(printf '%s' "$next"))"
  pr_has_next="$(printf '%s' "$next" | jq -r '.data.repository.pullRequests.pageInfo.hasNextPage // false')"
  pr_cursor="$(printf '%s' "$next" | jq -r '.data.repository.pullRequests.pageInfo.endCursor // ""')"
done

ref_has_next="$(printf '%s' "$page" | jq -r '.data.repository.releaseRefs.pageInfo.hasNextPage // false')"
ref_cursor="$(printf '%s' "$page" | jq -r '.data.repository.releaseRefs.pageInfo.endCursor // ""')"
while [ "$ref_has_next" = "true" ] && [ -n "$ref_cursor" ]; do
  next="$(gh api graphql -F owner="$owner" -F name="$name" -F cursor="$ref_cursor" -f query='
    query($owner:String!, $name:String!, $cursor:String) {
      repository(owner:$owner, name:$name) {
        releaseRefs: refs(refPrefix:"refs/heads/release/", first:100, after:$cursor) {
          nodes { name target { oid } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }')"
  refs_json="$(jq -c -s '.[0] + (.[1].data.repository.releaseRefs.nodes // [])' <(printf '%s' "$refs_json") <(printf '%s' "$next"))"
  ref_has_next="$(printf '%s' "$next" | jq -r '.data.repository.releaseRefs.pageInfo.hasNextPage // false')"
  ref_cursor="$(printf '%s' "$next" | jq -r '.data.repository.releaseRefs.pageInfo.endCursor // ""')"
done

published_json="$(printf '%s' "$releases_json" | jq -c '[.[] | select(.isDraft == false and .publishedAt != null) | .tagName]')"
open_json="$(printf '%s' "$prs_json" | jq -c --arg repo "$GITHUB_REPOSITORY" '[.[] |
  select(.headRepository.nameWithOwner == $repo and (.headRefName | test("^release/v[^/]+-source-state$"))) |
  {
    number,
    state: (.state // "OPEN"),
    branch: .headRefName,
    head: .headRefOid,
    title: (.title // ""),
    body: (.body // ""),
    armed: (.autoMergeRequest != null),
    mergeable: (.mergeable // "UNKNOWN"),
    mergeStateStatus: (.mergeStateStatus // "UNKNOWN")
  }]')"
refs_map="$(printf '%s' "$refs_json" | jq -c '[.[] | select(.name | test("^v[^/]+-source-state$")) | {key: ("release/" + .name), value: (.target.oid // "")}] | from_entries')"

jq -n \
  --arg devOid "$dev_oid" \
  --arg masterOid "$master_oid" \
  --argjson refs "$refs_map" \
  --argjson published "$published_json" \
  --argjson open "$open_json" \
  '{devOid: $devOid, masterOid: $masterOid, refs: $refs, published: $published, open: $open}' > "$out/snapshot.json"

printf '%s' "$published_json" | jq -r '.[]' > "$out/published"
printf '%s' "$open_json" | jq -c '.[]' > "$out/open"
