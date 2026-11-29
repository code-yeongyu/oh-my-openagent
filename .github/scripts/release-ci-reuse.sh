# Sourced by publish.yml. A release-ci run is the ci.yml run a publish.yml attempt dispatched on its own
# release-ci/<sha>-<run id>-<attempt> ref (#15094). Once one finished green, any later attempt for the same source SHA
# (a re-dispatch, a rerun, a maintainer's dispatch of the tagged child) may stand on it instead of running the whole
# matrix again (#15454). The green bar is unchanged: the caller still applies require_push_validation to the run.

# Whether <branch> names a publish.yml attempt of <repo> that could have dispatched a run created at <created>: a
# workflow_dispatch run of workflow <publish workflow id> whose attempt number reaches the ref's and which started first.
release_ci_parent_ok() {
  local repo="$1" branch="$2" created="$3" publish_workflow="$4" parent parent_workflow parent_event parent_attempt parent_created
  [[ "$branch" =~ ^release-ci/[0-9a-f]{40}-([0-9]+)-([0-9]+)$ ]] || return 1
  local parent_id="${BASH_REMATCH[1]}" attempt="${BASH_REMATCH[2]}"
  parent="$(gh api "repos/${repo}/actions/runs/${parent_id}" --jq '[.workflow_id, .event, .run_attempt, .created_at] | @tsv')" || return 1
  parent="${parent//$'\r'/}"
  IFS=$'\t' read -r parent_workflow parent_event parent_attempt parent_created <<< "$parent"
  [[ "$publish_workflow" =~ ^[0-9]+$ ]] && [ "$parent_workflow" = "$publish_workflow" ] && [ "$parent_event" = workflow_dispatch ] &&
    [[ "$parent_attempt" =~ ^[0-9]+$ ]] && [ "$parent_attempt" -ge "$attempt" ] && ! [[ "$parent_created" > "$created" ]]
}

# Prints "<run id><TAB><branch>" for the newest ci.yml run of <repo> at exactly <sha> that its workflow token dispatched
# on a release-ci ref for <sha> naming a real publish.yml attempt and that reached a verdict, when that verdict is
# success; prints nothing otherwise, so a green run superseded by a later red one at the same SHA is never reused. A
# cancelled or skipped run is no verdict. Fails only when GitHub cannot be read.
reusable_release_ci() {
  local repo="$1" sha="$2" ci_workflow publish_workflow runs id branch created conclusion
  ci_workflow="$(gh api "repos/${repo}/actions/workflows/ci.yml" --jq .id)" || return 1
  publish_workflow="$(gh api "repos/${repo}/actions/workflows/publish.yml" --jq .id)" || return 1
  [[ "$ci_workflow" =~ ^[0-9]+$ ]] || return 1
  runs="$(gh api --method GET "repos/${repo}/actions/workflows/ci.yml/runs" -f head_sha="$sha" -f event=workflow_dispatch \
    -f status=completed -f per_page=100 --jq "
      [.workflow_runs[]
        | select(.head_sha == \"${sha}\" and .event == \"workflow_dispatch\" and .status == \"completed\"
            and .conclusion != \"cancelled\" and .conclusion != \"skipped\" and .workflow_id == ${ci_workflow}
            and .head_repository.full_name == \"${repo}\"
            and .triggering_actor.login == \"github-actions[bot]\"
            and ((.head_branch // \"\") | test(\"^release-ci/${sha}-[0-9]+-[0-9]+$\")))]
      | sort_by(.created_at) | reverse | .[] | [.id, .head_branch, .created_at, (.conclusion // \"none\")] | @tsv")" || return 1
  # jq on a Windows runner ends every line with CRLF; a kept CR would make the newest verdict read "success<CR>".
  runs="${runs//$'\r'/}"
  while IFS=$'\t' read -r id branch created conclusion; do
    [ -n "$id" ] || continue
    if release_ci_parent_ok "$repo" "$branch" "$created" "$publish_workflow"; then
      [ "$conclusion" = success ] && printf '%s\t%s\n' "$id" "$branch"
      return 0
    fi
  done <<< "$runs"
  return 0
}
