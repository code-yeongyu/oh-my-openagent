#!/usr/bin/env bash
# The bootstrap.ps1 cases need PowerShell, and CI fails without it. GitHub's macOS image has pwsh, the dedicated Macs of
# release CI do not: there this installs the pinned build. The tarball is refused on any sha256 mismatch; pwsh goes to a
# job-private directory that is added to GITHUB_PATH for the steps after this one.
set -euo pipefail

if command -v pwsh > /dev/null; then
  pwsh --version
  exit 0
fi
VERSION=7.7.1
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=osx-arm64; expected=3f52dfa9246041c054f5014f43662e0823c25ad4a0e61401c878ad15b7863e27 ;;
  Darwin-x86_64) target=osx-x64; expected=d81d48109194f69b072c2bb518d6adabb5d9b5e7e29df81f1356ab426fb84d90 ;;
  *) echo "::error::no pinned PowerShell build for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pwsh.XXXXXX")"
curl -fsSL --retry 5 --retry-all-errors --max-time 60 -o "$dir/pwsh.tar.gz" \
  "https://github.com/PowerShell/PowerShell/releases/download/v${VERSION}/powershell-${VERSION}-${target}.tar.gz"
actual="$(shasum -a 256 "$dir/pwsh.tar.gz" | cut -d' ' -f1)"
if [ "$actual" != "$expected" ]; then
  echo "::error::PowerShell ${VERSION} tarball sha256 ${actual} differs from the pinned ${expected}" >&2
  exit 1
fi
mkdir "$dir/bin"
tar -xzf "$dir/pwsh.tar.gz" -C "$dir/bin"
chmod 0755 "$dir/bin/pwsh"
"$dir/bin/pwsh" --version
if [ -n "${GITHUB_PATH:-}" ]; then
  echo "$dir/bin" >> "$GITHUB_PATH"
else
  echo "$dir/bin"
fi
