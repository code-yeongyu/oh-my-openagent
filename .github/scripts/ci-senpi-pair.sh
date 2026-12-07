#!/usr/bin/env bash
set -euo pipefail
# The omo-senpi package tests as Bun's two shards running at once in one job (#15460): the macOS Senpi step, whose
# serial run left no headroom under its 20-minute limit. Each shard writes its own log and, with CI_JUNIT_DIR set, its
# own JUnit report (per-file times are its testsuite entries). Both are waited for; the step fails if either shard does.
# The logs are printed by node, not cat: an earlier bun step can leave this step's stdout non-blocking, and cat then
# dies on EAGAIN partway through a large log.
# On SIGTERM/SIGINT (such as GitHub Actions step timeout), forward TERM to the full shard process trees (including
# detached build groups spawned by tests), wait briefly for them to flush and stop, force-kill any stragglers, and dump
# both shard logs plus active-test tail markers so timeouts never run blind (#16367).
logs="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/senpi-shards"
mkdir -p "$logs"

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

terminate_shard_trees() {
  local bash_pid="$1"
  local self_pgid="$2"
  shift 2
  node -e '
    const { execFileSync } = require("node:child_process");
    const [bashPidArg, selfPgidArg, ...items] = process.argv.slice(1);
    const bashPid = Number(bashPidArg);
    const selfPgid = Number(selfPgidArg);
    const protectedPids = new Set([process.pid, bashPid, 0, 1]);
    const protectedPgids = new Set([selfPgid, 0, 1]);
    const trackedPids = new Set();
    const trackedPgids = new Set();
    for (const item of items) {
      if (item.startsWith("pid:")) {
        const pid = Number(item.slice(4));
        if (Number.isInteger(pid) && pid > 1 && !protectedPids.has(pid)) trackedPids.add(pid);
      } else if (item.startsWith("pgid:")) {
        const pgid = Number(item.slice(5));
        if (Number.isInteger(pgid) && pgid > 1 && !protectedPgids.has(pgid)) trackedPgids.add(pgid);
      }
    }
    if (trackedPids.size === 0 && trackedPgids.size === 0) process.exit(0);

    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const sleepMs = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

    function readTable() {
      let raw = "";
      try {
        raw = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat="], { encoding: "utf8" });
      } catch {
        return [];
      }
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const pgid = Number(parts[2]);
        const stat = parts[3];
        if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
        rows.push({ pid, ppid, pgid, zombie: stat.startsWith("Z") });
      }
      return rows;
    }

    function expand(rows) {
      const byPid = new Map();
      const childrenByPpid = new Map();
      const membersByPgid = new Map();
      for (const row of rows) {
        byPid.set(row.pid, row);
        let children = childrenByPpid.get(row.ppid);
        if (!children) {
          children = [];
          childrenByPpid.set(row.ppid, children);
        }
        children.push(row.pid);
        let members = membersByPgid.get(row.pgid);
        if (!members) {
          members = [];
          membersByPgid.set(row.pgid, members);
        }
        members.push(row.pid);
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const pid of [...trackedPids]) {
          const row = byPid.get(pid);
          if (row && row.pgid > 1 && !protectedPgids.has(row.pgid) && !trackedPgids.has(row.pgid)) {
            trackedPgids.add(row.pgid);
            grew = true;
          }
          for (const child of childrenByPpid.get(pid) || []) {
            if (!protectedPids.has(child) && !trackedPids.has(child)) {
              trackedPids.add(child);
              grew = true;
            }
          }
        }
        for (const pgid of [...trackedPgids]) {
          for (const member of membersByPgid.get(pgid) || []) {
            if (!protectedPids.has(member) && !trackedPids.has(member)) {
              trackedPids.add(member);
              grew = true;
            }
          }
        }
      }
      return rows.filter((row) => !row.zombie && (trackedPids.has(row.pid) || trackedPgids.has(row.pgid)));
    }

    function sendSignal(sig, onlyUnsignalled, sentPids, sentPgids) {
      for (const pgid of trackedPgids) {
        if (onlyUnsignalled && sentPgids.has(pgid)) continue;
        sentPgids.add(pgid);
        try {
          process.kill(-pgid, sig);
        } catch {}
      }
      for (const pid of trackedPids) {
        if (onlyUnsignalled && sentPids.has(pid)) continue;
        sentPids.add(pid);
        try {
          process.kill(pid, sig);
        } catch {}
      }
    }

    const sentTermPids = new Set();
    const sentTermPgids = new Set();
    // Snapshot and expand the full shard trees before signalling so detached build groups (setsid) are captured
    // before their Bun parent exits and reparents them to PID 1.
    let live = expand(readTable());
    sendSignal("SIGTERM", false, sentTermPids, sentTermPgids);

    for (let attempt = 0; attempt < 20; attempt++) {
      live = expand(readTable());
      if (live.length === 0) process.exit(0);
      sendSignal("SIGTERM", true, sentTermPids, sentTermPgids);
      sleepMs(50);
    }

    for (let attempt = 0; attempt < 40; attempt++) {
      live = expand(readTable());
      if (live.length === 0) process.exit(0);
      sendSignal("SIGKILL", false, new Set(), new Set());
      sleepMs(25);
    }
  ' -- "$bash_pid" "$self_pgid" "$@"
}

launch_shard() {
  local part="$1"
  shift
  rm -f "$logs/shard-${part}.log" "$logs/shard-${part}.pgid"
  node -e '
    const fs = require("node:fs");
    const os = require("node:os");
    const { spawn } = require("node:child_process");
    const [pgidFile, cmd, ...args] = process.argv.slice(1);
    const child = spawn(cmd, args, { detached: true, stdio: "inherit" });
    if (child.pid !== undefined) {
      try {
        fs.writeFileSync(pgidFile, `${child.pid}\n`);
      } catch {}
    }
    for (const sig of ["SIGTERM", "SIGINT"]) {
      process.on(sig, () => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, sig);
          } catch {}
        }
      });
    }
    child.on("error", (err) => {
      process.stderr.write(`${err.message}\n`);
      process.exit(127);
    });
    child.on("exit", (code, signal) => {
      if (signal) {
        process.exit(128 + (os.constants.signals[signal] || 15));
      }
      process.exit(code ?? 1);
    });
  ' -- "$logs/shard-${part}.pgid" "$@" > "$logs/shard-${part}.log" 2>&1 &
  pids+=("$!")
}

on_signal() {
  local sig="$1"
  if [ -n "$interrupted" ]; then
    return
  fi
  interrupted="$sig"
  trap '' TERM INT
  local targets=()
  local idx
  for idx in "${!pids[@]}"; do
    local pid="${pids[$idx]}"
    if [ "${codes[$idx]}" = "running" ]; then
      if is_live_pid "$pid"; then
        codes[$idx]="running (interrupted by SIG${sig})"
        targets+=("pid:${pid}")
        local pgid_file="$logs/shard-$((idx + 1)).pgid"
        if [ -f "$pgid_file" ]; then
          local shard_pgid
          shard_pgid="$(tr -d '[:space:]' < "$pgid_file" 2>/dev/null || true)"
          if [ -n "$shard_pgid" ]; then
            targets+=("pgid:${shard_pgid}")
          fi
        fi
      else
        local rc=0
        wait "$pid" 2>/dev/null || rc=$?
        codes[$idx]="exit ${rc}"
      fi
    fi
  done
  if [ "${#targets[@]}" -gt 0 ]; then
    local self_pgid
    self_pgid="$(ps -o pgid= -p "$$" 2>/dev/null | tr -d '[:space:]' || true)"
    terminate_shard_trees "$$" "${self_pgid:-0}" "${targets[@]}" || true
  fi
  for pid in "${pids[@]}"; do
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
  shard_cmd=(bun test --timeout 20000 packages/omo-senpi "--shard=${part}/2")
  if [ -n "${CI_JUNIT_DIR:-}" ]; then
    mkdir -p "$CI_JUNIT_DIR"
    shard_cmd+=(--reporter=junit "--reporter-outfile=$CI_JUNIT_DIR/senpi-${part}.xml")
  fi
  launch_shard "$part" "${shard_cmd[@]}"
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
