#!/usr/bin/env bash
set -euo pipefail
# The omo-senpi package tests as Bun's two shards running at once in one job (#15460): the macOS Senpi step, whose
# serial run left no headroom under its 20-minute limit. Each shard writes its own log and, with CI_JUNIT_DIR set, its
# own JUnit report (per-file times are its testsuite entries). Both are waited for; the step fails if either shard does.
# The logs are printed by node, not cat: an earlier bun step can leave this step's stdout non-blocking, and cat then
# dies on EAGAIN partway through a large log.
# On SIGTERM/SIGINT (such as GitHub Actions step timeout), forward TERM to any running shard children, wait briefly
# for them to flush, and dump both shard logs plus active-test tail markers so timeouts never run blind (#16367).
logs="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/senpi-shards"
mkdir -p "$logs"
junit() { if [ -n "${CI_JUNIT_DIR:-}" ]; then mkdir -p "$CI_JUNIT_DIR"; printf '%s\n' --reporter=junit "--reporter-outfile=$CI_JUNIT_DIR/$1.xml"; fi; }

pids=()
codes=("running" "running")
interrupted=""
flushed=0

write_log_file() {
  local file="$1"
  if [ ! -f "$file" ]; then
    printf '(no log file written: %s)\n' "$file"
    return
  fi
  node -e '
    const fs = require("node:fs");
    const data = fs.readFileSync(process.argv[1]);
    if (data.length === 0) {
      process.stdout.write("(empty log)\n", () => process.exit(0));
    } else {
      process.stdout.write(data, () => process.exit(0));
    }
  ' "$file"
}

write_tail_marker() {
  local part="$1"
  local status="$2"
  local file="$3"
  node -e '
    const fs = require("node:fs");
    const [part, status, file] = process.argv.slice(1);
    if (!fs.existsSync(file)) {
      process.stdout.write(`--- Shard ${part}/2 (${status}): no log file ---\n`, () => process.exit(0));
    } else {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
      const activeFile = [...lines].reverse().find((line) => /\.test\.[cm]?[jt]sx?:?$/.test(line.trim()) || line.includes("##[group]"));
      const tail = lines.slice(-15);
      const out = [
        `--- Shard ${part}/2 (${status}, ${text.length} bytes, ${lines.length} non-empty lines) ---`,
        activeFile ? `Last file/group marker: ${activeFile}` : "Last file/group marker: (none)",
        ...(tail.length > 0 ? ["Tail:", ...tail] : ["Tail: (empty)"]),
        "",
      ].join("\n");
      process.stdout.write(out, () => process.exit(0));
    }
  ' -- "$part" "$status" "$file"
}

flush_logs() {
  if [ "$flushed" -eq 1 ]; then
    return
  fi
  flushed=1
  if [ -n "$interrupted" ]; then
    printf 'Senpi shards interrupted by SIG%s — flushing partial shard logs (1/2: %s, 2/2: %s)\n' \
      "$interrupted" "${codes[0]}" "${codes[1]}"
    for part in 1 2; do
      write_tail_marker "$part" "${codes[$((part - 1))]}" "$logs/shard-${part}.log" || true
    done
  fi
  for part in 1 2; do
    printf '::group::Senpi shard %s/2 (%s)\n' "$part" "${codes[$((part - 1))]}"
    write_log_file "$logs/shard-${part}.log" || true
    printf '::endgroup::\n'
  done
  printf 'Senpi shards: 1/2 %s, 2/2 %s\n' "${codes[0]}" "${codes[1]}"
}

is_live_pid() {
  local pid="$1"
  if ! kill -0 "$pid" 2>/dev/null; then
    return 1
  fi
  local state
  state="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d '[:space:]')" || true
  [ -n "$state" ] && [ "${state#Z}" = "$state" ]
}

on_signal() {
  local sig="$1"
  interrupted="$sig"
  local idx
  for idx in "${!pids[@]}"; do
    local pid="${pids[$idx]}"
    if [ "${codes[$idx]}" = "running" ]; then
      if is_live_pid "$pid"; then
        codes[$idx]="running (interrupted by SIG${sig})"
        kill -TERM "$pid" 2>/dev/null || true
      else
        local rc=0
        wait "$pid" 2>/dev/null || rc=$?
        codes[$idx]="exit ${rc}"
      fi
    fi
  done
  # Give signalled shard processes a brief window to flush output and exit cleanly, then force-kill stragglers.
  local attempt=0
  while [ "$attempt" -lt 20 ]; do
    local alive=0
    for pid in "${pids[@]}"; do
      if is_live_pid "$pid"; then
        alive=1
        break
      fi
    done
    if [ "$alive" -eq 0 ]; then
      break
    fi
    sleep 0.05
    attempt=$((attempt + 1))
  done
  for pid in "${pids[@]}"; do
    if is_live_pid "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
  done
  flush_logs
  if [ "$sig" = "INT" ]; then
    exit 130
  fi
  exit 143
}

trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap 'flush_logs' EXIT

for part in 1 2; do
  rm -f "$logs/shard-${part}.log"
  bun test --timeout 20000 packages/omo-senpi "--shard=${part}/2" $(junit "senpi-${part}") > "$logs/shard-${part}.log" 2>&1 &
  pids+=("$!")
done

raw_codes=(0 0)
for index in 0 1; do
  code=0
  wait "${pids[$index]}" || code=$?
  raw_codes[$index]="$code"
  codes[$index]="exit ${code}"
done

flush_logs
[ "${raw_codes[0]}" -eq 0 ] && [ "${raw_codes[1]}" -eq 0 ]
