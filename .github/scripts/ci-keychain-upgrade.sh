#!/usr/bin/env bash
set -euo pipefail
suite=packages/omo-native/test/keychain-upgrade.macos.test.ts
# Compare only when the PR base still uses a digest path. The test gives the old sweep its own private scratch dir.
if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
  base=$(git rev-parse HEAD^1)
  pin=packages/account-core/src/keychain-helper/pin.ts
  if git grep -q 'omo-keychain-stable' "$base" -- "$pin"; then
    (
      entry=packages/omo-native/test/fixtures/keychain-upgrade/entry.ts
      scratch=$(mktemp -d)
      previous=${pin%.ts}.previous.ts
      test ! -e "$previous"
      cp "$entry" "$scratch/entry.ts"
      trap 'cp "$scratch/entry.ts" "$entry"; rm -f "$previous"; rm -rf "$scratch"' EXIT
      git show "$base:$pin" > "$previous"
      sed 's@/keychain-helper/pin"@/keychain-helper/pin.previous"@' "$scratch/entry.ts" > "$entry"
      echo "Checking the previous pin implementation at $base"
      if NO_COLOR=1 bun test --timeout 20000 "$suite" -t 'sign in, replace both binaries' > "$scratch/red" 2>&1; then
        echo 'The previous pin implementation unexpectedly passed.' >&2
        exit 1
      fi
      cat "$scratch/red"
      grep -q '^error: KEYCHAIN_PATH_CHANGED_AFTER_UPGRADE' "$scratch/red"
    )
  fi
fi
bun test --timeout 20000 "$suite"
