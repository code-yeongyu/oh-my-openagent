#!/usr/bin/env bash

# Sourced by publish.yml's npm publish steps: release_npm_publish <npm publish arguments>, run in the package directory.
# A Sigstore transparency-log failure (TLOG_CREATE_ENTRY_ERROR, e.g. "(500) unexpected result from transparency log")
# is the registry's signing service failing, not the package: 5.1.106's child failed on it three times in a row
# (run 48747608358). It is retried with a fresh provenance signature (a 5xx, or the 409 of a re-sent entry), after
# the delays in RELEASE_NPM_PUBLISH_RETRY_DELAYS (seconds, default "15 45 120": four tries over about three
# minutes). Nothing is ever published without provenance. Every other error fails at once. A version the registry
# already serves counts as published, so a retry after a write that landed is not a second publish.

release_npm_on_registry() {
  local name=${upload_name:-} version=${upload_version:-}
  [ -n "$name" ] || name="$(node -p "require('./package.json').name")"
  [ -n "$version" ] || version="$(node -p "require('./package.json').version")"
  [ "$(npm view "${name}@${version}" version --prefer-online 2>/dev/null)" = "$version" ]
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

# The producer checks the actual packed package, including npm's choice of workspace and version.
release_pack() {
  local dest="$RUNNER_TEMP/npm-upload" file="$1-$2.tgz"
  mkdir -p "$dest"
  npm pack --ignore-scripts --workspaces=false --pack-destination "$dest"
  tar -xOf "$dest/$file" package/package.json | node -e '
    const pkg = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if (pkg.name !== process.argv[1] || pkg.version !== process.argv[2]) throw Error("Unexpected package identity")
  ' "$1" "$2"
}

# Including the pinned helper gives even an all-published rerun a nonempty manifest.
release_checksums() (
  export LC_ALL=C
  shopt -s nullglob
  sha256sum release-npm-publish.sh *.tgz
)

release_manifest() (
  mkdir -p "$RUNNER_TEMP/npm-upload"
  cp "${BASH_SOURCE[0]}" "$RUNNER_TEMP/npm-upload/release-npm-publish.sh"
  cd "$RUNNER_TEMP/npm-upload"
  release_checksums > SHA256SUMS
  printf '%smanifest=' "${1:-}" >> "$GITHUB_OUTPUT"
  base64 < SHA256SUMS | tr -d '\n' >> "$GITHUB_OUTPUT"
  echo >> "$GITHUB_OUTPUT"
)

# Construct an ordered allowlist from dispatch metadata, never from filenames in the artifact.
release_packages() {
  local platform
  case "$UPLOAD_GROUP" in
    main)
      if [ "$LAZYCODEX_ONLY" != true ]; then echo oh-my-opencode; fi
      if [ "$PUBLISH_LAZYCODEX" = true ]; then echo lazycodex-ai; fi
      if [ "$LAZYCODEX_ONLY" != true ] && [ "$SKIP_OMO_AI" != true ]; then echo omo-ai; fi ;;
    wrapper) echo oh-my-openagent ;;
    platform)
      for platform in darwin-arm64 darwin-x64 darwin-x64-baseline linux-x64 linux-x64-baseline linux-arm64 \
        linux-x64-musl linux-x64-musl-baseline linux-arm64-musl windows-x64 windows-x64-baseline windows-arm64; do
        echo "oh-my-opencode-$platform"
      done ;;
    *) return 1 ;;
  esac
}

release_transfer() (
  set -euo pipefail
  cd upload
  local names upload_name upload_version tag file count=0
  names=$(release_packages)
  printf '%s' "${MANIFEST:?Missing checksum output}" | base64 -d | cmp - SHA256SUMS
  release_checksums | cmp - SHA256SUMS
  shopt -s nullglob dotglob
  local files=(*)
  for file in "${files[@]}"; do
    [[ -f "$file" && ! -L "$file" ]] || exit 1
  done
  local pending=()
  for upload_name in $names; do
    upload_version=$VERSION
    tag=${DIST_TAG:-latest}
    if [ "$upload_name" = omo-ai ]; then
      upload_version=$OMO_AI_VERSION
      tag=$OMO_AI_DIST_TAG
    fi
    [[ "$tag" =~ ^[a-z][a-z0-9-]*$ && "$upload_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || exit 1
    file="$upload_name-$upload_version.tgz"
    if [ -f "$file" ]; then
      pending+=("$upload_name $upload_version $tag")
      count=$((count + 1))
    fi
  done
  if [ "${#files[@]}" -ne $((count + 2)) ]; then
    echo "::error::Unexpected files in $UPLOAD_GROUP artifact"
    exit 1
  fi
  echo "Verified $count package(s) in $UPLOAD_GROUP"
  [ "$1" = publish ] || exit 0
  [ "$count" -gt 0 ] || exit 0
  export NPM_CONFIG_PROVENANCE=true
  node -e 'const [major,minor,patch]=process.argv[1].split(".").map(Number)
    if (!(major>11 || (major===11 && (minor>5 || (minor===5 && patch>=1))))) throw Error("npm trusted publishing requires npm >=11.5.1")' "$(npm --version)"
  local item
  for item in "${pending[@]}"; do
    read -r upload_name upload_version tag <<< "$item"
    # A failed-job rerun can reuse an artifact packed before the first partial upload.
    if release_npm_on_registry; then
      echo "$upload_name@$upload_version already published"
      continue
    fi
    release_npm_publish --ignore-scripts --access public --provenance --tag "$tag" "./$upload_name-$upload_version.tgz"
  done
)

release_verify() { release_transfer verify; }
release_upload() { release_transfer publish; }
