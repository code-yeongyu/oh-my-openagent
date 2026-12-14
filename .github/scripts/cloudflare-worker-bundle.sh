#!/usr/bin/env bash
# Moves a built Cloudflare Worker from the build job (InstaBox, no key) to the deploy job (GitHub-hosted, the key)
# by name and sha256 (#16412). The deploy job installs nothing from the repository: it verifies the archive, unpacks it
# and runs the wrangler version the build resolved, which bundles exactly the inputs the build produced.
#
#   pack   <package-dir> <archive>             tar the package (no node_modules, no .next) and print archive_sha256=...
#                                              and wrangler_version=... lines for $GITHUB_OUTPUT
#   deploy <archive> <sha256> <wrangler-version> [wrangler deploy args...]
#                                              refuse a digest mismatch, unpack, then `wrangler deploy <args>`
set -euo pipefail

cmd="${1:-}"
shift || true
case "$cmd" in
  pack)
    dir="$1" archive="$2"
    version="$(node -p "require('./$dir/node_modules/wrangler/package.json').version" 2>/dev/null \
      || node -p "require('./node_modules/wrangler/package.json').version")"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "wrangler version not resolved: '$version'" >&2; exit 1; }
    tar --exclude=./node_modules --exclude=./.next --exclude=./.wrangler -C "$dir" -czf "$archive" .
    sha="$(sha256sum "$archive" | cut -d' ' -f1)"
    echo "archive_sha256=$sha"
    echo "wrangler_version=$version"
    ;;
  deploy)
    archive="$1" expected="$2" version="$3"
    shift 3
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "expected sha256 is not a digest: '$expected'" >&2; exit 1; }
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "wrangler version is not exact: '$version'" >&2; exit 1; }
    actual="$(sha256sum "$archive" | cut -d' ' -f1)"
    if [ "$actual" != "$expected" ]; then
      echo "refusing to deploy: $archive is sha256 $actual, the build produced $expected" >&2
      exit 1
    fi
    echo "verified $archive sha256 $actual"
    work="$(mktemp -d)"
    tar -xzf "$archive" -C "$work"
    cd "$work"
    set +x
    bunx "wrangler@$version" deploy "$@"
    ;;
  *)
    echo "usage: $0 pack <package-dir> <archive> | deploy <archive> <sha256> <wrangler-version> [args...]" >&2
    exit 2
    ;;
esac
