#!/usr/bin/env bash
# Runs one leg of the hosted Windows live set and records its transcript, duration and load for
# script/qa/computer/windows.ts. Usage: windows-live-leg.sh <leg> <test name, or - for a probe> <command...>
set -uo pipefail

leg=${1:?leg}
test_name=${2:?test name or -}
shift 2
here=$(dirname "${BASH_SOURCE[0]}")
out="${RUNNER_TEMP:?}/windows-live"
mkdir -p "$out"
stop="$out/$leg.stop"

exec 3< <(powershell -NoProfile -ExecutionPolicy Bypass -File "$here/windows-load.ps1" "$stop" </dev/null)
# The leg starts once the sampler answers, so a short leg has a sample too.
first=''
IFS= read -r -t 60 first <&3 || echo "no load sample: $leg will count as degraded" >&2

started=$(date +%s%3N)
"$@" 2>&1 | tee "$out/$leg.log"
status=${PIPESTATUS[0]}
ended=$(date +%s%3N)

touch "$stop"
rest=$(timeout 60 cat <&3)
rm -f "$stop"
load=$(printf '%s\n%s\n' "$first" "$rest" | tr -d '\r' | sed '/^$/d' | paste -sd, -)
printf '{"leg":"%s","test":"%s","runner":"%s","image":"%s-%s","processor":"%s","sha":"%s","exit":%d,"durationMs":%d,"load":[%s]}\n' \
  "$leg" "$test_name" "${LIVE_RUNNER:?}" "${ImageOS:?}" "${ImageVersion:?}" "${RUNNER_ARCH:?}" "${GITHUB_SHA:?}" \
  "$status" "$((ended - started))" "$load" >"$out/$leg.record.json"

if [[ $status -ne 0 ]]; then exit "$status"; fi
if [[ $test_name != - ]]; then "$here/windows-placement-reader-guard.sh" "$out/$leg.log" "$test_name"; fi
