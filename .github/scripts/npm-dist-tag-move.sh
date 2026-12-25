#!/usr/bin/env bash
# Moves one npm dist-tag of every omo package to an already published version (npm-dist-tag-rollback.yml).
#
# Inputs (environment): VERSION, DIST_TAG, CONFIRM, REASON, INCIDENT, MOVE_BETA, INSTALLER_CHANNEL, SKIP_OMO_AI (leave
# every omo-ai tag alone, #17310), DRY_RUN, ACTOR, TRIGGERING_ACTOR, REPOSITORY, REF, NODE_AUTH_TOKEN (moves only),
# READBACK_DELAYS (seconds, default "0 10 20 30 60").
#
# Order of work: validate and admit, then check that every package is published at the target version, then move,
# then read every moved tag back. Nothing moves until every check passed, and every refusal says what to change.
# Moving `latest` additionally needs confirm == version, a reason, a dispatch on dev, and an admin or maintain role for
# both the actor and the triggering actor. With move_beta, omo-ai `beta` follows when it pointed at the same version as
# `latest`, so beta users leave the bad build too (publish.yml keeps beta never older than latest).
set -euo pipefail

: "${VERSION:=}" "${DIST_TAG:=}" "${CONFIRM:=}" "${REASON:=}" "${INCIDENT:=}" "${MOVE_BETA:=true}"
: "${INSTALLER_CHANNEL:=true}" "${SKIP_OMO_AI:=false}" "${DRY_RUN:=false}" "${ACTOR:=}" "${TRIGGERING_ACTOR:=}"
: "${REPOSITORY:=code-yeongyu/oh-my-openagent}" "${REF:=}" "${READBACK_DELAYS:=0 10 20 30 60}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
OUTPUT="${GITHUB_OUTPUT:-/dev/null}"

PLATFORMS=(darwin-arm64 darwin-x64 darwin-x64-baseline linux-x64 linux-x64-baseline linux-arm64 linux-x64-musl linux-x64-musl-baseline linux-arm64-musl windows-x64 windows-x64-baseline windows-arm64)

# One row per package and tag: "<package> <version> <tag> <before> <state>"; state is planned, unchanged, moved, ok.
ROWS=()
FAILURE=""
NEXT=""
PHASE="validate"

row_field() { local -a parts; read -r -a parts <<< "$1"; printf '%s' "${parts[$2]}"; }

write_summary() {
  local status="$1"
  {
    echo "## npm dist-tag move: \`${DIST_TAG:-?}\` -> \`${VERSION:-?}\`"
    echo
    echo "| Field | Value |"
    echo "| --- | --- |"
    echo "| Result | \`${status}\` |"
    echo "| Dry run | \`${DRY_RUN}\` |"
    echo "| Actor | \`${ACTOR:-unknown}\` (triggered by \`${TRIGGERING_ACTOR:-unknown}\`) |"
    echo "| Reason | ${REASON:-none given} |"
    echo "| Incident | ${INCIDENT:-none given} |"
    [ -z "$FAILURE" ] || echo "| Failure | ${FAILURE//|/\\|} |"
    if [ "${#ROWS[@]}" -gt 0 ]; then
      echo
      echo "| Package | Tag | Before | Target | State |"
      echo "| --- | --- | --- | --- | --- |"
      local row
      for row in "${ROWS[@]}"; do
        echo "| \`$(row_field "$row" 0)\` | \`$(row_field "$row" 2)\` | \`$(row_field "$row" 3)\` | \`$(row_field "$row" 1)\` | $(row_field "$row" 4) |"
      done
    fi
    [ -z "$NEXT" ] || { echo; echo "**Next:** $NEXT"; }
  } >> "$SUMMARY"
}

trap 'status=$?; if [ "$status" = 0 ]; then write_summary success; else write_summary "failed in ${PHASE}"; fi' EXIT

refuse() {
  FAILURE="$1"
  NEXT="${2:-Fix the input named above and dispatch again; nothing was moved.}"
  echo "::error::$FAILURE"
  echo "Next: $NEXT"
  exit 1
}

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$ ]] ||
  refuse "version must be an exact published version such as 5.1.87, got '${VERSION}'."
[[ "$DIST_TAG" =~ ^[a-z][a-z0-9-]*$ ]] || refuse "dist_tag must be a lowercase npm tag such as latest or beta, got '${DIST_TAG}'."

if [ "$DIST_TAG" = "latest" ]; then
  [[ "$VERSION" != *-* ]] || refuse "latest only ever holds a stable X.Y.Z release; ${VERSION} is a prerelease, so move dist_tag=beta instead."
  [ "$CONFIRM" = "$VERSION" ] || refuse "moving latest needs confirm=${VERSION} (repeat the version exactly); got confirm='${CONFIRM}'."
  [ -n "${REASON//[[:space:]]/}" ] || refuse "moving latest needs a reason (what is broken in the current latest, or the owner's order)."
  [ "$REF" = "refs/heads/dev" ] || refuse "moving latest runs only from the workflow on dev; this run is on '${REF}'. Dispatch it with --ref dev."
  for login in "$ACTOR" "$TRIGGERING_ACTOR"; do
    [[ "$login" =~ ^[A-Za-z0-9-]+$ ]] || refuse "actor '${login}' is not a GitHub user login, so its repository role cannot be checked."
    role="$(gh api "repos/${REPOSITORY}/collaborators/${login}/permission" --jq '.role_name')" ||
      refuse "could not read the repository role of ${login}." "Re-run the job; if it keeps failing, check the GitHub API status."
    [ "$role" = "admin" ] || [ "$role" = "maintain" ] ||
      refuse "${login} has repository role '${role}'; only admin or maintain may move latest." "Ask a repository admin or maintainer to dispatch it."
  done
fi

PHASE="plan"
OMO_AI_VERSION="${VERSION/-/-0.}"
published() { [ "$(npm view "$1@$2" version --prefer-online 2>/dev/null || true)" = "$2" ]; }
current_tag() { npm view "$1" "dist-tags.$2" --prefer-online 2>/dev/null || true; }

# "<package> <version> required|optional"; the payload and its platform packages come first and omo-ai last, so the tag
# never points at a wrapper whose pinned payload sits on another version while the move is in progress.
CANDIDATES=("oh-my-opencode $VERSION required")
for plat in "${PLATFORMS[@]}"; do
  CANDIDATES+=("oh-my-opencode-$plat $VERSION required")
  # Releases before the thin wrapper also published oh-my-openagent-<platform>; later ones do not.
  CANDIDATES+=("oh-my-openagent-$plat $VERSION optional")
done
# lazycodex-ai is published only by releases that ship the LazyCodex alias.
CANDIDATES+=("oh-my-openagent $VERSION required" "lazycodex-ai $VERSION optional")
[ "$SKIP_OMO_AI" = "true" ] || CANDIDATES+=("omo-ai $OMO_AI_VERSION required")

missing=()
for candidate in "${CANDIDATES[@]}"; do
  read -r pkg ver need <<< "$candidate"
  if ! published "$pkg" "$ver"; then
    if [ "$need" = required ]; then missing+=("$pkg@$ver"); else echo "skip $pkg: $ver is not published"; fi
    continue
  fi
  before="$(current_tag "$pkg" "$DIST_TAG")"
  state=planned
  [ "$before" != "$ver" ] || state=unchanged
  ROWS+=("$pkg $ver $DIST_TAG ${before:-none} $state")
done
[ "${#missing[@]}" = 0 ] || refuse "not published at the target version: ${missing[*]}." \
  "Pick a version every package published (npm view omo-ai versions --json, then npm view oh-my-opencode@<version> version)."

if [ "$DIST_TAG" = "latest" ] && [ "$MOVE_BETA" = "true" ] && [ "$SKIP_OMO_AI" != "true" ]; then
  omo_latest="$(current_tag omo-ai latest)"
  omo_beta="$(current_tag omo-ai beta)"
  if [ -n "$omo_beta" ] && [ "$omo_beta" = "$omo_latest" ] && [ "$omo_beta" != "$OMO_AI_VERSION" ]; then
    ROWS+=("omo-ai $OMO_AI_VERSION beta $omo_beta planned")
  else
    echo "omo-ai beta stays at ${omo_beta:-none}: it does not equal latest (${omo_latest:-none}) or already holds ${OMO_AI_VERSION}."
  fi
fi

for row in "${ROWS[@]}"; do echo "plan: $(row_field "$row" 0) $(row_field "$row" 2): $(row_field "$row" 3) -> $(row_field "$row" 1) ($(row_field "$row" 4))"; done

# Installer channels follow the npm tags they mirror; only latest and beta exist.
channels=()
if [ "$INSTALLER_CHANNEL" = "true" ]; then
  for row in "${ROWS[@]}"; do
    tag="$(row_field "$row" 2)"
    if [ "$(row_field "$row" 0)" = "omo-ai" ] && { [ "$tag" = latest ] || [ "$tag" = beta ]; }; then channels+=("\"$tag\""); fi
  done
fi
installer_channels="[]"
[ "${#channels[@]}" = 0 ] || installer_channels="[$(IFS=,; echo "${channels[*]}")]"

if [ "$DRY_RUN" = "true" ]; then
  NEXT="Dry run: nothing moved. Dispatch again with dry_run=false to apply this plan."
  echo "installer_channels=[]" >> "$OUTPUT"
  exit 0
fi

PHASE="move"
[ -n "${NODE_AUTH_TOKEN:-}" ] || refuse "the NODE_AUTH_TOKEN secret is empty, so no dist-tag can be written." \
  "Add an npm token with publish rights on the omo packages as the NODE_AUTH_TOKEN repository secret, then dispatch again."
for i in "${!ROWS[@]}"; do
  read -r pkg ver tag before state <<< "${ROWS[$i]}"
  [ "$state" = planned ] || continue
  if ! npm dist-tag add "$pkg@$ver" "$tag"; then
    refuse "npm dist-tag add $pkg@$ver $tag failed; the rows marked moved above it already point at $ver." \
      "Dispatch the same inputs again: every move is idempotent and rows already at the target are left alone."
  fi
  ROWS[$i]="$pkg $ver $tag $before moved"
done

# The registry serves a dist-tag write with lag, so pending rows are re-read with backoff for about two minutes.
PHASE="read-back"
pending=("${!ROWS[@]}")
for delay in $READBACK_DELAYS; do
  [ "${#pending[@]}" -gt 0 ] || break
  sleep "$delay"
  still=()
  for i in "${pending[@]}"; do
    read -r pkg ver tag before state <<< "${ROWS[$i]}"
    got="$(current_tag "$pkg" "$tag")"
    if [ "$got" = "$ver" ]; then
      [ "$state" = unchanged ] || ROWS[$i]="$pkg $ver $tag $before ok"
      echo "read back: $pkg $tag -> $got"
    else
      still+=("$i")
    fi
  done
  pending=("${still[@]+"${still[@]}"}")
done
if [ "${#pending[@]}" -gt 0 ]; then
  bad=()
  for i in "${pending[@]}"; do
    read -r pkg ver tag _ <<< "${ROWS[$i]}"
    bad+=("$pkg $tag=$(current_tag "$pkg" "$tag" || true) (want $ver)")
  done
  refuse "the registry does not read back the move for: ${bad[*]}." \
    "Wait a few minutes and run: npm view <package> dist-tags --json. If it still differs, dispatch the same inputs again."
fi

echo "installer_channels=$installer_channels" >> "$OUTPUT"
NEXT="npm now serves ${VERSION} on ${DIST_TAG}. Installs and updates stop taking the old version, but copies that already updated keep it: ship a fixed release next. To undo, dispatch again with the previous version from the Before column."
[ "$installer_channels" = "[]" ] || NEXT="$NEXT The installer-channel job moves get.omo.dev ${installer_channels} next."
