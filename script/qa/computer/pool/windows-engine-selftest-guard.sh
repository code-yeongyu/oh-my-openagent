#!/usr/bin/env bash
# Grades the engine's self-check on a Windows runner: at least one crate test passed, every check
# passed, the desktop was really captured, and the engine is the build of the runner's processor.
set -euo pipefail

tests=${1:?cargo transcript path is required}
report=${2:?self-check JSON path is required}
expected=${3:?expected architecture is required}

# GitHub Windows shells may write CRLF.
passed=$(tr -d '\r' <"$tests" | sed -n 's/^test result: ok\. \([0-9][0-9]*\) passed; 0 failed;.*/\1/p' | awk '{ sum += $1 } END { print sum + 0 }')
if [[ "$passed" -lt 1 ]]; then
  echo "no crate test passed" >&2
  exit 1
fi

tr -d '\r' <"$report" | jq -e --arg native "architecture $expected on $expected" '
  def passed($name): any(.checks[]; .check == $name and .ok);
  .ok and all(.checks[]; .ok) and passed($native) and passed("win32 capture")
' >/dev/null || {
  echo "the self-check did not pass as a native $expected build with a desktop" >&2
  exit 1
}
echo "LEG engine-selftest graded architecture=$expected tests=$passed"
