#!/usr/bin/env bash
set -euo pipefail
# The omo-senpi package tests as Bun's two shards running at once in one job (#15460): the macOS Senpi step, whose
# serial run left no headroom under its 20-minute limit. Each shard writes its own log and, with CI_JUNIT_DIR set, its
# own JUnit report (per-file times are its testsuite entries). Both are waited for; the step fails if either shard does.
# The logs are printed by node, not cat: an earlier bun step can leave this step's stdout non-blocking, and cat then
# dies on EAGAIN partway through a large log.
logs="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/senpi-shards"
mkdir -p "$logs"
junit() { if [ -n "${CI_JUNIT_DIR:-}" ]; then mkdir -p "$CI_JUNIT_DIR"; printf '%s\n' --reporter=junit "--reporter-outfile=$CI_JUNIT_DIR/$1.xml"; fi; }
pids=()
for part in 1 2; do
  bun test --timeout 20000 packages/omo-senpi "--shard=${part}/2" $(junit "senpi-${part}") > "$logs/shard-${part}.log" 2>&1 &
  pids+=("$!")
done
codes=()
for index in 0 1; do
  code=0
  wait "${pids[$index]}" || code=$?
  codes+=("$code")
done
for part in 1 2; do
  printf '::group::Senpi shard %s/2 (exit %s)\n' "$part" "${codes[$((part - 1))]}"
  node -e 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))' "$logs/shard-${part}.log"
  printf '::endgroup::\n'
done
printf 'Senpi shards: 1/2 exit %s, 2/2 exit %s\n' "${codes[0]}" "${codes[1]}"
[ "${codes[0]}" -eq 0 ] && [ "${codes[1]}" -eq 0 ]
