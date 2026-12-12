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

# Names what the gate was still waiting for at <sha>: every unfinished ci.yml run there and each of its unfinished jobs.
release_ci_pending_report() {
  local repo="$1" sha="$2" runs run_id run_status jobs
  runs="$(retry_gh "Read CI runs still running" gh api --method GET "repos/${repo}/actions/workflows/ci.yml/runs" \
    -f head_sha="$sha" -f per_page=100 \
    --jq '.workflow_runs[] | select(.status != "completed") | [.id, .status] | @tsv')" || {
    echo "Could not list the CI runs still running at ${sha}."
    return 0
  }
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
