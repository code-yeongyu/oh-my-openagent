#!/usr/bin/env bash
# Refuses a release while a ci:platform-red issue is open, unless the release is pinned to a source that predates every
# red the tracker records: a source older than a red cannot carry it (#15542). platform-red-first-red.sh writes one line
# per red job, "- [<job>](<url>) ...", naming where the red can start:
#   - "first red after merging ... at `<F>`; green at the commit before": the red starts at F, so F must not be in the
#     source;
#   - "... compare/<G>...<F>": the red starts somewhere after G, the last green commit, so the source must be G or older;
#   - "no green run in the last N runs": the start is unknown, so the release is refused.
# A tracker with no such line, a sha git cannot resolve, or a release without a pinned source sha is refused; the step
# log names every exempted red.
#
# env: GH_REPO, RELEASE_SHA (the pinned source; empty for a release of the dev head)
set -euo pipefail

open="$(gh issue list --label ci:platform-red --state open --json number --jq '.[].number')"
if [ -z "$open" ]; then
  echo "No open ci:platform-red issue."
  exit 0
fi
refuse() {
  echo "::error::A macOS/Windows job is red on dev ($1); fix it before releasing. Only close-when-green closes the tracker."
  exit 1
}
[ -n "${RELEASE_SHA:-}" ] || refuse "open: $(tr '\n' ' ' <<< "$open")and this release has no pinned source sha"
git cat-file -e "${RELEASE_SHA}^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$RELEASE_SHA"
resolve() { git rev-parse --verify -q "${1}^{commit}" || refuse "#$issue names $1, which git cannot resolve here"; }
for issue in $open; do
  lines="$(gh issue view "$issue" --json body,comments --jq '[.body, .comments[].body][] | split("\n")[] | select(startswith("- ["))')"
  [ -n "$lines" ] || refuse "#$issue records no red job"
  while IFS= read -r line; do
    if [[ "$line" =~ compare/([0-9a-f]{7,40})\.\.\.([0-9a-f]{7,40}) ]]; then
      green="$(resolve "${BASH_REMATCH[1]}")"
      git merge-base --is-ancestor "$RELEASE_SHA" "$green" ||
        refuse "#$issue is red after ${green:0:10}, and the release source ${RELEASE_SHA:0:10} is newer"
      echo "#$issue: a red that starts after ${green:0:10} is not in the release source ${RELEASE_SHA:0:10}; exempt."
    elif [[ "$line" =~ first\ red\ after\ merging\ .*\ at\ \`([0-9a-f]{7,40})\`.*green\ at\ the\ commit\ before ]]; then
      red="$(resolve "${BASH_REMATCH[1]}")"
      if git merge-base --is-ancestor "$red" "$RELEASE_SHA"; then
        refuse "#$issue is red from ${red:0:10}, which the release source ${RELEASE_SHA:0:10} contains"
      fi
      echo "#$issue: red from ${red:0:10} is not in the release source ${RELEASE_SHA:0:10}; exempt."
    else
      refuse "#$issue has a red whose start is unknown: ${line:0:160}"
    fi
  done <<< "$lines"
done
echo "Every open ci:platform-red red starts after the release source ${RELEASE_SHA:0:10}."
