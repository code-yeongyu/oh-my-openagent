#!/usr/bin/env bash
# Signs Darwin release executables on Linux with rcodesign (apple-codesign) using the Developer ID Application
# certificate (hardened runtime, Apple secure timestamp, stable identifier), notarizes them in one submission, and
# leaves the Gatekeeper-equivalent checks to .github/scripts/darwin-signature-verify.ts. It is the Linux counterpart
# of macos-sign-and-notarize.sh, with the same command line, so a hosted Ubuntu job can hold the signing material
# for one short step instead of a build machine holding it for a whole build (#16569).
#
#   rcodesign-sign-and-notarize.sh [--sign-only] --identifier <id> [--entitlements <plist>] <file>...
#
# --sign-only signs without notarizing, for code Gatekeeper never assesses (a helper written unquarantined at
# runtime; see macos-sign-and-notarize.sh for when that stops holding).
#
# Signing material comes from the environment (GitHub Actions secrets):
#   CSC_LINK          base64 of the Developer ID Application .p12
#   CSC_KEY_PASSWORD  password of that .p12
#   APPLE_API_KEY     contents of the App Store Connect API key (.p8)
#   APPLE_API_KEY_ID  its key ID
#   APPLE_API_ISSUER  its issuer ID
# None of them is ever put on a command line: the .p12, its password and the API key reach rcodesign only as 0600
# files under a private work directory that the EXIT trap removes. MACOS_SIGNING_REQUIRED=true turns missing
# material into a failure; otherwise the files are ad-hoc signed with the same identifier.
# RCODESIGN names the rcodesign binary (default: rcodesign on PATH).
set -euo pipefail
set +x

identifier=""
entitlements=""
sign_only=false
files=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --sign-only) sign_only=true; shift ;;
    --identifier) identifier="${2:?--identifier needs a value}"; shift 2 ;;
    --entitlements) entitlements="${2:?--entitlements needs a value}"; shift 2 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) files+=("$1"); shift ;;
  esac
done
if [ -z "$identifier" ] || [ "${#files[@]}" -eq 0 ]; then
  echo "usage: $0 [--sign-only] --identifier <id> [--entitlements <plist>] <file>..." >&2
  exit 2
fi
for file in "${files[@]}"; do
  [ -f "$file" ] || { echo "not a file: $file" >&2; exit 2; }
done
if [ -n "$entitlements" ] && [ ! -f "$entitlements" ]; then
  echo "entitlements file not found: $entitlements" >&2
  exit 2
fi
rcodesign="${RCODESIGN:-rcodesign}"
command -v "$rcodesign" >/dev/null || { echo "::error::rcodesign not found (${rcodesign})" >&2; exit 2; }

material=(CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER)
missing=()
for name in "${material[@]}"; do
  [ -n "${!name:-}" ] || missing+=("$name")
done

entitlement_args=()
if [ -n "$entitlements" ]; then
  entitlement_args=(--entitlements-xml-file "$entitlements")
fi

if [ "${#missing[@]}" -gt 0 ]; then
  if [ "${MACOS_SIGNING_REQUIRED:-false}" = "true" ]; then
    echo "::error::MACOS_SIGNING_REQUIRED is true but signing material is missing: ${missing[*]}" >&2
    exit 1
  fi
  echo "::warning::Developer ID signing material is not configured (${missing[*]}); ad-hoc signing ${#files[@]} file(s) as ${identifier}. These binaries are not notarized and Gatekeeper rejects quarantined copies." >&2
  for file in "${files[@]}"; do
    "$rcodesign" sign --binary-identifier "$identifier" ${entitlement_args[@]+"${entitlement_args[@]}"} "$file"
    "$rcodesign" verify "$file"
  done
  exit 0
fi

umask 077
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rcodesign.XXXXXX")"
trap 'rm -rf "$work"' EXIT

printf '%s' "$CSC_LINK" | base64 --decode > "$work/certificate.p12"
printf '%s' "$CSC_KEY_PASSWORD" > "$work/certificate.password"

# rcodesign pairs the signing key with the FIRST certificate it reads, and the release .p12 lists Apple's Developer ID
# CA before the leaf. So unpack it with openssl into one PEM ordered key, leaf (the certificate bound to the key),
# then the CA chain. The password reaches openssl as a file; -legacy reads a .p12 that uses RC2/3DES encryption.
openssl="${OPENSSL:-openssl}"
p12() {
  "$openssl" pkcs12 -in "$work/certificate.p12" -passin "file:$work/certificate.password" "$@" 2>/dev/null ||
    "$openssl" pkcs12 -legacy -in "$work/certificate.p12" -passin "file:$work/certificate.password" "$@"
}
p12 -nocerts -nodes -out "$work/key.pem"
p12 -clcerts -nokeys -out "$work/leaf.pem"
p12 -cacerts -nokeys -out "$work/chain.pem"
grep -q 'Developer ID Application' <("$openssl" x509 -in "$work/leaf.pem" -noout -subject) ||
  { echo "::error::the .p12's key certificate is not a Developer ID Application certificate" >&2; exit 1; }
cat "$work/key.pem" "$work/leaf.pem" "$work/chain.pem" > "$work/identity.pem"
rm -f "$work/certificate.p12" "$work/certificate.password" "$work/key.pem"

# --for-notarization makes rcodesign refuse anything Apple would reject: a non-Developer ID certificate, a missing
# secure timestamp, or a Mach-O without the hardened runtime.
sign_args=(
  --pem-file "$work/identity.pem"
  --for-notarization
  --code-signature-flags runtime
  --binary-identifier "$identifier"
  ${entitlement_args[@]+"${entitlement_args[@]}"}
)
for file in "${files[@]}"; do
  "$rcodesign" sign "${sign_args[@]}" "$file"
  "$rcodesign" verify "$file"
done
rm -f "$work/identity.pem"
if [ "$sign_only" = true ]; then
  echo "signed ${#files[@]} file(s) as ${identifier} without notarization (--sign-only)"
  exit 0
fi

printf '%s' "$APPLE_API_KEY" > "$work/AuthKey.p8"
"$rcodesign" encode-app-store-connect-api-key -o "$work/api-key.json" \
  "$APPLE_API_ISSUER" "$APPLE_API_KEY_ID" "$work/AuthKey.p8" >/dev/null
rm -f "$work/AuthKey.p8"

# One directory per file: two inputs can share a basename (arm64 and x64 builds of the same tool), and a flat copy
# would silently notarize only the last one.
index=0
for file in "${files[@]}"; do
  mkdir -p "$work/payload/$index"
  cp -p "$file" "$work/payload/$index/"
  index=$((index + 1))
done
archive="$work/notarize.zip"
(cd "$work/payload" && zip -qry "$archive" .)

# Submit once, then wait on that submission: a transient error while polling must not resubmit the same bytes.
submit_log="$work/submit.log"
if ! "$rcodesign" notary-submit --api-key-path "$work/api-key.json" "$archive" >"$submit_log" 2>&1; then
  cat "$submit_log" >&2
  echo "::error::rcodesign notary-submit failed" >&2
  exit 1
fi
cat "$submit_log"
submission="$(grep -oiE 'submission id:? *[0-9a-f-]{36}' "$submit_log" | grep -oE '[0-9a-f-]{36}' | head -n 1 || true)"
if [ -z "$submission" ]; then
  echo "::error::rcodesign notary-submit printed no submission id" >&2
  exit 1
fi
echo "notarization ${submission} submitted"
deadline=$(( $(date +%s) + ${NOTARY_TIMEOUT_SECONDS:-3600} ))
status=""
while :; do
  # notary-wait exits 0 once Apple finished processing, whatever the verdict, and prints the log; the verdict is the
  # last "poll state after <n>s: <Status>" line. A non-zero exit is a polling error or the wait window running out.
  wait_log="$work/wait.log"
  "$rcodesign" notary-wait --api-key-path "$work/api-key.json" --max-wait-seconds "${NOTARY_POLL_WINDOW_SECONDS:-600}" \
    "$submission" >"$wait_log" 2>&1 && waited=0 || waited=$?
  cat "$wait_log"
  status="$(sed -n 's/.*poll state after [0-9]*s: *\([A-Za-z]*\).*/\1/p' "$wait_log" | tail -n 1)"
  if [ "$waited" -eq 0 ] && [ -n "$status" ] && [ "$status" != "InProgress" ]; then
    break
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "::error::notarization ${submission} still ${status:-unknown} after ${NOTARY_TIMEOUT_SECONDS:-3600}s" >&2
    exit 1
  fi
  echo "waiting on notarization ${submission} ended without a verdict (exit ${waited}); retrying" >&2
  sleep "${NOTARY_RETRY_SECONDS:-15}"
done
echo "notarization ${submission}: ${status}"
if [ "$status" != "Accepted" ]; then
  echo "::error::notarization was not accepted (status: ${status})" >&2
  exit 1
fi
