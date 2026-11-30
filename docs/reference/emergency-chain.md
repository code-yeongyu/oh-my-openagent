# Emergency chain: senpi -> omo -> desktop

`bun script/emergency.ts` runs the release steps of a cross-product hotfix in dependency order, with the
operator's `gh` session, and reads each one back before the next starts. Every step's result goes into a
state file (`--state`, default `emergency-state.json`), so a stopped run resumes with `--from <step>`; every
wait is bounded (`--wait-min`), and a stop names the step to resume from. `--dry-run` prints every dispatch
and changes nothing. Each step comments on the incident issue.

```sh
bun script/emergency.ts --incident <issue URL> --reason "<what is broken>" \
  --senpi-sha <fix commit on senpi main> [--senpi-receipt <ci-basis receipt id>] --desktop-version <X.Y.Z>
```

| Step | What it does | Read-back |
| --- | --- | --- |
| `queue` | cancels queued runs of `scratch-*`, `diag-*`, `tmp-*` workflows on senpi and omo; never a release or publish run | the cancelled run list |
| `senpi` | dispatches `publish-npm.yml` on `main`: today `sha` with `ci_basis_receipt` (or `force_tests`); the hotfix inputs (`hotfix_base`, `hotfix_prs`, `hold_latest`) when the workflow declares them and `--senpi-prs` is given | the new version on the registry and its release tag's commit |
| `omo-pin` | uses `publish.yml`'s `emergency_pin_senpi` input when declared; otherwise waits for `dev` to pin that senpi version (the pin pull request; EQ.omo needs only the `runtime-build.json` line its freshness test prints) | the `dev` commit that pins it |
| `omo` | dispatches `publish.yml` on `dev`: `source_sha` of that commit, or the emergency inputs | `omo-ai` on the registry and its tag |
| `desktop-pin` | in a fresh omo-desktop-app clone, `node scripts/emergency-release.ts pin --senpi <release commit> --omo <tag>` | the pin pull request and its head |
| `desktop` | waits for that pull request to merge, then `emergency-release.ts release --version <X.Y.Z> --sha <merge commit> --wait` | the release run and the stable feed version |

Each step uses the inputs its workflow has when the chain runs and records which route it took. The
chain never edits a workflow and never merges a pull request: merging the omo and desktop pin pull
requests stays with the people who own them, and the chain waits for the merge it needs.
