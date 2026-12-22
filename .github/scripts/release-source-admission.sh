#!/usr/bin/env bash

# Admission of a pinned release source (source_sha). publish.yml runs it read-only before anything is written or
# dispatched for that source (pin-ci) and again in gate-reuse, from the dispatch commit's checkout (full history), so
# both judge the same canonical SHA. Exits the step on refusal; on success SOURCE_SHA holds the canonical lowercase SHA.
# env: SOURCE_SHA, LAZYCODEX_ONLY, RELEASE_CHANNEL, PREPARED_RELEASE_SHA, GITHUB_SHA
admit_release_source() {
  if ! [[ "$SOURCE_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then
    echo "::error::A release needs source_sha: a full dev commit SHA with green CI (LazyCodex-only releases too, #16412)."
    exit 1
  fi
  SOURCE_SHA="$(git rev-parse --verify "$SOURCE_SHA")"
  if [ "$(git cat-file -t "$SOURCE_SHA")" != commit ] || ! git merge-base --is-ancestor "$SOURCE_SHA" origin/dev; then
    echo "::error::source_sha ${SOURCE_SHA} is not on dev."
    exit 1
  fi
  # A stable release fast-forwards master to its tag, so its pin must contain master. A beta or a LazyCodex-only release
  # never pushes master (the mirror step skips both), so a stable stamp on master that has not landed on dev yet must not
  # refuse them (#16666).
  if [ "${RELEASE_CHANNEL:-}" != beta ] && [ "${LAZYCODEX_ONLY:-}" != true ] &&
    ! git merge-base --is-ancestor refs/remotes/origin/master "$SOURCE_SHA"; then
    echo "::error::Pinned source ${SOURCE_SHA} does not contain origin/master; refusing a release that cannot fast-forward the mirror."
    exit 1
  fi
  # The prepared source is the stamp the parent published on release/v<version> and tagged: this run's own commit, with
  # the pin as first parent. It never has to reach dev (#14818); the stamp proof judges its delta from the pin.
  # A LazyCodex-only release stamps nothing: it publishes the pin itself, so its prepared source is the pin.
  if [ -n "$PREPARED_RELEASE_SHA" ] && [ "${LAZYCODEX_ONLY:-}" = true ]; then
    if [ "$PREPARED_RELEASE_SHA" != "$GITHUB_SHA" ] || [ "$(git rev-parse --verify "$PREPARED_RELEASE_SHA")" != "$SOURCE_SHA" ]; then
      echo "::error::A LazyCodex-only release publishes its pin as-is: the prepared source must be ${SOURCE_SHA}."
      exit 1
    fi
    return 0
  fi
  if [ -n "$PREPARED_RELEASE_SHA" ] && {
    [ "$PREPARED_RELEASE_SHA" != "$GITHUB_SHA" ] ||
    [ "$(git rev-parse "${PREPARED_RELEASE_SHA}^1")" != "$SOURCE_SHA" ];
  }; then
    echo "::error::The prepared source must be a stamp whose first parent is ${SOURCE_SHA}."
    exit 1
  fi
  if [ -z "${PREPARED_RELEASE_SHA:-}" ] && [ "${LAZYCODEX_ONLY:-}" != true ]; then
    local pending_fragments tag stamp deleted overlap published_tags filter_published
    pending_fragments="$(git ls-tree -r --name-only "$SOURCE_SHA" -- changes/unreleased | grep -E '^changes/unreleased/[0-9]+\.md$' | sort || true)"
    if [ -n "$pending_fragments" ]; then
      if [ "$(git rev-parse --is-shallow-repository 2>/dev/null || true)" = true ]; then
        git fetch -q --unshallow origin >/dev/null 2>&1 || true
      fi
      published_tags=""
      filter_published=0
      if [ -n "${PUBLISHED_RELEASE_TAGS_FILE:-}" ] && [ -f "${PUBLISHED_RELEASE_TAGS_FILE}" ]; then
        published_tags="$(cat "${PUBLISHED_RELEASE_TAGS_FILE}")"
        filter_published=1
      elif [ "${PUBLISHED_RELEASE_TAGS+set}" = "set" ]; then
        published_tags="${PUBLISHED_RELEASE_TAGS}"
        filter_published=1
      elif [ "${RELEASE_ADMISSION_SKIP_PUBLISHED_FILTER:-}" != "1" ] && [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh >/dev/null 2>&1; then
        if published_tags="$(gh api graphql --paginate -F owner="${GITHUB_REPOSITORY%/*}" -F name="${GITHUB_REPOSITORY#*/}" -f query='
          query($owner:String!, $name:String!, $endCursor:String) {
            repository(owner:$owner, name:$name) {
              releases(first:100, after:$endCursor) {
                nodes { tagName isDraft publishedAt }
                pageInfo { hasNextPage endCursor }
              }
            }
          }' | jq -r '.data.repository.releases.nodes[] | select(.isDraft == false and .publishedAt != null) | .tagName')"; then
          filter_published=1
        fi
      fi
      while IFS= read -r tag; do
        [ -n "$tag" ] || continue
        [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || continue
        if [ -n "${EXCLUDE_RELEASE_TAG:-}" ] && [ "$tag" = "${EXCLUDE_RELEASE_TAG}" ]; then
          continue
        fi
        if [ "$filter_published" = 1 ] && ! printf '%s\n' "$published_tags" | grep -Fxq "$tag"; then
          echo "::notice::Ignoring unpublished unmerged tag ${tag} during release source admission."
          continue
        fi
        stamp="$(git rev-parse --verify "refs/tags/${tag}^{commit}" 2>/dev/null || true)"
        [ -n "$stamp" ] || continue
        if ! git cat-file -e "${stamp}^1^{commit}" 2>/dev/null; then
          if [ "$(git rev-parse --is-shallow-repository 2>/dev/null || true)" != true ] &&
            [ "$(git rev-list --parents -n 1 "$stamp" | wc -w)" -le 1 ]; then
            continue
          fi
          echo "::error::Refusing release cut on ${SOURCE_SHA}: cannot verify whether unlanded release tag ${tag} (${stamp}) consumed pending changelog fragments because its parent commit (${stamp}^1) is missing in this checkout."
          exit 1
        fi
        deleted="$(git diff-tree -r --no-renames --diff-filter=D --name-only "${stamp}^1" "$stamp" -- changes/unreleased | grep -E '^changes/unreleased/[0-9]+\.md$' | sort || true)"
        [ -n "$deleted" ] || continue
        overlap="$(comm -12 <(printf '%s\n' "$pending_fragments") <(printf '%s\n' "$deleted") || true)"
        if [ -n "$overlap" ]; then
          echo "::error::Refusing release cut on ${SOURCE_SHA}: unlanded release tag ${tag} (${stamp}) already consumed pending changelog fragment(s): $(printf '%s' "$overlap" | tr '\n' ' ')."
          exit 1
        fi
      done < <(git tag --no-merged origin/dev --list 'v*')
    fi
  fi
}
