#!/usr/bin/env bash

# Sourced by publish.yml's npm publish steps: release_npm_publish <npm publish arguments>, run in the package directory.
# A Sigstore transparency-log failure (TLOG_CREATE_ENTRY_ERROR, e.g. "(500) unexpected result from transparency log")
# is the registry's signing service failing, not the package: 5.1.106's child failed on it three times in a row
# (run 48747608358). It is retried with a fresh provenance signature (a 5xx, or the 409 of a re-sent entry), after
# the delays in RELEASE_NPM_PUBLISH_RETRY_DELAYS (seconds, default "15 45 120": four tries over about three
# minutes). Nothing is ever published without provenance. Every other error fails at once. A version the registry
# already serves counts as published, so a retry after a write that landed is not a second publish.

release_npm_on_registry() {
  local name version
  name="$(node -p "require('./package.json').name")"
  version="$(node -p "require('./package.json').version")"
  [ "$(npm view "${name}@${version}" version 2>/dev/null)" = "$version" ]
}

release_npm_publish() {
  local delays="${RELEASE_NPM_PUBLISH_RETRY_DELAYS-15 45 120}" log status=1 delay tries=0 tlog=false
  log="$(mktemp)"
  for delay in 0 $delays; do
    if [ "$delay" != 0 ]; then
      echo "::warning::The Sigstore transparency log refused the provenance entry; publishing again in ${delay}s"
      sleep "$delay"
    fi
    tries=$((tries + 1))
    tlog=false
    status=0
    npm publish "$@" > "$log" 2>&1 || status=$?
    cat "$log"
    if [ "$status" -eq 0 ]; then
      rm -f "$log"
      return 0
    fi
    if release_npm_on_registry; then
      echo "The registry already serves this version; the publish landed before its error."
      rm -f "$log"
      return 0
    fi
    grep -q "TLOG_CREATE_ENTRY_ERROR" "$log" || break
    tlog=true
  done
  rm -f "$log"
  if [ "$tlog" = true ]; then
    echo "::error::npm publish failed: the Sigstore transparency log refused the provenance entry on all ${tries} tries; rerun the failed job once it recovers."
  fi
  return "$status"
}
