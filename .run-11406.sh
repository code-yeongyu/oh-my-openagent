#!/bin/sh
# usage: run.sh full|red  (runs inside the worktree root)
bun test packages/mcp-client-core/src/skill-mcp-manager/protocol-transport.test.ts packages/mcp-client-core/src/skill-mcp-manager/protocol-http.test.ts $([ "$1" = full ] && echo packages/mcp-client-core/src/skill-mcp-manager/) > /tmp/omo11406-ts.$$ 2>&1; echo TS-EXIT=$?; grep -E "\(fail\)| pass$| fail$" /tmp/omo11406-ts.$$
cargo test -q -p senpi-desktop-engine mcp:: > /tmp/omo11406-rs.$$ 2>&1; echo RS-EXIT=$?; grep -E "test result|panicked|FAILED|^test .* FAILED|error" /tmp/omo11406-rs.$$ | head -20
if [ "$1" = full ]; then
  npx tsgo --noEmit -p packages/mcp-client-core/tsconfig.json > /tmp/omo11406-tsc.$$ 2>&1; echo TSC-EXIT=$?; head -10 /tmp/omo11406-tsc.$$
  cargo fmt -p senpi-desktop-engine -- --check > /tmp/omo11406-fmt.$$ 2>&1; echo FMT-EXIT=$?; head -20 /tmp/omo11406-fmt.$$
  cargo clippy -q -p senpi-desktop-engine --all-targets -- -D warnings > /tmp/omo11406-clippy.$$ 2>&1; echo CLIPPY-EXIT=$?; tail -20 /tmp/omo11406-clippy.$$
fi
rm -f /tmp/omo11406-*.$$
