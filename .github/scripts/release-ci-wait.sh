# Sourced by publish.yml's release gate (#16603). How long the gate waits for one CI run, and what it names when it gives
# up. Both call retry_gh, which the sourcing step defines.

# Seconds the gate waits for one ci.yml run: the p90 wall time of the last 20 green ci.yml runs, plus half again, never
# under 90 minutes and never over 240. A fixed attempt count gave up on 5.1.107's stamp CI 21 minutes before it went
# green (#16603). When the history cannot be read the gate waits the ceiling: waiting too long costs minutes, giving up
# too early costs a human re-run.
release_ci_wait_budget() {
  local repo="$1" durations count index p90 budget floor=5400 ceiling=14400
  durations="$(retry_gh "Read recent green CI runs" gh api --method GET "repos/${repo}/actions/workflows/ci.yml/runs" \
    -f status=success -f per_page=20 \
    --jq '[.workflow_runs[] | select(.run_started_at != null and .updated_at != null)
      | ((.updated_at | fromdateiso8601) - (.run_started_at | fromdateiso8601))] | sort | .[]')" || durations=""
  count="$(grep -c '^[0-9][0-9]*$' <<< "$durations" || true)"
  if [ "$count" -eq 0 ]; then
    echo "$ceiling"
    return 0
  fi
  index=$(( (count * 9 + 9) / 10 ))
  p90="$(grep '^[0-9][0-9]*$' <<< "$durations" | sed -n "${index}p")"
  budget=$(( p90 * 3 / 2 ))
  if [ "$budget" -lt "$floor" ]; then budget="$floor"; fi
  if [ "$budget" -gt "$ceiling" ]; then budget="$ceiling"; fi
  echo "$budget"
}

# Names what the gate was still waiting for at <sha>: every unfinished run there and each of its unfinished jobs. On the
# push path (<event> push) that is the push runs of ci.yml and of ci-platform.yml, whose run decides a dev push (#10362),
# plus the release's own workflow_dispatch CI run (<owned> run id, #15094), which no push listing includes.
release_ci_pending_report() {
  local repo="$1" sha="$2" event="${3:-}" owned="${4:-}" workflow listed runs="" run_id run_status jobs
  # filter stays empty off the push path; bash < 4.4 under set -u aborts on a bare "${filter[@]}" of it (#16650).
  local workflows=(ci.yml) filter=()
  if [ "$event" = push ]; then workflows+=(ci-platform.yml); filter=(-f event=push); fi
  for workflow in "${workflows[@]}"; do
    listed="$(retry_gh "Read ${workflow} runs still running" gh api --method GET "repos/${repo}/actions/workflows/${workflow}/runs" \
      -f head_sha="$sha" ${filter[@]+"${filter[@]}"} -f per_page=100 \
      --jq '.workflow_runs[] | select(.status != "completed") | [.id, .status] | @tsv')" || {
      echo "Could not list the ${workflow} runs still running at ${sha}."
      continue
    }
    runs="${runs}${listed:+${listed}"$'\n'"}"
  done
  if [ -n "$owned" ]; then
    if listed="$(retry_gh "Read the release's own CI run" gh api "repos/${repo}/actions/runs/${owned}" \
      --jq 'select(.status != "completed") | [.id, .status] | @tsv')"; then
      runs="${runs}${listed:+${listed}"$'\n'"}"
    else
      echo "Could not read the release's own CI run ${owned}."
    fi
  fi
  if [ -z "$runs" ]; then
    echo "No CI run at ${sha} was still running."
    return 0
  fi
  while IFS=$'\t' read -r run_id run_status; do
    [ -n "$run_id" ] || continue
    jobs="$(retry_gh "Read pending CI jobs" gh api "repos/${repo}/actions/runs/${run_id}/jobs?filter=latest&per_page=100" \
      --jq '[.jobs[] | select(.status != "completed") | .name] | join(", ")')" || jobs="(jobs unreadable)"
    echo "Still pending at ${sha}: CI run ${run_id} (${run_status}): ${jobs:-no job started yet}"
  done <<< "$runs"
}
