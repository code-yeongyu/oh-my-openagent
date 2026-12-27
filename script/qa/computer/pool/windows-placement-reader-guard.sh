#!/usr/bin/env bash
set -euo pipefail

log=${1:?cargo transcript path is required}
test_name=${2:?intended test name is required}
normalized=$(mktemp)
trap 'rm -f "$normalized"' EXIT

# GitHub Windows shells may write CRLF; normalize only the transcript used for grading.
sed 's/\r$//' "$log" >"$normalized"

[[ $(grep -Fc 'running 1 test' "$normalized") -eq 1 ]]
[[ $(grep -Ec '^test [^[:space:]].* \.\.\. (ok|FAILED|ignored)$' "$normalized") -eq 1 ]]
grep -Fqx "test ${test_name} ... ok" "$normalized"
[[ $(grep -Fc "test ${test_name} ... ok" "$normalized") -eq 1 ]]
grep -Eq '^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; [0-9]+ filtered out; finished in [0-9]+(\.[0-9]+)?s$' "$normalized"
[[ $(grep -Ec '^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; [0-9]+ filtered out; finished in [0-9]+(\.[0-9]+)?s$' "$normalized") -eq 1 ]]
