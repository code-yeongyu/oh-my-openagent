#!/usr/bin/env bash
# The current published cuts and repository-owned landing PRs, including PRs beyond the first page. A tag
# alone can be an in-flight release. Read metadata only, not the bodies and assets of every past release.
set -euo pipefail
out="${1:?usage: release-state-inventory.sh <directory>}"
mkdir -p "$out"

gh api graphql --paginate -F owner="${GITHUB_REPOSITORY%/*}" -F name="${GITHUB_REPOSITORY#*/}" -f query='
  query($owner:String!, $name:String!, $endCursor:String) {
    repository(owner:$owner, name:$name) {
      releases(first:100, after:$endCursor) {
        nodes { tagName isDraft publishedAt }
        pageInfo { hasNextPage endCursor }
      }
    }
  }' | jq -r '.data.repository.releases.nodes[] | select(.isDraft == false and .publishedAt != null) | .tagName' > "$out/published"

gh api --paginate "repos/$GITHUB_REPOSITORY/pulls?state=open&base=dev&per_page=100" |
  jq -c --arg repo "$GITHUB_REPOSITORY" '.[] | select(.head.repo.full_name == $repo and (.head.ref | test("^release/v[^/]+-source-state$"))) |
    {number,branch:.head.ref,head:.head.sha,title,body:(.body // ""),armed:(.auto_merge != null)}' > "$out/open"
