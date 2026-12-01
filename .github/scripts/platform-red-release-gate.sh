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
# PLATFORM_RED_WAIVER (#15695) waives ONE open tracker for ONE release source: the URL of an admin or maintainer's
# unedited comment, at most 7 days old, on that tracker, holding exactly one ```platform-red-waiver block that names the
# release source (release_sha: <40 hex>), the base run where the same tests were already red (base_run: <run URL>, a
# failed run on a strict ancestor of the source) and each covered test (test: <name>). job_test: <job> :: <test key> lines
# (#15970, at most 30) name the macOS/Windows test failures the release push proof may accept in the release's own CI
# run; this step only parses them and hands them on as waiver_platform. The dispatcher must be admin or maintain too; the tag-dispatched prepared-source
# child runs as github-actions[bot] and inherits the waiver its parent already admitted. Every other open tracker still
# goes through the rules above. Format: docs/reference/release-process.md.
#
# env: GH_REPO, RELEASE_SHA (the pinned source; empty for a release of the dev head), PLATFORM_RED_WAIVER (optional),
#      ACTOR, TRIGGERING_ACTOR, PREPARED_RELEASE_SHA, RUN_URL (read only with a waiver)
set -euo pipefail

open="$(gh issue list --label ci:platform-red --state open --json number --jq '.[].number')"
if [ -z "$open" ]; then
  echo "No open ci:platform-red issue.${PLATFORM_RED_WAIVER:+ platform_red_waiver ${PLATFORM_RED_WAIVER} is unused.}"
  exit 0
fi
refuse() {
  echo "::error::A macOS/Windows job is red on dev ($1); fix it before releasing. Only close-when-green closes the tracker."
  exit 1
}
# stderr: admit_waiver runs in a command substitution whose stdout is the waived issue.
refuse_waiver() {
  echo "::error::platform_red_waiver refused: $1" >&2
  exit 1
}
not_pre_release_red() {
  echo "platform_red_waiver: $1" >&2
  echo "::error::waiver base_run not a pre-release red" >&2
  exit 1
}
# $1 must hold admin or maintain; $2 says what the role is needed for.
require_maintainer() {
  local role
  role="$(gh api "repos/${GH_REPO}/collaborators/$1/permission" --jq '.role_name')" ||
    refuse_waiver "could not read the repository permission of $1"
  [ "$role" = admin ] || [ "$role" = maintain ] || refuse_waiver "$1 has repository role '${role}'; only admin or maintain may $2"
}
# Prints the tracker the waiver covers, after every check passed, and hands the waiver's use record to the parent-only
# record-platform-red-waiver job through GITHUB_OUTPUT (waiver_issue, waiver_record).
admit_waiver() {
  local login issue comment meta author created updated comment_issue age body block bad sha base_run tests
  local run_id run run_head run_conclusion delim pairs pair_count
  for login in "${ACTOR:-}" "${TRIGGERING_ACTOR:-}"; do
    [ "$login" = "github-actions[bot]" ] && [ -n "${PREPARED_RELEASE_SHA:-}" ] && continue
    [[ "$login" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ ]] ||
      refuse_waiver "actor '${login}' is not a GitHub user login and cannot be a maintainer"
    require_maintainer "$login" "dispatch a release with a waiver"
  done
  [[ "$PLATFORM_RED_WAIVER" =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([0-9]+)#issuecomment-([0-9]+)$ ]] ||
    refuse_waiver "it must be a comment URL like https://github.com/${GH_REPO}/issues/<n>#issuecomment-<id>"
  [ "${BASH_REMATCH[1]}" = "$GH_REPO" ] || refuse_waiver "it points at ${BASH_REMATCH[1]}, not ${GH_REPO}"
  issue="${BASH_REMATCH[2]}" comment="${BASH_REMATCH[3]}"
  grep -qx "$issue" <<< "$open" || refuse_waiver "#${issue} is not an open ci:platform-red issue"
  meta="$(gh api "repos/${GH_REPO}/issues/comments/${comment}" --jq '[.user.login, .created_at, .updated_at,
    (.issue_url | split("/") | last), ((now - (.created_at | fromdateiso8601)) / 86400 | floor)] | @tsv')" ||
    refuse_waiver "could not read comment ${comment}"
  IFS=$'\t' read -r author created updated comment_issue age <<< "$meta"
  [ "$comment_issue" = "$issue" ] || refuse_waiver "comment ${comment} is on #${comment_issue}, not #${issue}"
  [ "$updated" = "$created" ] ||
    refuse_waiver "comment ${comment} was edited at ${updated} after it was posted at ${created}; post a new waiver comment"
  [ "$age" -le 7 ] || refuse_waiver "comment ${comment} is ${age} days old; a waiver is valid for 7 days"
  require_maintainer "$author" "write a waiver (comment ${comment} is by ${author})"
  body="$(gh api "repos/${GH_REPO}/issues/comments/${comment}" --jq '.body')" || refuse_waiver "could not read comment ${comment}"
  block="$(tr -d '\r' <<< "$body" | awk '/^```platform-red-waiver[[:space:]]*$/ { n++; on = 1; next }
    on && /^```/ { on = 0; next } on { print } END { if (n != 1 || on) exit 1 }')" ||
    refuse_waiver "comment ${comment} must hold exactly one closed \`\`\`platform-red-waiver block"
  bad="$(grep -Ev '^(release_sha|base_run|test): [^ ]|^job_test: [^ ].* :: [^ ]|^[[:space:]]*$' <<< "$block" || true)"
  [ -z "$bad" ] ||
    refuse_waiver "the waiver block has a line that is not release_sha, base_run, test or job_test (<job> :: <test>): ${bad%%$'\n'*}"
  sha="$(sed -n 's/^release_sha: //p' <<< "$block")"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || refuse_waiver "the waiver block needs exactly one release_sha: <40 lowercase hex>"
  [ "$sha" = "$(git rev-parse --verify -q "${RELEASE_SHA}^{commit}")" ] ||
    refuse_waiver "the waiver names release source ${sha}, not this release's ${RELEASE_SHA}"
  base_run="$(sed -n 's/^base_run: //p' <<< "$block")"
  [[ "$base_run" =~ ^https://github\.com/"$GH_REPO"/actions/runs/[0-9]+(/job/[0-9]+)?$ ]] ||
    refuse_waiver "the waiver block needs exactly one base_run: https://github.com/${GH_REPO}/actions/runs/<id>"
  tests="$(grep -c '^test: ' <<< "$block" || true)"
  pair_count="$(grep -c '^job_test: ' <<< "$block" || true)"
  [ $((tests + pair_count)) -ge 1 ] || refuse_waiver "the waiver block names no test: or job_test: line"
  [ "$pair_count" -le 30 ] ||
    refuse_waiver "the waiver block names ${pair_count} job_test pairs; a release with more than 30 platform reds is stopped, not waived"
  # The base run is the evidence: a failed run on a strict ancestor of the release source, so the reds predate it.
  run_id="${base_run#*/actions/runs/}" run_id="${run_id%%/*}"
  run="$(gh api "repos/${GH_REPO}/actions/runs/${run_id}" --jq '[.head_sha, (.conclusion // ""), .event, (.head_branch // ""),
    (.triggering_actor.login // ""), (.head_repository.full_name // ""), .path] | @tsv')" ||
    not_pre_release_red "could not read run ${run_id}"
  IFS=$'\t' read -r run_head run_conclusion run_event run_branch run_trigger run_repo run_path <<< "$run"
  [ "$run_conclusion" = failure ] || not_pre_release_red "run ${run_id} concluded '${run_conclusion}', not failure"
  # Dev's own ci.yml evidence only: a push or scheduled run on dev, or the pinned dev run dev-pinned-platforms.yml
  # dispatches on dev-platforms/<its head> (#15542); never a pull request or another branch. The pinned run's head is
  # then a dev commit by the strict-ancestor check below, since the release source is.
  [ "$run_repo" = "$GH_REPO" ] || not_pre_release_red "run ${run_id} ran in ${run_repo:-another repository}"
  [ "$run_path" = .github/workflows/ci.yml ] || not_pre_release_red "run ${run_id} is ${run_path:-?}, not ci.yml"
  case "$run_event" in
    push | schedule) [ "$run_branch" = dev ] ||
      not_pre_release_red "run ${run_id} is a ${run_event} run on '${run_branch}', not on dev" ;;
    workflow_dispatch) [ "$run_branch" = "dev-platforms/${run_head}" ] ||
      not_pre_release_red "run ${run_id} is a dispatch on '${run_branch}' by ${run_trigger}, not a pinned dev run" ;;
    *) not_pre_release_red "run ${run_id} is a ${run_event} run, not a dev push, schedule or pinned dev run" ;;
  esac
  [[ "$run_head" =~ ^[0-9a-f]{40}$ ]] || not_pre_release_red "run ${run_id} reports no head sha"
  git cat-file -e "${run_head}^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$run_head" ||
    not_pre_release_red "run ${run_id}'s head ${run_head} cannot be fetched"
  if [ "$run_head" = "$sha" ] || ! git merge-base --is-ancestor "$run_head" "$sha"; then
    not_pre_release_red "run ${run_id} ran on ${run_head:0:10}, which is not a strict ancestor of the release source ${sha:0:10}"
  fi
  echo "#${issue}: waived for ${RELEASE_SHA:0:10} by ${author} (${PLATFORM_RED_WAIVER}); ${tests} test(s) already red on ${base_run}." >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### ci:platform-red: WAIVED"
      echo "- Tracker: #${issue}; waiver: ${PLATFORM_RED_WAIVER} by \`${author}\` (posted ${created})"
      echo "- Release source: \`${sha}\`; base run: ${base_run}; ${tests} test name(s) covered"
      echo "- Dispatched by \`${ACTOR:-}\` (triggered by \`${TRIGGERING_ACTOR:-}\`); every other open tracker is still checked."
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    delim="WAIVER_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
    {
      echo "waiver_issue=${issue}"
      echo "waiver_record<<${delim}"
      echo "### ci:platform-red waiver used"
      echo "- Release source: \`${sha}\`"
      echo "- Publish run: ${RUN_URL:-}"
      echo "- Base run: ${base_run} (\`${run_conclusion}\` at \`${run_head}\`)"
      echo "- Waiver: ${PLATFORM_RED_WAIVER} by \`${author}\`"
      echo "- Waived tests (${tests}):"
      # shellcheck disable=SC2016 # the backticks are literal Markdown code spans, not command substitution
      sed -n 's/^test: \(.*\)$/  - `\1`/p' <<< "$block"
      if [ "$pair_count" -gt 0 ]; then
        echo "- Waived macOS/Windows release CI failures (${pair_count}), accepted only if the release push proof finds each one:"
        # shellcheck disable=SC2016 # literal Markdown code spans
        sed -n 's/^job_test: \(.*\) :: \(.*\)$/  - `\1`: `\2`/p' <<< "$block"
      fi
      echo "$delim"
      if [ "$pair_count" -gt 0 ]; then
        pairs="$(sed -n 's/^job_test: //p' <<< "$block" | jq -Rn '[inputs | capture("^(?<job>.+?) :: (?<test>.+)$")]')"
        jq -cn --arg releaseSha "$sha" --arg baseSha "$run_head" --arg baseRun "$run_id" --argjson pairs "$pairs" \
          '{releaseSha: $releaseSha, baseSha: $baseSha, baseRun: $baseRun, pairs: $pairs}' | sed 's/^/waiver_platform=/'
      fi
    } >> "$GITHUB_OUTPUT"
  fi
  echo "$issue"
}
[ -n "${RELEASE_SHA:-}" ] || refuse "open: $(tr '\n' ' ' <<< "$open")and this release has no pinned source sha"
git cat-file -e "${RELEASE_SHA}^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$RELEASE_SHA"
waived=""
[ -z "${PLATFORM_RED_WAIVER:-}" ] || waived="$(admit_waiver)"
resolve() { git rev-parse --verify -q "${1}^{commit}" || refuse "#$issue names $1, which git cannot resolve here"; }
for issue in $open; do
  [ "$issue" != "$waived" ] || continue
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
echo "Every open ci:platform-red red${waived:+ outside the waived #${waived}} starts after the release source ${RELEASE_SHA:0:10}."
