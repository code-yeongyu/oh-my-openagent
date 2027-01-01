# shellcheck shell=bash
# The release stamp's write procedure, shared by publish.yml's prepare-release-state generation steps: the stamp on the
# release source ("Prepare release state (generation)") and the landing of a pinned stamp on the current base (#15513).
# Both load it from the DISPATCH commit (git show "$GITHUB_SHA:..."), never from the tree being stamped, so a historical
# pin cannot change what a stamp writes. Repo-controlled generation runs here: callers keep every credential out of
# the environment. Inputs: VERSION and OMO_AI_VERSION; run from the repository root.

install_release_dependencies() {
  bun install --frozen-lockfile --ignore-scripts
}

# Writes the release versions into every manifest a release stamps, refreshes both lockfiles, rebuilds every committed
# bundle that embeds a version, regenerates the committed config schemas (#13256), and stages exactly those files. The release notes are not written here: only the stamp
# on the release source assembles them.
apply_release_stamp() {
  local previous_root previous_native lock_helper
  previous_root="$(jq -r .version package.json)"
  previous_native="$(jq -r .version packages/omo-native/package.json)"
  jq --arg v "$VERSION" '.version = $v' package.json > tmp.json && mv tmp.json package.json
  jq --arg v "$OMO_AI_VERSION" '.version = $v' packages/omo-native/package.json > tmp.json && mv tmp.json packages/omo-native/package.json

  local platform package_dir
  for platform in darwin-arm64 darwin-x64 darwin-x64-baseline linux-x64 linux-x64-baseline linux-arm64 linux-x64-musl linux-x64-musl-baseline linux-arm64-musl windows-x64 windows-x64-baseline windows-arm64; do
    package_dir="packages/oh-my-opencode-${platform}"
    jq --arg v "$VERSION" '.version = $v' "${package_dir}/package.json" > tmp.json
    mv tmp.json "${package_dir}/package.json"
  done

  jq --arg v "$VERSION" '.optionalDependencies = (.optionalDependencies | to_entries | map(.value = $v) | from_entries)' package.json > tmp.json && mv tmp.json package.json
  # The oh-my-openagent wrapper pins its payload exactly, so both move to the release version together.
  jq --arg v "$VERSION" '.version = $v | .dependencies["oh-my-opencode"] = $v' packages/oh-my-openagent-wrapper/package.json > tmp.json && mv tmp.json packages/oh-my-openagent-wrapper/package.json

  node packages/omo-codex/plugin/scripts/sync-version.mjs
  jq --arg v "$VERSION" '.version = $v' packages/omo-senpi/package.json > tmp.json && mv tmp.json packages/omo-senpi/package.json
  node packages/omo-senpi/plugin/scripts/sync-version.mjs
  node packages/omo-codex/plugin/scripts/sync-hook-status-messages.mjs
  npm --prefix packages/omo-codex/plugin install --package-lock-only --ignore-scripts --no-audit --fund=false
  # bun.lock moves by text only (release-state-paths.mjs stampedLock, the dispatch commit's): `bun install --lockfile-only`
  # re-resolves, and a lock refreshed after the previous release was on npm then loses that release's own platform
  # entries in a way the stamp check cannot tell from any other change (5.1.91). --check-stamp accepts exactly this text.
  lock_helper="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-stamp-lock.XXXXXXXXXX")"
  lock_helper="$(cd "$lock_helper" && pwd -P)/release-state-paths.mjs"
  git show "${GITHUB_SHA:-HEAD}:script/release-state-paths.mjs" > "$lock_helper"
  node "$lock_helper" --stamp-lock "$previous_root" "$VERSION" "$previous_native" "$OMO_AI_VERSION" < bun.lock > bun.lock.stamped
  mv bun.lock.stamped bun.lock
  rm -rf "$(dirname "$lock_helper")"

  # The committed Remote SDK bundle embeds the version; rebuild it or verify-exact-pinned-stamp's
  # `build-remote-sdk.ts --check` rejects the stamp as stale (v5.1.85 publish run 46141759988). It comes before
  # build-extension.mjs, which copies remote-sdk.generated.js into plugin/runtime/remote-sdk/sdk.js.
  bun script/build-remote-sdk.ts
  # The version bump restamps OMO_SENPI_PACKAGE_VERSION inside the committed Senpi
  # bundles; rebuild them so the release commit passes bundle-freshness CI.
  node packages/omo-senpi/plugin/scripts/build-extension.mjs
  # The committed Codex installer bundle embeds packages/omo-codex/package.json, and its
  # freshness marker digests that file; rebuild it too or codex-install-bundle-freshness
  # rejects the release commit as stale (v5.0.0-beta.83 release-state PR).
  bun run build:codex-install
  # The committed service-auth bundle inlines packages/omo-native/package.json's version;
  # rebuild it too or script/build-service-auth.test.ts rejects the release commit as stale (#12046).
  bun script/build-service-auth.ts
  # The committed config schemas the documented raw URL serves describe the release (#13256): this stamp is their only
  # writer, so pull requests never regenerate them. A landing on a newer base restores the published stamp's bytes
  # afterwards (publish.yml land-release-state), so they never describe unreleased config from that base.
  bun script/build-schema.ts assets

  git add package.json packages/omo-native/package.json packages/oh-my-opencode-*/package.json packages/oh-my-openagent-wrapper/package.json packages/omo-senpi/package.json packages/omo-senpi/plugin/package.json packages/omo-codex/package.json packages/omo-codex/plugin/package.json packages/omo-codex/plugin/package-lock.json packages/omo-codex/plugin/.codex-plugin/plugin.json packages/omo-codex/plugin/components/*/package.json packages/omo-codex/plugin/hooks/*.json packages/omo-codex/plugin/components/*/hooks/hooks.json bun.lock
  # build-extension.mjs also rewrites the committed bundles under plugin/runtime (the
  # agent-toolkit SDK, the rollback migrator); commit every tracked one it touched or the
  # freshness check rejects the release commit as stale-output (#8329, v5.1.1). `-u` stages
  # only tracked files, so gitignored staged runtimes (lsp-daemon, ast-grep-mcp) stay out.
  git add -f packages/omo-senpi/plugin/extensions
  git add -u packages/omo-senpi/plugin/runtime
  # The omo-sdk runtime chunks are named for the build stamp (#15857), so a version bump renames every chunk: `-u`
  # stages the old ones' deletion, this stages the new ones (#16465). A plain add still skips gitignored files.
  git add packages/omo-senpi/plugin/runtime/omo-sdk
  git add packages/omo-codex/scripts/install-dist/install-local.mjs
  git add -u packages/omo-native/bin/lib
  git add assets/omo.schema.json assets/oh-my-opencode.schema.json
  # The committed bundle-inputs map lists the omo-sdk chunks by name, and the bump renamed them; retrace it after the
  # builds above or the release-state PR fails bundle-inputs:check as stale (v5.1.102 release-state PR #16464). The
  # trace runs `build-extension --check`, which requires every output in the git index (#9568), so it runs only after
  # the renamed chunks are staged (5.1.106 run 48666763738 traced first and refused the new chunk as untracked).
  node packages/omo-senpi/plugin/scripts/bundle-inputs.mjs
  git add packages/omo-senpi/bundle-inputs.json
}
