#!/usr/bin/env bash
# Installs rcodesign (apple-codesign 0.29.0, https://github.com/indygreg/apple-platform-rs) for the Linux signing
# jobs (#16569). The tarball is pinned by sha256 and refused on any mismatch; the binary goes to a job-private
# directory that is added to GITHUB_PATH.
set -euo pipefail

VERSION=0.29.0
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-musl; expected=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;;
  Linux-aarch64) target=aarch64-unknown-linux-musl; expected=4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f ;;
  *) echo "::error::no pinned rcodesign build for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
name="apple-codesign-${VERSION}-${target}"
dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rcodesign.XXXXXX")"
curl -fsSL --retry 5 --retry-all-errors -o "$dir/${name}.tar.gz" \
  "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${VERSION}/${name}.tar.gz"
actual="$(sha256sum "$dir/${name}.tar.gz" | cut -d' ' -f1)"
if [ "$actual" != "$expected" ]; then
  echo "::error::rcodesign ${VERSION} tarball sha256 ${actual} differs from the pinned ${expected}" >&2
  exit 1
fi
tar -xzf "$dir/${name}.tar.gz" -C "$dir" "${name}/rcodesign"
mkdir -p "$dir/bin"
install -m 0755 "$dir/${name}/rcodesign" "$dir/bin/rcodesign"
"$dir/bin/rcodesign" --version
if [ -n "${GITHUB_PATH:-}" ]; then
  echo "$dir/bin" >> "$GITHUB_PATH"
else
  echo "$dir/bin"
fi
