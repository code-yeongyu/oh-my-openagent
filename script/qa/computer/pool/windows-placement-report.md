# Windows placement report (v4 P3)

All four hosted rows in [the report](windows-placement-report.tsv) are `UNMEASURED`.
The reporter uses two synthetic windows, `origin` and `target`, represented by in-memory
records. It replays the same examples for both runner labels. It never starts a Windows
job or reads or changes a desktop.

| Leg | x64 (`windows-latest`) | ARM64 (`windows-11-arm`) | Missing hosted evidence |
| --- | --- | --- | --- |
| `foreground-acquire` | UNMEASURED | UNMEASURED | The origin window was in front, the target came to the front, then the origin returned to the front. |
| `virtual-desktop` | UNMEASURED | UNMEASURED | The windows started on distinct desktops, the target's desktop became current, then the original desktop and foreground window returned. |

`hosted_run=SKIPPED` means the hosted leg did not run. The reason `synthetic_only`
keeps the hosted verdict independent of `synthetic_result`. Count no hosted passes
or failures from this file. The v3 Windows live ledger and its tier plan are separate.

## Reproduce the report

```sh
bun script/qa/computer/pool/windows-placement-report.ts
bun test ./script/qa/computer/pool/windows-placement-report.test.ts
```

The first command prints TSV. The test compares it with the checked-in report and
exercises missing and conflicting observations. `MATCH` means the fixture followed
`origin → target → origin` before entry, on entry and after restoration. For
`virtual-desktop`, both the foreground window and the window on the current desktop
must follow that sequence. A complete trace with a wrong entry or return produces
`MISMATCH:<phase>`.

`SKIPPED:<reason>` in the synthetic column means a trace or read was missing,
the origin was not initially in front or on the current desktop, or both windows
started on the same desktop (`no_second_desktop`). Each runner and leg keeps its
own result even when another row has a complete trace.
