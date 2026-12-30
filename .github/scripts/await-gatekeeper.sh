#!/usr/bin/env bash
# Usage: await-gatekeeper.sh <signed file>...
#
# Passes when Gatekeeper accepts every file as notarized. Apple's ticket reaches Gatekeeper a little after the notary service
# reports Accepted, so a fresh binary can read "Unnotarized Developer ID" for a few minutes. Only that answer is waited out,
# and only once Apple's ticket service has the signed ticket for that very file; anything else fails at once.
#
# GATEKEEPER_TIMEOUT_SECONDS (600) bounds the wait for all files together, GATEKEEPER_POLL_SECONDS (20) the pause between
# two questions. GATEKEEPER_TICKET_SECONDS (0) is how long a ticket may still be missing: right after the submission it can be.
set -euo pipefail

[ $# -gt 0 ] || { echo "::error::await-gatekeeper.sh needs a signed file" >&2; exit 1; }

scripts="$(dirname "${BASH_SOURCE[0]}")"
has_ticket() {
  local signature cdhash
  signature="$(codesign -dvvv "$1" 2>&1)" || return 1
  cdhash="$(sed -n 's/^CDHash=\([0-9a-f]\{40\}\)$/\1/p' <<<"$signature")"
  bun --no-env-file "$scripts/notarization-ticket.ts" "$cdhash"
}

started="$(date +%s)"
waited() { echo $(( $(date +%s) - started )); }
for file in "$@"; do
  ticket=missing
  attempt=1
  while :; do
    accepted=true
    assessment="$(spctl --assess -vvv --type open --context context:primary-signature "$file" 2>&1)" || accepted=false
    echo "$assessment"
    if [ "$accepted" = true ] && grep -qxF "source=Notarized Developer ID" <<<"$assessment"; then
      echo "Gatekeeper accepts ${file} as notarized (attempt ${attempt})"
      break
    fi
    if [ "$accepted" = false ] && grep -qxF "source=Unnotarized Developer ID" <<<"$assessment"; then
      if [ "$ticket" = missing ] && has_ticket "$file"; then ticket=issued; fi
      seconds="$(waited)"
      if [ "$seconds" -lt "${GATEKEEPER_TIMEOUT_SECONDS:-600}" ] \
        && { [ "$ticket" = issued ] || [ "$seconds" -lt "${GATEKEEPER_TICKET_SECONDS:-0}" ]; }; then
        echo "Gatekeeper has not seen the notarization ticket for ${file} yet (attempt ${attempt}, ticket ${ticket}); asking again" >&2
        attempt=$((attempt + 1))
        sleep "${GATEKEEPER_POLL_SECONDS:-20}"
        continue
      fi
    fi
    echo "::error::Gatekeeper does not accept ${file} as notarized Developer ID (attempt ${attempt}, ticket ${ticket})" >&2
    exit 1
  done
done
