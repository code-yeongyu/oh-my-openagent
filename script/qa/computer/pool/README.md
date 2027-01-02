# Live QA pool

The Windows set runs on hosted runners, see [Windows](#windows). Everything before it is about macOS.

The per-PR live macOS tier cannot run on GitHub-hosted runners: the hosted-runner probe
(`crates/omo-computer-backend-macos/probes/hosted-macos-live.tsv`) measured that a pid-routed click does
not reach the target on macOS 15 or 26, so `HOSTED_MACOS_LIVE=no`. The tier runs instead on owned macOS
guests: one clone per macOS major per run, on a Mac compute host the lead places. Nothing is rented.

## What a run does

1. `bun script/qa/computer/pool/macos-vm.ts --up <15|26> --run-id <id>` clones the recorded base image
   of that major into a guest named `omo-cu-macos<major>-<id>` and starts it headless with clipboard bridging off
   (`run --no-graphics --no-clipboard`), printing `console host <user|none>: headless no-clipboard guest` first. The guest
   registers itself as an ephemeral runner with the labels `computer-live-macos` and `macos-<major>`. `--up` waits up
   to 120 s for the hypervisor to list the guest as running; a guest that never runs is deleted and `--up`
   exits 1.
2. The job on that runner builds the engine and its helper bundle with a run-local ad-hoc identity, grants
   it inside the guest, starts the fixture apps and runs the live scenario set. Each scenario prints one
   line (`script/qa/computer/pool/live-set.ts`):

   ```text
   SCENARIO <name> route=<synthetic-user|virtual-hid|none> PASS oracle=<independent oracle> refusal=<refusal leg> durationMs=<measured>
   SCENARIO <name> route=<...> FAIL <what the oracle saw> durationMs=<measured>
   SCENARIO <name> route=<...> BLOCKED reason=<why it cannot run here> durationMs=<measured>
   ```

   then one summary line, `SET macos pass=<n> fail=<n> blocked=<n> degraded=<n>[ reason=<reasons>] hostLoad=<max leg load> cores=<n> p99Ms=<n>`.
   Each scenario carries the host's 1-minute load sampled while it ran; a pass whose load exceeds the core count, or
   whose load is missing or not a number, reads `DEGRADED` on its line and counts in `degraded=`, never in `pass=`.
   `hostLoad=` is the highest load read for any leg (a leg whose load could not be read is degraded and left out of it). `p99Ms` is the nearest-rank p99 of the `durationMs` of the legs
   that ran (blocked legs are left out; the slowest one at today's set size). A set with a failure, or with no scenario at all, exits 1; a set where nothing passed (every scenario
   blocked) exits 3, and so does a set whose passes are all degraded, so a job never shows green while nothing green
   ran. Before the macOS backend exists every scenario reads `BLOCKED reason=backend_not_built`, which is the honest
   starting state.
3. `bun script/qa/computer/pool/macos-vm.ts --down <15|26> --run-id <id>` always runs after the job and
   deletes the guest.

The physical stop-chord legs use the hypervisor's virtual keyboard (`route=virtual-hid`): the probe showed
the hosted runner's second-process keystroke is untagged, but that route is never the physical chord.

## Teardown receipts

`--down` prints two measured lines, in this order:

```text
procs <n>
guest DELETED omo-cu-macos<major>-<id>
```

`procs` counts the `--up` hold and the hypervisor's `clone` and `run` processes still serving that guest; a count that cannot be read
prints `procs UNREAD`. Any count other than 0, `procs UNREAD`, or `guest NOT DELETED <name> (<reason>)`
makes the teardown exit 1. A failed guest list during the delete still prints the `NOT DELETED` line with
the list error as its reason.

`--sweep` deletes stopped guests this pool minted (names matching `omo-cu-<...>`) that no hypervisor process
serves. It keeps a guest that is running, one with a live `clone` or `run` process or the `omo-pool-up-hold <name>`
process an `--up` holds from before its clone until its wait ends (so the gap between the clone exiting and the run
starting is covered), and one whose process count cannot be read, printing
`guest KEPT <name> (<reason>)` for each. It never touches a guest whose name it did not mint, including the base
images. The last line is `sweep: <n> deleted, <n> not deleted, <n> kept`, counted from the receipts above it; any
`NOT DELETED` makes the sweep exit 1.

## Pool host

| variable | meaning |
| --- | --- |
| `POOL_HYPERVISOR` | the hypervisor command: `clone <base> <name>`, `run --no-graphics --no-clipboard <name>`, `list --format json`, `stop <name>`, `delete <name>` |
| `POOL_BASE_IMAGE_15`, `POOL_BASE_IMAGE_26` | the recorded base image of each major |

`macos-vm.ts` refuses, with the reason and exit 2, on a host that is not Apple-silicon macOS, has no hypervisor
command, or has no base image for the major. A host with a logged-in console user may run the pool (R-S4-1), only
under the ruling's conditions: the guest is started headless with `--no-graphics --no-clipboard`, the run has zero
host-input legs (no events into the host session, no GUI app launched in the console session), and the SET line
records the highest leg load, the core count and the set's p99; a leg run while the host load exceeds the core count
is reported `DEGRADED`, never `PASS`. Zero host-input legs holds by construction, not by a check: every leg runs on
the runner inside the guest, and no route targets the host. The verdicts in `live-set.ts` take each leg's load and the
core count as values; the scenario runner that samples them on the pool host for each leg lands with part 2 of this
row.

The first setup of a base image is a hands-on step, done once per major by a person at that Mac: sign in,
then allow Accessibility and Screen Recording for the QA identity. Every later guest is a headless clone.

## Status

Part 1 of this row: the pool tooling, its receipts and its tests. Every job that targets the
`computer-live-macos` label is a recorded drop for now: the hosted-runner probe measured that a
pid-routed click does not reach its target on hosted macOS 15 or 26 (`HOSTED_MACOS_LIVE=no`), and no
owned Mac or macOS guest exists to run the tier on. Those jobs, and the live scenario set they run, land in
part 2 once a machine exists and the cu-v3 driver rows land. The row stays open until every acceptance
line passes.

## Hosted macOS live legs

`gh workflow run computer-live-macos-legs.yml --ref <branch>` runs every macOS leg on `macos-15` and `macos-26`.
`macos-legs.ts` builds the engine and fixtures, then runs the commands of `macos-live-set.ts` one at a time. The
sentinel's self-test is first. The run stops at a failed self-test, at the first moment the login session does not hold
the console, and at a command that is still running at its limit. Only that command is cut, not what it started. Its record holds
the command line, the `SET` line ends in `cut=<command>`, and every leg after it says that the cut kept it from running. The `live-set` job counts the records with
`script/qa/computer/macos.ts --legs <records> --sha <commit>` and prints one `SET` line per image.

- **Owed legs.** A leg this commit or the runner cannot carry is `OWED` with its reason. Where the engine must refuse it,
  the leg fails unless exactly that refusal was seen and nothing reached the fixture. Counting it as a pass refuses the
  set. When a leg becomes possible its refusal is no longer seen, so the leg fails until it gets a real judge.
- **One engine.** Every engine leg drives one debug build of this checkout, laid out as it ships with its helpers. The
  legs `background-open` and `input-guard` run example programs of the macOS crate instead, and nothing here is signed. A
  leg that sends input launches the engine with a consent file, written
  by the host's own writer (`packages/omo-senpi/src/components/computer-use/consent-file.ts`). `shipped-engine-input` also
  clicks without a file and after a withdrawal, and both have to be refused.
- **Leases** end at the user's first key, so their legs are recorded with an idle user. The front application, the times
  and the lease evidence come from the sentinel's recorder, not from the engine.

## Windows

`gh workflow run computer-live-windows-lease.yml -f run_live_set=true` runs every Windows leg on `windows-latest` and
`windows-11-arm`. Each leg goes through `windows-live-leg.sh`, which keeps its transcript, duration, runner image,
commit and load. The `live-set` job counts them with `script/qa/computer/windows.ts --legs <records> --sha <commit>`
and prints one line per leg and one `SET windows/<x64|arm64> pass= fail= blocked= degraded= owed= ...` line per runner.

- `WINDOWS_LEGS` in `windows-live-set.ts` names the legs, the job that records each and its test.
- `lock`, `disconnect` and `secure-desktop` are `OWED` with a reason on both runners, and `mixed-dpi` is on ARM64.
  Counting one of them as anything else, or a carried leg as owed or blocked, prints `REFUSED` and no SET line.
- A carried leg fails when it left no record, ran on another commit or processor, or printed an `UNMEASURED` row.
- The ARM64 image starts under a first sign-in screen, and Start can open after it. `clear-first-sign-in.ps1` is the one
  way past them: a row calls it when something is in the way of its window. It closes only the sign-in, search and start
  hosts and prints a `LEG front` row for each; a row still behind any other window is `UNMEASURED` with its name.
- `lease-cells` prints one `CELL` row per conformance cell with its lease evidence, and the conformance report judges
  it. No recorder watches Windows yet, so the disturbance signals during a lease read `not_observed`.
- Windows has no load average. The load is the busy cores plus the threads waiting for one, averaged over the leg.
