#!/usr/bin/env bash
# Moves a built Cloudflare Worker from the build job (InstaBox, no key) to the deploy job (GitHub-hosted, the key)
# by name and sha256 (#16412). The build job bundles the Worker with wrangler; the deploy job installs nothing from
# the repository, verifies the archive and uploads that exact bundle with `--no-bundle`. A build output may name files
# by the build machine's absolute path (OpenNext does), so the deploy job never re-bundles.
#
#   pack   <package-dir> <archive> [wrangler deploy args...]
#          run `wrangler deploy --dry-run --outdir` (no token) in the package, tar the package (no node_modules,
#          .next or .wrangler) plus the bundle, and print archive_sha256=... and wrangler_version=... for $GITHUB_OUTPUT
#   deploy <archive> <sha256> <wrangler-version> [wrangler deploy args...]
#          refuse a digest mismatch, unpack, then `wrangler deploy <bundle entry> --no-bundle <args>`
set -euo pipefail

BUNDLE_DIR=.omo-worker-bundle

cmd="${1:-}"
shift || true
case "$cmd" in
  pack)
    dir="$1" archive="$2"
    shift 2
    version="$(cd "$dir" && node -p "require('wrangler/package.json').version")"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "wrangler version not resolved: '$version'" >&2; exit 1; }
    stage="$(mktemp -d)"
    (cd "$dir" && bunx wrangler deploy --dry-run --outdir "$stage/$BUNDLE_DIR" "$@") >&2
    shopt -s nullglob
    entries=("$stage/$BUNDLE_DIR"/*.js "$stage/$BUNDLE_DIR"/*.mjs)
    if [ "${#entries[@]}" -ne 1 ]; then
      echo "expected one bundled entry in $BUNDLE_DIR, found ${#entries[@]}: ${entries[*]}" >&2
      exit 1
    fi
    basename "${entries[0]}" > "$stage/$BUNDLE_DIR/ENTRY"
    tar --exclude=./node_modules --exclude=./.next --exclude=./.wrangler --exclude="./$BUNDLE_DIR" \
      -czf "$archive" -C "$dir" . -C "$stage" "$BUNDLE_DIR"
    rm -rf "$stage"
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
    entry="$(cat "$BUNDLE_DIR/ENTRY")"
    [[ "$entry" =~ ^[A-Za-z0-9._-]+$ && -f "$BUNDLE_DIR/$entry" ]] || { echo "bad bundle entry: '$entry'" >&2; exit 1; }
    set +x
    bunx "wrangler@$version" deploy "$BUNDLE_DIR/$entry" --no-bundle "$@"
    ;;
  *)
    echo "usage: $0 pack <package-dir> <archive> [args...] | deploy <archive> <sha256> <wrangler-version> [args...]" >&2
    exit 2
    ;;
esac
