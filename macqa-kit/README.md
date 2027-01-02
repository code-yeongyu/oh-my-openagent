# macqa-kit: the real-Mac run of MAC-QA.md

One command per row, one record per attempt. A row that could not be judged is NOT RUN, never PASS. It has been rehearsed on GitHub's hosted Macs without a person; **no row has run on a physical Mac yet.**

## Before the slot

1. The disposable QA Mac needs Xcode's command line tools, rustup (it takes the version from `rust-toolchain.toml`), bun 1.5.0, Safari, Google Chrome.
2. Two clean checkouts: the final commit with the `mac-run` examples, and the baseline `49267e8d64`. In the first run `bun install --frozen-lockfile --ignore-scripts`.
3. Build both, about 20 to 40 minutes, outside the slot:

       zsh build.sh ~/qa/after ~/qa/bin-after ~/qa/before
       zsh build.sh ~/qa/before ~/qa/bin-before

4. For rows 1, 7-model and 10: `export MACQA_MODEL_DIR=<dir with models.json and auth.json> MACQA_PROVIDER=<name>`. Without them these rows are NOT RUN.

5. For row 0: `export MACQA_PACKAGE=<dir>`, a packaged omo of the same commit with `package.json` and `native/prebuilds/darwin-<arch>/`, its
   three files signed by the release. Without it row 0 is NOT RUN, and then **nothing in this run has shown that a release starts**.
   The row puts the engine into the user's own `~/.omo/engines`, where a release puts it.

## What a person has to grant

In System Settings, Privacy & Security, for the terminal that runs the kit, then quit and reopen that terminal:
**Accessibility**, **Input Monitoring**, **Screen Recording**. Log in at the console, unlock the screen, no password field in front.

## The slot

    export OMO_COMPUTER_QA_SESSION=1; H=$(hostname)
    bun kit.mjs preflight --host $H --bin ~/qa/bin-after
    bun kit.mjs run all   --host $H --bin ~/qa/bin-after --out ~/qa/results     # --no-person when nobody sits there
    bun kit.mjs bench before --host $H --bin ~/qa/bin-after --baseline ~/qa/bin-before --out ~/qa/results
    bun kit.mjs bench after  --host $H --bin ~/qa/bin-after --out ~/qa/results
    bun kit.mjs report --bin ~/qa/bin-after --out ~/qa/results

`run 8b` runs every variant of row 8b, `run 8b-hand` only that one. Hands off the keyboard and the mouse unless the bell rings and
`>>> PERSON NEEDED` says what to do; each such prompt has its limit, and a limit that passes makes the row NOT RUN.
Exit codes: 0 all passed, 1 something failed, 2 refused or not ready, 3 something was not run.

## Checked without a Mac

`MACQA_SOURCE=<source tree> bun test` runs the whole kit against stand-ins for every Mac program, also with an engine that types on, a
helper that stays and a browser field that gets another field's value; each of those has to fail its row.
Rows 6 and 8 need the drain limit and the click rule of the O8 branch: on `fdba719b88` itself they fail.

## Order and time

`bun kit.mjs plan` prints it. These are guesses: rows without a model and without a person about 22 min, by hand about 12 min, with a
model about 19 min, both benchmarks about 25 min with N = 10. If the slot is short: `preflight`, then 0 8d 8a 8b 8c 4 5 6 7 9 13 14 15 11 12.

| Needs | Rows |
|---|---|
| a physical keyboard | 5-hand, 6-hand, 7-hand, 13-hand |
| two extended displays, side by side or stacked, with readable Spaces | 13, 13-hand |
| write access to `~/Applications` for temporary test apps | 14 |
| an external display whose cable a person can pull | 15-hand |
| a real mouse | 8d-mouse, 8b-hand, 8c-hand |
| a Screen Sharing client | 8d-vnc |
| a model and its key | 1, 7-model, 10 |
| a signed package | 0 |
| the baseline tree at build time | 12 (its control), `bench before` |

Row 8b and 8c run with posted clicks only if row 8d found that macOS counts those as hardware. Otherwise only the hand rows prove them.

Row 13 takes about half a minute with posted Escape and one minute by hand. The target starts on display 2, then on display 1.
Check the terminal after each bell. Press Escape once per prompt within eight seconds. The kit checks the target, the three typed
letters and the border on every display. It allows 500 ms for the lease to end, the user to regain the keyboard, each Space to
return and every border to disappear. The test helper records each panel’s border layer after the drawing transaction flushes.

Row 14 takes about four minutes. It posts Escape during keys, text, clicks, scrolling and app launches, ten times each.
The report gives the minimum, median and maximum delay in milliseconds. Zero means the last event preceded Escape.
A delay above 500 ms fails. The kit measures input by event timestamp and app openings by window and activation callbacks.
It removes the test bundles after each trial.

Row 15 takes about a minute. It compares the engine's list of windows with the windows the test applications really have: minimised,
hidden, just opening, in Stage Manager and behind a full screen. It switches Stage Manager on and puts the setting back as it was.

## What it guards

- It refuses without `OMO_COMPUTER_QA_SESSION=1`, on any host but `--host`, and on mengmotaMac under any of its names.
- Before a row Finder is in front and nothing of ours runs. After it: no engine, no helper, no held control slot, the same front
  application, the same Spaces; anything else fails the row. Then the kit ends what it started itself.
- Every row compares the binaries with `build.json`. A record of another commit is void in the report. Failed attempts stay visible.
- Rows 2, 3, 3b, 1, 7-model and 10 quit Safari, Chrome and TextEdit. That is why the session has to be disposable.
