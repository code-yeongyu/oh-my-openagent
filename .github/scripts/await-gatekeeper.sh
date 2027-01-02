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
files=("$@")
declare -a ticket attempts
for index in "${!files[@]}"; do
  ticket[$index]=missing
  attempts[$index]=1
done
while ((${#files[@]})); do
  for index in "${!files[@]}"; do
    file="${files[$index]}"
    accepted=true
    assessment="$(spctl --assess -vvv --type open --context context:primary-signature "$file" 2>&1)" || accepted=false
    echo "$assessment"
    if [ "$accepted" = true ] && grep -qxF "source=Notarized Developer ID" <<<"$assessment"; then
      echo "Gatekeeper accepts ${file} as notarized (attempt ${attempts[$index]})"
      unset 'files[index]' 'ticket[index]' 'attempts[index]'
      continue
    fi
    if [ "$accepted" = false ] && grep -qxF "source=Unnotarized Developer ID" <<<"$assessment"; then
      if [ "${ticket[$index]}" = missing ] && has_ticket "$file"; then ticket[$index]=issued; fi
      seconds="$(waited)"
      if [ "$seconds" -lt "${GATEKEEPER_TIMEOUT_SECONDS:-600}" ] \
        && { [ "${ticket[$index]}" = issued ] || [ "$seconds" -lt "${GATEKEEPER_TICKET_SECONDS:-0}" ]; }; then
        echo "Gatekeeper has not seen the notarization ticket for ${file} yet (attempt ${attempts[$index]}, ticket ${ticket[$index]}); asking again" >&2
        attempts[$index]=$((attempts[$index] + 1))
        continue
      fi
    fi
    echo "::error::Gatekeeper does not accept ${file} as notarized Developer ID (attempt ${attempts[$index]}, ticket ${ticket[$index]})" >&2
    exit 1
  done
  ((${#files[@]})) || break
  sleep "${GATEKEEPER_POLL_SECONDS:-20}"
done
