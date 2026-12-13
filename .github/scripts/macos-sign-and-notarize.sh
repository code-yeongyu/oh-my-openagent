#!/usr/bin/env bash
# Signs Darwin release executables with the Developer ID Application certificate
# (hardened runtime, secure timestamp, stable identifier), notarizes them in one
# notarytool submission, and verifies the result the way Gatekeeper will.
#
#   macos-sign-and-notarize.sh [--sign-only] --identifier <id> [--entitlements <plist>] <file>...
#
# --sign-only signs and verifies (team, hardened runtime) without notarizing, for code that is
# never assessed by Gatekeeper, such as a helper written unquarantined at runtime. That holds
# only while neither the engine nor the app that launches it opts into quarantine (quarantine
# opt-in is inherited by child processes); if either sets LSFileQuarantineEnabled, the helper
# needs notarization again.
#
# Signing material comes from the environment (GitHub Actions secrets):
#   CSC_LINK          base64 of the Developer ID Application .p12
#   CSC_KEY_PASSWORD  password of that .p12
#   APPLE_API_KEY     contents of the App Store Connect API key (.p8)
#   APPLE_API_KEY_ID  its key ID
#   APPLE_API_ISSUER  its issuer ID
# MACOS_SIGNING_REQUIRED=true turns missing material into a failure. Otherwise the
# files are ad-hoc signed with the same identifier, which keeps every signature
# valid (a cross-compiled Bun executable otherwise carries Bun's invalidated one).
# Bare Mach-O files cannot be stapled; Gatekeeper fetches the ticket online.
#
# Signing runs on InstaBox macOS VMs too (#16569), so no secret may reach an xtrace log or any argv: the
# .p12 and the API key go through files under RUNNER_TEMP, and the .p12 password only through openssl's env: input.
# The original keychain search list is recorded in the work dir so the workflow's always() step can restore it.
set +x
set -euo pipefail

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

material=(CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER)
missing=()
for name in "${material[@]}"; do
  [ -n "${!name:-}" ] || missing+=("$name")
done

if [ "${#missing[@]}" -gt 0 ]; then
  if [ "${MACOS_SIGNING_REQUIRED:-false}" = "true" ]; then
    echo "::error::MACOS_SIGNING_REQUIRED is true but signing material is missing: ${missing[*]}" >&2
    exit 1
  fi
  echo "::warning::Developer ID signing material is not configured (${missing[*]}); ad-hoc signing ${#files[@]} file(s) as ${identifier}. These binaries are not notarized and Gatekeeper rejects quarantined copies." >&2
  for file in "${files[@]}"; do
    codesign --force --sign - --identifier "$identifier" "$file"
    codesign --verify --strict --verbose=2 "$file"
  done
  exit 0
fi

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/macos-signing.XXXXXX")"
keychain="$work/signing.keychain-db"
original_keychains=()
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%\"}"
  original_keychains+=("${line#\"}")
done < <(security list-keychains -d user)
printf '%s\n' "${original_keychains[@]}" > "$work/original-keychains"

cleanup() {
  if [ "${#original_keychains[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${original_keychains[@]}" || true
  fi
  security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

keychain_password="$(openssl rand -hex 24)"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
printf '%s' "$CSC_LINK" | base64 --decode > "$work/certificate.p12"
# security import only takes a passphrase on argv, so re-wrap the identity under a throwaway one; the real password
# reaches openssl only through its environment. /usr/bin/openssl is macOS's LibreSSL, whose PKCS#12 encoding security
# accepts (OpenSSL 3's default AES encoding is refused).
OMO_P12_WRAP="$(openssl rand -hex 24)"
export OMO_P12_WRAP
openssl_bin=/usr/bin/openssl
"$openssl_bin" pkcs12 -in "$work/certificate.p12" -passin env:CSC_KEY_PASSWORD -nodes -out "$work/identity.pem"
"$openssl_bin" pkcs12 -export -in "$work/identity.pem" -passout env:OMO_P12_WRAP -out "$work/identity.p12"
rm -f "$work/certificate.p12" "$work/identity.pem"
security import "$work/identity.p12" -k "$keychain" -P "$OMO_P12_WRAP" -f pkcs12 -T /usr/bin/codesign >/dev/null
rm -f "$work/identity.p12"
unset OMO_P12_WRAP
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" "${original_keychains[@]}"

identity="$(security find-identity -v -p codesigning "$keychain" | awk '/"Developer ID Application: / { print $2; exit }')"
if [ -z "$identity" ]; then
  echo "::error::the imported certificate is not a valid Developer ID Application identity" >&2
  exit 1
fi
team="$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"Developer ID Application: .* (\([A-Z0-9]*\))".*/\1/p' | head -n 1)"

sign_args=(--force --options runtime --timestamp --identifier "$identifier" --keychain "$keychain" --sign "$identity")
if [ -n "$entitlements" ]; then
  sign_args+=(--entitlements "$entitlements")
fi
for file in "${files[@]}"; do
  codesign "${sign_args[@]}" "$file"
  codesign --verify --strict --verbose=2 "$file"
  details="$(codesign -dv --verbose=2 "$file" 2>&1)"
  grep -q "TeamIdentifier=${team}" <<<"$details" || { echo "::error::${file} is not signed by team ${team}" >&2; exit 1; }
  grep -q "flags=0x10000(runtime)" <<<"$details" || { echo "::error::${file} lacks the hardened runtime" >&2; exit 1; }
done
if [ "$sign_only" = true ]; then
  echo "signed ${#files[@]} file(s) as ${identifier} without notarization (--sign-only)"
  exit 0
fi

key_file="$work/AuthKey_${APPLE_API_KEY_ID}.p8"
printf '%s' "$APPLE_API_KEY" > "$key_file"
notary=(--key "$key_file" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
archive="$work/notarize.zip"
# One directory per file: two inputs can share a basename (arm64 and x64 builds of the
# same tool), and a flat copy would silently notarize only the last one.
index=0
for file in "${files[@]}"; do
  mkdir -p "$work/payload/$index"
  cp "$file" "$work/payload/$index/"
  index=$((index + 1))
done
ditto -c -k --keepParent "$work/payload" "$archive"
# notarytool --wait gives up on the first transient polling error (NSURLErrorDomain -1001)
# while Apple keeps processing, so submit once and poll the submission ourselves.
submission="$(xcrun notarytool submit "$archive" "${notary[@]}" --output-format json | jq -r '.id // empty')"
if [ -z "$submission" ]; then
  echo "::error::notarytool submit returned no submission id" >&2
  exit 1
fi
echo "notarization ${submission} submitted"
deadline=$(( $(date +%s) + ${NOTARY_TIMEOUT_SECONDS:-3600} ))
status=""
while :; do
  if info="$(xcrun notarytool info "$submission" "${notary[@]}" --output-format json 2>/dev/null)"; then
    status="$(jq -r '.status // empty' <<<"$info")"
  else
    echo "notarytool info failed transiently; retrying" >&2
  fi
  [ -n "$status" ] && [ "$status" != "In Progress" ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "::error::notarization ${submission} still ${status:-unknown} after ${NOTARY_TIMEOUT_SECONDS:-3600}s" >&2
    exit 1
  fi
  sleep "${NOTARY_POLL_SECONDS:-30}"
done
echo "notarization ${submission}: ${status}"
if [ "$status" != "Accepted" ]; then
  if [ -n "$submission" ]; then
    xcrun notarytool log "$submission" "${notary[@]}" || true
  fi
  echo "::error::notarization was not accepted (status: ${status:-unknown})" >&2
  exit 1
fi

# Apple's ticket reaches Gatekeeper a little after notarytool reports Accepted, so a
# fresh binary can read "Unnotarized Developer ID" for a few minutes. Only that answer
# is polled; any other assessment fails at once, and nothing is re-signed or resubmitted.
gatekeeper_timeout="${GATEKEEPER_TIMEOUT_SECONDS:-600}"
for file in "${files[@]}"; do
  gatekeeper_deadline=$(( $(date +%s) + gatekeeper_timeout ))
  attempt=1
  while :; do
    assessment="$(spctl --assess -vvv --type open --context context:primary-signature "$file" 2>&1 || true)"
    echo "$assessment"
    if grep -q "source=Notarized Developer ID" <<<"$assessment"; then
      echo "Gatekeeper accepts ${file} as notarized (attempt ${attempt})"
      break
    fi
    if ! grep -q "source=Unnotarized Developer ID" <<<"$assessment" || [ "$(date +%s)" -ge "$gatekeeper_deadline" ]; then
      echo "::error::Gatekeeper does not accept ${file} as notarized" >&2
      exit 1
    fi
    echo "Gatekeeper has not seen the notarization ticket for ${file} yet (attempt ${attempt}); retrying" >&2
    attempt=$((attempt + 1))
    sleep "${GATEKEEPER_POLL_SECONDS:-20}"
  done
done
