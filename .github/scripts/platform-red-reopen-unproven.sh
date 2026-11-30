#!/usr/bin/env bash
# Reopens a ci:platform-red issue closed without close-when-green's own proof. Only that job may close the tracker: it
# posts the proof comment (every tracked macOS/Windows job passed on a later dev push or pinned run) and closes in the
# same call. Any other close lets publish.yml cut a release over a red nobody proved fixed; #15784 was closed by a
# "Fixes #15784" keyword seven seconds after train 19 merged, with no Windows run behind it (#15542).
#
# env: GH_REPO, ISSUE
set -euo pipefail

proof="Every macOS/Windows job this issue tracks ran its tests and passed"
# Every page is read; a failed read fails the step and leaves the issue as it is. Absent values are "-", because empty
# fields would collapse under a tab IFS.
closed="$(gh api --paginate "repos/$GH_REPO/issues/$ISSUE/events?per_page=100" \
  --jq '.[] | select(.event == "closed") | [.created_at, (.commit_id // "-"), (.actor.login // "-")] | @tsv' | sort | tail -n 1)"
IFS=$'\t' read -r closed_at commit actor <<< "$closed"
last="$(gh api --paginate "repos/$GH_REPO/issues/$ISSUE/comments?per_page=100" \
  --jq '.[] | [.created_at, .user.login, (.body | split("\n")[0])] | @tsv' | sort | tail -n 1)"
IFS=$'\t' read -r _ author first_line <<< "$last"
if [ "${author:-}" = "github-actions[bot]" ] && [[ "${first_line:-}" == "$proof"* ]]; then
  echo "#$ISSUE was closed by close-when-green with its proof comment; leaving it closed."
  exit 0
fi
by="${actor:-someone}"
[ "${commit:--}" = "-" ] || by="commit \`${commit:0:10}\` (a closing keyword, merged by ${actor:-someone})"
gh issue reopen "$ISSUE" --comment "Reopened: ${by} closed this tracker at ${closed_at:-?} without close-when-green's proof that every tracked macOS/Windows job passed again. Only that proof closes it; reference it with \`Refs #$ISSUE\`, not a closing keyword."
echo "Reopened #$ISSUE (closed by ${by})."
