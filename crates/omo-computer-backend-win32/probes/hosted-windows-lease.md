# Hosted Windows lease ledger (`hosted-windows-lease.tsv`)

Four questions the Windows foreground lease depends on, measured on the hosted `windows-latest` (x64) and
`windows-11-arm` (ARM64) runners by the `lease` job of `.github/workflows/computer-live-windows-full.yml`
(dispatch with `scope=lease` to run only these). One row per question and runner; a row is judged only on that
runner's own facts.

| leg | asks | positive control |
|---|---|---|
| `foreground-acquire` | can a lease take the foreground for another process's window (plain `SetForegroundWindow`, then an Alt tap, then `AttachThreadInput`) and put the origin window and pointer back | the origin window became foreground first |
| `ll-hooks` | do `WH_KEYBOARD_LL` and `WH_MOUSE_LL` see a second process's untagged key and pointer move, and does dropping them keep them from the fixture | an engine-tagged key (`dwExtraInfo`) reaches the fixture through the same hooks |
| `capture-exclusion` | is a window flagged `WDA_EXCLUDEFROMCAPTURE` with the overlay's styles absent from monitor frames | an unflagged window of the same styles is present in the same frame |
| `virtual-desktop` | does activating a window on another virtual desktop visit that desktop, and does activating the origin return | the target was read on another desktop through `IVirtualDesktopManager` before the visit |

## Measured

- `windows-latest`: all four CONFIRMS. Capture exclusion is carried by the GDI monitor route; the WGC route fails at
  `CreateForMonitor` with `E_ACCESSDENIED` on this image and is named in the evidence.
- `windows-11-arm`: all four UNMEASURED. The probe runs as native ARM64, but no probe window reaches the screen: no
  method makes the origin foreground, the tagged control key never lands, and the unflagged control window is absent
  from the frame. The runner's existing interactive-desktop smoke fails the same way. Its lease legs need another host.

## Rerun

```sh
bun script/qa/computer/pool/windows-full.ts --lease-ledger lease-windows-latest.jsonl lease-windows-11-arm.jsonl --out hosted-windows-lease.tsv
bun script/qa/computer/pool/windows-full.ts --lease-validate crates/omo-computer-backend-win32/probes/hosted-windows-lease.tsv
bun script/qa/computer/pool/windows-full.ts --lease-compare crates/omo-computer-backend-win32/probes/hosted-windows-lease.tsv hosted-windows-lease.tsv
```

The facts files are the `windows-lease-facts-*` artifacts. The `lease-ledger` job compares every run with this file,
so a verdict changes only on purpose, with the run that measured it.
