#!/usr/bin/env bash
# Removes signing keychains macos-sign-and-notarize.sh left under RUNNER_TEMP and restores the keychain search list it
# recorded. The script deletes its keychain in an EXIT trap; a cancelled or killed step skips that trap, so every job
# that signs runs this in an always() step (#16569: signing runs on InstaBox macOS VMs too).
set +x
set -euo pipefail

for work in "${RUNNER_TEMP:?}"/macos-signing.*; do
  [ -d "$work" ] || continue
  if [ -s "$work/original-keychains" ]; then
    original=()
    while IFS= read -r line; do [ -n "$line" ] && original+=("$line"); done < "$work/original-keychains"
    [ "${#original[@]}" -eq 0 ] || security list-keychains -d user -s "${original[@]}" || true
  fi
  security delete-keychain "$work/signing.keychain-db" 2>/dev/null || true
  rm -rf "$work"
done
