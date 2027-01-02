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
  if [ "$1" = --packed ]; then
    local upload_name=$2 upload_version=$3 tag=$4
    # Dispatch flags define the expected batch, including versions published on a prior attempt.
    if [ "$UPLOAD_GROUP" = main ]; then
      case "$upload_name" in
        oh-my-opencode) if [ "$LAZYCODEX_ONLY" = true ]; then return 0; fi ;;
        lazycodex-ai) if [ "$PUBLISH_LAZYCODEX" != true ]; then return 0; fi ;;
        omo-ai) if [ "$SKIP_OMO_AI" = true ] || [ "$LAZYCODEX_ONLY" = true ]; then return 0; fi ;;
      esac
    fi
    set -- --ignore-scripts --access public --provenance --tag "$tag" "./$upload_name-$upload_version.tgz"
  fi
  local delays="${RELEASE_NPM_PUBLISH_RETRY_DELAYS-15 45 120}" log status=1 delay tries=0 tlog=false
  log="$(mktemp)"
  for delay in 0 $delays; do
    if [ "$delay" != 0 ]; then
      echo "::warning::The Sigstore transparency log refused the provenance entry; publishing again in ${delay}s"
      sleep "$delay"
    fi
    if [ -n "${upload_name:-}" ]; then
      local code
      code=$(curl -sS --max-time 30 -H 'Cache-Control: no-cache, no-store' -o "$log" -w '%{http_code}' \
        "https://registry.npmjs.org/$upload_name/$upload_version") || code=000
      case "$code" in
        200)
          if [ ! -f "./$upload_name-$upload_version.tgz" ]; then
            # Retain the exact registry record for the independent hosted readback.
            node -e '
              const pkg = JSON.parse(require("node:fs").readFileSync(0,"utf8"))
              const integrity = pkg.dist?.integrity
              if (pkg.name !== process.argv[1] || pkg.version !== process.argv[2] || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
                throw Error("Missing published version or integrity")
              console.log(JSON.stringify({name:pkg.name, version:pkg.version, integrity}))
            ' "$upload_name" "$upload_version" < "$log" >> "$RELEASE_RECORDS" || { rm -f "$log"; return 1; }
          fi
          echo "$upload_name@$upload_version already published"; rm -f "$log"; return 0 ;;
        404)
          if [ ! -f "./$upload_name-$upload_version.tgz" ]; then
            echo "::error::Missing tarball for $upload_name@$upload_version"
            rm -f "$log"
            return 42
          fi ;;
        *) echo "::error::Registry lookup failed for $upload_name@$upload_version (HTTP $code)"; rm -f "$log"; return 1 ;;
      esac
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
    # npm took this version earlier and doesn't serve it (v5.1.214). It can't be sent again, and nothing may go on before npm
    # serves it: only then does a re-run find it published.
    if [ -n "${upload_name:-}" ] && grep -qF "Cannot publish over previously staged version \"$upload_version\"" "$log"; then
      echo "::error::npm holds $upload_name@$upload_version and doesn't serve it. Uploading again won't help. An owner may have to approve it under \"Staged Packages\" on npmjs.com; re-run the failed jobs once https://registry.npmjs.org/$upload_name/$upload_version answers."
      break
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
  release_identity "$dest/$file" "$1" "$2"
}

release_identity() {
  tar -xOf "$1" package/package.json | node -e '
    const pkg = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if ("publishConfig" in pkg && (!pkg.publishConfig || typeof pkg.publishConfig !== "object" ||
        Array.isArray(pkg.publishConfig) || Object.keys(pkg.publishConfig).some(key => key !== "access")))
      throw Error("Unexpected publishConfig")
    if (pkg.name !== process.argv[1] || pkg.version !== process.argv[2]) throw Error("Unexpected package identity")
  ' "$2" "$3"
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

release_verify() (
  set -euo pipefail
  local strict=false
  [ "${1:-}" = "--all" ] && strict=true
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
      release_identity "$file" "$upload_name" "$upload_version"
      count=$((count + 1))
    elif [ "$strict" = true ]; then
      echo "::error::Missing package $upload_name@$upload_version in $UPLOAD_GROUP artifact"
      exit 1
    else
      local code
      code=$(curl -sS --max-time 30 -H 'Cache-Control: no-cache, no-store' -o /dev/null -w '%{http_code}' \
        "https://registry.npmjs.org/$upload_name/$upload_version") || code=000
      if [ "$code" != 200 ]; then
        echo "::error::Missing package $upload_name@$upload_version in $UPLOAD_GROUP artifact (HTTP $code)"
        exit 1
      fi
    fi
  done
  if [ "${#files[@]}" -ne $((count + 2)) ]; then
    echo "::error::Unexpected files in $UPLOAD_GROUP artifact"
    exit 1
  fi
  echo "Verified $count package(s) in $UPLOAD_GROUP"
)

# Complete verification for the entire batch before handing any tarball to npm.
release_prepare_upload() {
  release_verify
  cd upload
  RELEASE_RECORDS=$(mktemp)
  node -e '
    const fs = require("node:fs")
    const { createHash } = require("node:crypto")
    for (const file of fs.readdirSync(".").filter(f => f.endsWith(".tgz"))) {
      const [, name, version] = /^(.+?)-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\.tgz$/.exec(file)
      const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(file)).digest("base64")
      console.log(JSON.stringify({name, version, integrity}))
    }
  ' > "$RELEASE_RECORDS"
  export NPM_CONFIG_PROVENANCE=true
  node -e 'const [major,minor,patch]=process.argv[1].split(".").map(Number)
    if (!(major>11 || (major===11 && (minor>5 || (minor===5 && patch>=1))))) throw Error("npm trusted publishing requires npm >=11.5.1")' "$(npm --version)"
}

release_finish_upload() {
  node -e '
    const records = require("node:fs").readFileSync(0,"utf8").trim().split("\n").map(line => JSON.parse(line))
    if (!records.length) throw Error("Empty release batch")
    console.log("integrity=" + JSON.stringify(records))
  ' < "$RELEASE_RECORDS" >> "$GITHUB_OUTPUT"
  rm -f "$RELEASE_RECORDS"
}

# After propagation, retry missing records within the hosted job budget. A rerun only reads.
release_readback() {
  local group names expected=""
  for group in ${READBACK_GROUPS:?Missing expected package groups}; do
    names=$(UPLOAD_GROUP=$group release_packages) || return 1
    expected="$expected $names"
  done
  EXPECTED_PACKAGES="$expected" node --input-type=module -e '
    const batches = [process.env.MAIN_INTEGRITY, process.env.WRAPPER_INTEGRITY, process.env.PLATFORM_INTEGRITY]
    const entries = batches.flatMap(batch => {
      const records = JSON.parse(batch)
      if (!Array.isArray(records)) throw Error("Missing integrity records")
      return records
    })
    const expected = process.env.EXPECTED_PACKAGES.trim().split(/\s+/).map(name => {
      const version = name === "omo-ai" ? process.env.OMO_AI_VERSION : process.env.VERSION
      if (!name || !version) throw Error("Missing expected release identity")
      return name + "@" + version
    })
    const actual = entries.map(record => record.name + "@" + record.version)
    if (JSON.stringify(expected.sort()) !== JSON.stringify(actual.sort())) throw Error("Incomplete release integrity records")
    await Promise.all(entries.map(async ({ name, version, integrity }) => {
      const spec = name + "@" + version
      const url = "https://registry.npmjs.org/" + encodeURIComponent(name) + "/" + encodeURIComponent(version)
      if (!integrity?.startsWith("sha512-")) throw Error(spec + " missing packed integrity")
      const deadline = Date.now() + 180000
      let reason = "missing version or integrity"
      while (Date.now() < deadline) {
        let pkg
        try {
          const response = await fetch(url + "?readback=" + crypto.randomUUID(), {
            headers: { "Cache-Control": "no-cache, no-store" },
            cache: "no-store", redirect: "error",
            signal: AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now())))
          })
          if (response.ok) pkg = await response.json()
          reason = response.ok ? "missing version or integrity" : "HTTP " + response.status
        } catch (error) {
          reason = error.message
        }
        if (pkg?.name === name && pkg.version === version && pkg.dist?.integrity) {
          if (pkg.dist.integrity !== integrity) throw Error(spec + " registry integrity mismatch")
          console.log(spec + " integrity verified")
          return
        }
        const remaining = deadline - Date.now()
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(15000, remaining)))
      }
      throw Error(spec + " registry readback timed out: " + reason + ". Rerun the failed verification job.")
    }))
  '
}
