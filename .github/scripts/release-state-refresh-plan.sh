#!/usr/bin/env bash
# Plans the refresh of open release-state landing PRs (#16744). Every bundle-regenerating merge on dev makes a landing
# PR conflict in the generated files the stamp rewrote, so its armed auto-merge never fires. A landing whose head no
# longer merges into the base is regenerated on the new base by the landing step itself (publish.yml land-release-state).
#
# usage: release-state-refresh-plan.sh <base-ref> [<landing-branch>...]
# One line per branch on stdout:
#   refresh <branch> <head> <stamp> <version> <native-version>
#   skip <branch> <reason>
# The landing head's second parent is the published stamp; the versions are read from the stamp, the single record of
# what was published, so a refresh can never land another release's versions.
set -euo pipefail

base_ref="${1:?usage: release-state-refresh-plan.sh <base-ref> [<landing-branch>...]}"
shift
base="$(git rev-parse --verify "${base_ref}^{commit}")"

version_at() {
  git show "$1:$2" | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).version??""))'
}

for branch in "$@"; do
  if ! [[ "$branch" =~ ^release/v([^/]+)-source-state$ ]]; then
    echo "skip ${branch} not-a-landing-branch"
    continue
  fi
  branch_version="${BASH_REMATCH[1]}"
  head="$(git rev-parse --verify "refs/remotes/origin/${branch}^{commit}")"
  if git merge-tree --write-tree --no-messages "$base" "$head" > /dev/null 2>&1; then
    echo "skip ${branch} merges-cleanly"
    continue
  fi
  if ! stamp="$(git rev-parse -q --verify "${head}^2")"; then
    echo "skip ${branch} head-is-not-a-landing-merge"
    continue
  fi
  version="$(version_at "$stamp" package.json)"
  native="$(version_at "$stamp" packages/omo-native/package.json)"
  if [ "$version" != "$branch_version" ] || [ -z "$native" ]; then
    echo "skip ${branch} stamp-version-mismatch"
    continue
  fi
  echo "refresh ${branch} ${head} ${stamp} ${version} ${native}"
done
