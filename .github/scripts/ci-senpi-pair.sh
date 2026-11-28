#!/usr/bin/env bash
set -euo pipefail
# The omo-senpi package tests as Bun's two shards running at once in one job (#15460): the macOS Senpi step, whose
# serial run left no headroom under its 20-minute limit. Each shard writes its own log and, with CI_JUNIT_DIR set, its
# own JUnit report (per-file times are its testsuite entries). Both are waited for; the step fails if either shard does.
logs="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/senpi-shards"
mkdir -p "$logs"
junit() { if [ -n "${CI_JUNIT_DIR:-}" ]; then mkdir -p "$CI_JUNIT_DIR"; printf '%s\n' --reporter=junit "--reporter-outfile=$CI_JUNIT_DIR/$1.xml"; fi; }
pids=()
for part in 1 2; do
  bun test --timeout 20000 packages/omo-senpi "--shard=${part}/2" $(junit "senpi-${part}") > "$logs/shard-${part}.log" 2>&1 &
  pids+=("$!")
done
status=0
for index in 0 1; do
  code=0
  wait "${pids[$index]}" || code=$?
  printf '::group::Senpi shard %s/2 (exit %s)\n' "$((index + 1))" "$code"
  cat "$logs/shard-$((index + 1)).log"
  printf '::endgroup::\n'
  if [ "$code" -ne 0 ]; then status=1; fi
done
exit "$status"
