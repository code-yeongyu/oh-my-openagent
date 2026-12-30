#!/usr/bin/env bash
# Usage: await-gatekeeper.sh <signed file>...
#
# Passes when Gatekeeper reads every file as notarized. Apple's ticket reaches Gatekeeper a little after the notary service
# reports Accepted, so a fresh binary can read "Unnotarized Developer ID" for a few minutes. Only that answer is waited out,
# and only once Apple's ticket service has the ticket for that very file; any other assessment fails at once.
#
# GATEKEEPER_TIMEOUT_SECONDS (300) and GATEKEEPER_POLL_SECONDS (20) bound the wait for each file.
# GATEKEEPER_TICKET_SECONDS (0) is how long the ticket itself may still be missing: right after the submission it can be.
set -euo pipefail

[ $# -gt 0 ] || { echo "::error::await-gatekeeper.sh needs a signed file" >&2; exit 1; }

# The service answers a record it doesn't have with a serverErrorCode instead of a creation date.
has_ticket() {
  local cdhash answer
  cdhash="$(codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=\([0-9a-f]\{40\}\)$/\1/p' | head -n 1)"
  [ -n "$cdhash" ] || { echo "::error::$1 has no CDHash" >&2; return 1; }
  answer="$(curl -fsS --retry 3 --max-time 20 -H 'Content-Type: application/json' \
    -d "{\"records\":[{\"recordName\":\"2/2/${cdhash}\"}]}" \
    https://api.apple-cloudkit.com/database/1/com.apple.gk.ticket-delivery/production/public/records/lookup)" || return 1
  grep -q "2/2/${cdhash}" <<<"$answer" && grep -q '"created"' <<<"$answer" && ! grep -q '"serverErrorCode"' <<<"$answer"
}

for file in "$@"; do
  started="$(date +%s)"
  ticket=missing
  attempt=1
  while :; do
    assessment="$(spctl --assess -vvv --type open --context context:primary-signature "$file" 2>&1 || true)"
    echo "$assessment"
    if grep -q "source=Notarized Developer ID" <<<"$assessment"; then
      echo "Gatekeeper accepts ${file} as notarized (attempt ${attempt})"
      break
    fi
    waited=$(( $(date +%s) - started ))
    if grep -q "source=Unnotarized Developer ID" <<<"$assessment" && [ "$waited" -lt "${GATEKEEPER_TIMEOUT_SECONDS:-300}" ]; then
      if [ "$ticket" = missing ] && has_ticket "$file"; then ticket=issued; fi
      if [ "$ticket" = issued ] || [ "$waited" -lt "${GATEKEEPER_TICKET_SECONDS:-0}" ]; then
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
