#!/usr/bin/env bash
# Prints "true" when a completed ci.yml run at BASE_SHA succeeded and ran its macOS/Windows legs and every one of them
# succeeded, else "false"; one stderr line names the run it relied on. A leg that passed without running its tests
# (platform-jobs.jq "no-tests") is not proof. ci-fast-path.mjs reads it as --base-platform-green for a release-state
# pull request.
#
# The proof run is the latest dev push run at BASE_SHA. When that run did not succeed (a dev push runs no macOS/Windows
# legs since #15542, so it has none to prove), a bot-dispatched ci.yml run at BASE_SHA counts instead: the release's own
# run that publish.yml's pin-ci started on release-ci/<BASE_SHA>-<run>-<attempt>, the same run gate-reuse admits as
# proof of a pinned source (#15094), or the scheduled pinned dev run on dev-platforms/<BASE_SHA>. Without it a stamp PR
# re-ran the full 3-OS matrix (~50 min) for a sha already proven (#15400).
#
# env: GH_REPO, BASE_SHA
set -euo pipefail

filter="$(cat "$(dirname "$0")/platform-jobs.jq")"
read -r run_id conclusion <<< "$(gh api "repos/$GH_REPO/actions/workflows/ci.yml/runs?branch=dev&event=push&status=completed&head_sha=$BASE_SHA&per_page=20" \
  --jq '[.workflow_runs[] | select(.head_sha == env.BASE_SHA and .head_branch == "dev" and .event == "push" and .status == "completed")]
    | sort_by(.created_at) | last | "\(.id // "") \(.conclusion // "")"')"
proof="dev push run"
if [ -z "$run_id" ] || [ "$conclusion" != success ]; then
  dev_run="run ${run_id:-none}, ${conclusion:-none}"
  read -r run_id conclusion branch <<< "$(gh api "repos/$GH_REPO/actions/workflows/ci.yml/runs?event=workflow_dispatch&status=completed&head_sha=$BASE_SHA&per_page=20" \
    --jq '[.workflow_runs[] | select(.head_sha == env.BASE_SHA and .event == "workflow_dispatch" and .status == "completed"
        and (.head_branch | test("^(release-ci/" + env.BASE_SHA + "-[0-9]+-[0-9]+|dev-platforms/" + env.BASE_SHA + ")$"))
        and .triggering_actor.login == "github-actions[bot]")]
      | sort_by(.created_at) | last | "\(.id // "") \(.conclusion // "") \(.head_branch // "")"' || true)"
  if [ -z "$run_id" ] || [ "$conclusion" != success ]; then
    echo "base-platform-green: no successful completed dev push run at $BASE_SHA ($dev_run) and no successful release or pinned CI run (run ${run_id:-none}, ${conclusion:-none})" >&2
    echo false
    exit 0
  fi
  proof="release CI run"
  [[ "$branch" == dev-platforms/* ]] && proof="pinned dev CI run"
fi
results="$(gh api "repos/$GH_REPO/actions/runs/$run_id/jobs?filter=latest&per_page=100" --jq "$filter" | cut -f2)"
if [ -n "$results" ] && ! grep -qvx success <<< "$results"; then
  echo "base-platform-green: proof run $run_id ($proof) at $BASE_SHA ran its macOS/Windows legs green" >&2
  echo true
else
  echo "base-platform-green: run $run_id ($proof) at $BASE_SHA has a macOS/Windows leg that did not run green" >&2
  echo false
fi
