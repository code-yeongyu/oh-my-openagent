#!/usr/bin/env bash
# The Linux legs of ci.yml for one landed dev head, run in one checkout on one machine (#15542).
#
# A dev push run of ci.yml skips every job gated on ci-mode's linux_legs / linux_heavy. The post-merge watcher
# (script/postmerge/watcher.ts) runs this script at each landed dev head on an InstaBox box instead and posts the result
# as the dev-postmerge/linux commit status. Run it from the repository root with node 24 and bun first on PATH:
#
#   bash script/postmerge/linux-suite.sh <out-dir> [<part>/<parts>]
#
# The steps fall into three groups of about equal wall time on an 8-vCPU box (about 15 minutes each): 1 static checks,
# build, omo-opencode, memory-core, Codex and the omo-ai payload; 2 the root quarantine and remainder; 3 Senpi
# compatibility and the fused EQ. Part k of n runs every group g with (g - 1) % n == k - 1, plus group 0 (install) in
# every part, so 1/1 runs everything and 1/3, 2/3, 3/3 split one head across three boxes.
#
# Each block below names the ci.yml steps it runs on a `# mirrors: <job> / <step>` line; linux-suite.test.ts fails when
# a gated ci.yml step has no mirror. Cheap checks run first. A failing step does not stop the later ones (each leg is
# its own job in ci.yml), except a failed install, after which nothing can run. Every step appends one line
# "<label> rc=<n> secs=<n>" to <out-dir>/steps and writes its output to <out-dir>/logs/; the last line is
# "DONE head=<sha> failed=<n>". Steps marked soft mirror continue-on-error jobs: they report, never fail the head.
set -uo pipefail

out="$(mkdir -p "$1" && cd "$1" && pwd -P)"
share="${2:-1/1}"
part="${share%/*}"
parts="${share#*/}"
case "$part/$parts" in
  [1-9]/[1-9]) [ "$part" -le "$parts" ] || { echo "part $share is out of range" >&2; exit 2; } ;;
  *) echo "expected <part>/<parts>, received $share" >&2; exit 2 ;;
esac
umask 022
# HOME, TMPDIR and RUNNER_TEMP sit in a short fresh directory: tests bind Unix sockets under them, and a socket path
# longer than 108 bytes cannot be bound. POSTMERGE_SCRATCH_ROOT moves it off a small RAM /tmp.
scratch="$(mktemp -d "${POSTMERGE_SCRATCH_ROOT:-/tmp}/pm.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export CI=1 RUNNER_TEMP="$scratch/r" HOME="$scratch/h" TMPDIR="$scratch/t"
# A whole run must not inherit an agent's environment: with OSC7577_TOKEN set (agent-launched shells export it), the
# first test that imports the compiled entry re-execs the image in the same pid and replaces the test runner, so every
# later file fails to load (#15884, fixed at the source by #15910). The OMO_*/SENPI_*/PI_* variables are cleared too, so
# no agent setting reaches the suite; a box has none of them, and a host run should still use `env -i` + a scratch HOME.
unset OSC7577_TOKEN
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(OMO|SENPI|PI)_')
rm -rf "$out/logs"
mkdir -p "$RUNNER_TEMP" "$HOME" "$TMPDIR" "$out/logs"
: > "$out/steps"
: > "$out/counts"
failed=0
repo="$(pwd -P)"
group=0

group() { group="$1"; }
mine() { [ "$group" -eq 0 ] || [ $(((group - 1) % parts)) -eq $((part - 1)) ]; }

run_step() {
  local soft="$1" label="$2"
  shift 2
  mine || return 0
  local log start rc
  log="$out/logs/$(printf '%s' "$label" | tr -c 'A-Za-z0-9._-' '_').log"
  start=$SECONDS
  ("$@") > "$log" 2>&1
  rc=$?
  if ! truncated "$label" "$log" && [ "$rc" -eq 0 ]; then rc=97; fi
  printf '%s rc=%d secs=%d%s\n' "$label" "$rc" "$((SECONDS - start))" "${soft:+ soft}" >> "$out/steps"
  if [ "$rc" -ne 0 ] && [ -z "$soft" ]; then failed=$((failed + 1)); fi
  return "$rc"
}
# A bun test run that stops loading files part-way can still exit 0 (an omo whole run stopped at ~4,800 of ~50,800
# tests after a test file failed to load). A test step therefore fails when its log shows a file that failed to load,
# or when the tests it ran, summed over its bun test runs, fall below the floor named for its label. Each floor is about
# 90% of the count a full run of that step reached on an InstaBox box at 09252700b3 (10,447 / 22,749 / 4,311 / 14,033);
# <out-dir>/counts records every step's count, so a floor can follow the suite as it grows.
# A function, not an associative array: the runner also runs under macOS's bash 3.2 in its own test.
test_floor() {
  case "$1" in
    "omo-opencode tests") echo 9400 ;;
    "root quarantine + remainder") echo 20400 ;;
    "memory-core tests") echo 3800 ;;
    "senpi compatibility tests") echo 12600 ;;
    *) echo 0 ;;
  esac
}
truncated() {
  local label="$1" log="$2" ran
  ran="$(grep -aoE '^Ran [0-9]+ tests? across' "$log" | awk '{ n += $2 } END { print n + 0 }')"
  printf '%s tests=%d\n' "$label" "$ran" >> "$out/counts"
  if grep -aqE 'Cannot use [A-Za-z.]+ outside of the test runner' "$log"; then
    echo "a test file failed to load, so the run stopped early" >> "$log"
    return 1
  fi
  local floor
  floor="$(test_floor "$label")"
  if [ "$ran" -lt "$floor" ]; then
    echo "ran $ran tests, below the floor of $floor for this step: the run was cut short" >> "$log"
    return 1
  fi
}
step() { run_step "" "$@"; }
soft_step() { run_step soft "$@"; }

finish() {
  printf 'DONE head=%s part=%s failed=%d\n' "$(git -C "$repo" rev-parse HEAD)" "$share" "$failed" >> "$out/steps"
  exit 0
}

# The InstaBox box recipe for a CI-equivalent run. Some boxes bind-mount over /proc/sys/kernel/random/boot_id, which
# keeps an unprivileged user+PID namespace from mounting a fresh /proc; unmount it so memory-core runs in the same
# namespace ci.yml uses. Record whether that namespace works and which node runs (ci.yml's is 24), so every part's
# summary shows the box it ran on.
box_environment() {
  if grep -q ' /proc/sys/kernel/random/boot_id ' /proc/self/mountinfo; then sudo -n umount /proc/sys/kernel/random/boot_id; fi
  if unshare -Upf --mount-proc --map-current-user true; then echo USERNS_OK; else echo USERNS_REFUSED; fi
  echo "node $(node --version)"
  echo "origin/dev $(git rev-parse --short=10 origin/dev 2>/dev/null || echo none) merge-base $(git merge-base HEAD origin/dev 2>/dev/null | cut -c1-10)"
  case "$(node --version)" in v24.*) ;; *) echo "ci.yml runs node 24" >&2; return 1 ;; esac
}
step "box environment" box_environment || finish

# mirrors: test-linux / Install dependencies
# mirrors: test-linux / Install memory-core test dependencies
# mirrors: typecheck / Install dependencies
# mirrors: codex-compatibility / Install dependencies
# mirrors: senpi-bundle-check / Install dependencies
# mirrors: senpi-eq / Install dependencies
# mirrors: senpi-tests-linux / Install dependencies
# mirrors: build / Install dependencies
# mirrors: omo-ai-payload-check / Install dependencies
step "install" bun install --frozen-lockfile || finish
step "build lsp-daemon" bun run build:lsp-daemon || finish

# mirrors: test-linux / Remove stale self-package test copies
# mirrors: senpi-tests-linux / Remove stale self-package test copies
step "remove stale self-package tests" bun run script/remove-stale-self-package-tests.ts

group 1
# lint-ratchet stays on every dev push (a required check that must always run); the box runs it too.
step "lint-ratchet" bun run lint:ratchet

types_node_resolves() {
  node -e '
    const { createRequire } = require("node:module");
    const path = require("node:path");
    const pkg = path.resolve("packages/omo-senpi/package.json");
    const declared = require(pkg).devDependencies["@types/node"];
    const found = createRequire(pkg)("@types/node/package.json").version;
    console.log(`@types/node declared ${declared}, resolved ${found}`);
    if (found !== declared) process.exit(1);
  '
}
# mirrors: typecheck / Verify @types/node resolves from omo-senpi
step "typecheck: @types/node" types_node_resolves
# mirrors: typecheck / Type check
step "typecheck" bun run typecheck
# mirrors: typecheck / Lint
step "lint" bun run lint
# mirrors: typecheck / Dead-code check (knip)
step "knip" bun run knip:check

senpi_bundle_current() {
  set -e
  node packages/omo-senpi/plugin/scripts/build-extension.mjs --check
  node packages/omo-senpi/plugin/scripts/build-install.mjs --check
  bun run bundle-inputs:check
  bun run brand-logo:check
}
# mirrors: senpi-bundle-check / Verify committed Senpi plugin bundle is current
step "senpi bundle current" senpi_bundle_current

build_output_present() { test -f dist/index.js && test -f dist/index.d.ts; }
# mirrors: build / Build
step "build" bun run build
# mirrors: build / Verify build output
step "build output" build_output_present
# mirrors: build / Raw TLS client guard
step "tls client guard" bun run check:tls-client
# mirrors: build / Verify generated schema artifacts are committed
step "schema committed" git diff --exit-code -- assets/oh-my-opencode.schema.json assets/omo.schema.json
# mirrors: build / Verify dist bundle tests
step "dist bundle tests" bun test --timeout 20000 packages/omo-opencode/src/shared/dist-bundle-bun-globals.test.ts packages/omo-opencode/src/shared/dist-bundle-prompt-content.test.ts

# mirrors: test-linux / Run vendored lsp-daemon tests
step "lsp-daemon tests" npm --prefix packages/lsp-daemon test
# mirrors: test-linux / Run omo-opencode tests
step "omo-opencode tests" bun test --timeout 20000 packages/omo-opencode
group 2
# mirrors: test-linux / Run the serial quarantine
# mirrors: test-linux / Run the first remainder half
# mirrors: test-linux / Run the second remainder half
step "root quarantine + remainder" bash .github/scripts/ci-root-shard-2.sh all

# CI's own isolation check, then the tests in a fresh PID namespace. Where unprivileged user namespaces are refused
# (InstaBox boxes cannot mount /proc in one), the same namespace is made with sudo and the tests drop back to this user.
memory_core_in_pid_namespace() {
  set -e
  local procs
  if procs="$(unshare -Upf --mount-proc --map-current-user -- sh -c 'ls /proc | grep -c "^[0-9]"' 2>/dev/null)"; then
    [ "$procs" -le 8 ] || { echo "the PID namespace sees $procs processes" >&2; return 1; }
    unshare -Upf --mount-proc --map-current-user -- env CI=1 bun test --timeout 20000 packages/memory-core
    return
  fi
  procs="$(sudo -n unshare -pf --mount-proc -- sh -c 'ls /proc | grep -c "^[0-9]"')"
  [ "$procs" -le 8 ] || { echo "the PID namespace sees $procs processes" >&2; return 1; }
  sudo -n unshare -pf --mount-proc -- runuser -u "$(id -un)" -- \
    env CI=1 HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" bun test --timeout 20000 packages/memory-core
}
group 1
# mirrors: test-linux / Run memory-core tests in a PID namespace
step "memory-core tests" memory_core_in_pid_namespace

group 3
# mirrors: senpi-tests-linux / Run Senpi compatibility tests
step "senpi compatibility tests" bash .github/scripts/ci-senpi-posix.sh all

codex_components() {
  local status=0 component
  for component in packages/omo-codex/plugin/components/*/; do
    if jq -e '.scripts.check' "${component}package.json" > /dev/null 2>&1; then
      npm --prefix "$component" run check || status=1
    fi
    if [ "$(basename "$component")" != "ulw-loop" ] && jq -e '.scripts.test' "${component}package.json" > /dev/null 2>&1; then
      npm --prefix "$component" test || status=1
    fi
  done
  return "$status"
}
group 1
# mirrors: codex-compatibility / Run full Codex compatibility suite
step "codex compatibility suite" bun run test:codex
# mirrors: codex-compatibility / Run omo-codex component checks and tests
step "codex component checks" codex_components

senpi_fused_equivalence() {
  set -e
  local harness=5ab795e3392325c961596d7944a1740f4d0a9e20
  cargo build --release -p senpi-desktop-engine --locked
  git init -q "$RUNNER_TEMP/senpi-eq"
  git -C "$RUNNER_TEMP/senpi-eq" fetch -q --depth 1 https://github.com/code-yeongyu/senpi.git "$harness"
  git -C "$RUNNER_TEMP/senpi-eq" -c advice.detachedHead=false checkout -q FETCH_HEAD
  npm install --prefix "$RUNNER_TEMP/eq-lsp" --no-save --no-audit --no-fund typescript-language-server@5.3.0 typescript@5.9.3
  npm --prefix packages/omo-codex/plugin ci --ignore-scripts --no-audit --no-fund
  node packages/omo-senpi/scripts/qa/fused-equivalence-e2e.mjs --compare --placement fused --senpi-repo "$RUNNER_TEMP/senpi-eq" \
    --lsp-dir "$RUNNER_TEMP/eq-lsp/node_modules/.bin" --evidence-dir "$RUNNER_TEMP/eq-omo"
}
group 3
# mirrors: senpi-eq / Build the Senpi plugin
step "senpi plugin build" bun run build:senpi-plugin
# mirrors: senpi-eq / Run omo fused-path equivalence (EQ.omo E21-E24)
step "senpi fused equivalence" senpi_fused_equivalence

# The payload profile rebuilds dist, so it runs after every step that reads the default build.
omo_ai_dry_run_publish() {
  set -e
  cd packages/omo-native
  npm pkg set version="0.0.0-ci.postmerge.$(git rev-parse --short=12 HEAD)"
  npm publish --dry-run --ignore-scripts --tag ci
}
group 1
# mirrors: omo-ai-payload-check / Build native payload inputs
step "omo-ai payload build" env OMO_BUILD_PROFILE=omo-native bun run build
# mirrors: omo-ai-payload-check / Build omo-native
step "omo-native build" bun run build:omo-native
# mirrors: omo-ai-payload-check / Verify omo-ai payload
step "omo-ai payload" node script/verify-omo-ai-payload.mjs
# mirrors: omo-ai-payload-check / Verify packed omo-ai consumer
step "omo-ai packed consumer" node packages/omo-native/test/packed-consumer.mjs
# mirrors: omo-ai-payload-check / Dry-run publish
step "omo-ai dry-run publish" omo_ai_dry_run_publish

published_lazycodex_smoke() {
  set -e
  local smoke="$RUNNER_TEMP/lazycodex-published-smoke"
  mkdir -p "$smoke/home" "$smoke/codex" "$smoke/bin" "$smoke/cwd"
  cd "$smoke/cwd"
  HOME="$smoke/home" CODEX_HOME="$smoke/codex" CODEX_LOCAL_BIN_DIR="$smoke/bin" npx -y lazycodex-ai@latest --dry-run install --no-tui --codex-autonomous
  HOME="$smoke/home" CODEX_HOME="$smoke/codex" CODEX_LOCAL_BIN_DIR="$smoke/bin" npx -y lazycodex-ai@latest --dry-run doctor
}
published_install_smoke() {
  local status=0 spec
  for spec in lazycodex-ai@latest lazycodex-ai@beta oh-my-openagent@latest oh-my-openagent@beta; do
    if ! node script/published-install-smoke.mjs --package="$spec"; then
      case "$spec" in *@latest) status=1 ;; esac
    fi
  done
  return "$status"
}
# mirrors: lazycodex-published-smoke / Run published lazycodex-ai smoke commands
soft_step "published lazycodex-ai smoke" published_lazycodex_smoke
# mirrors: lazycodex-published-smoke / Install published payloads into an isolated CODEX_HOME
soft_step "published install smoke" published_install_smoke

finish
