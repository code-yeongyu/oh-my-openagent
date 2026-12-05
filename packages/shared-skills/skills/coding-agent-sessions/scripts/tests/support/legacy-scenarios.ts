// Provenance of `goldens/<name>.json`: the Python finder's output at dev 3ad0cc3b03 for each call below, run on the
// synthetic store, with the store root replaced by ROOT_PLACEHOLDER. The goldens are frozen; no code regenerates them.
export type LegacyCommand = "list" | "find" | "read"

export type LegacyScenario = {
  readonly name: string
  readonly command: LegacyCommand
  /** Arguments after the command, as the Python CLI took them. `<OPENCODE_FILES>` stands for the file-only store. */
  readonly args: readonly string[]
}

const WIDE = ["--limit", "500"] as const

export const LEGACY_SCENARIOS: readonly LegacyScenario[] = [
  { name: "list-all-with-subagents", command: "list", args: [...WIDE, "--include-subagents"] },
  { name: "list-mains", command: "list", args: [...WIDE] },
  { name: "list-alias-omp", command: "list", args: ["--platform", "omp", ...WIDE] },
  { name: "list-alias-cursor", command: "list", args: ["--platform", "cursor", ...WIDE] },
  {
    name: "list-day-range",
    command: "list",
    args: ["--from", "2026-06-10", "--to", "2026-06-12", ...WIDE, "--include-subagents"],
  },
  { name: "list-month", command: "list", args: ["--from", "2026-07", "--to", "2026-07", ...WIDE] },
  { name: "list-until-may", command: "list", args: ["--to", "2026-05", ...WIDE] },
  { name: "list-year", command: "list", args: ["--from", "2026", "--to", "2026", ...WIDE] },
  { name: "list-cwd", command: "list", args: ["--cwd", "/TMP/Codex", ...WIDE, "--include-subagents"] },
  { name: "list-model", command: "list", args: ["--model", "SYNTHETIC", ...WIDE] },
  { name: "list-two-platforms", command: "list", args: ["--platform", "claude", "--platform", "codex", ...WIDE] },
  { name: "find-alpha", command: "find", args: ["alpha", ...WIDE, "--include-subagents"] },
  { name: "find-middle", command: "find", args: ["needle-middle-only", ...WIDE] },
  {
    name: "find-multi-query",
    command: "find",
    args: [
      "--query",
      "needle-middle-only",
      "--query",
      "omega-edge",
      "--query",
      "Security sweep",
      ...WIDE,
      "--include-subagents",
    ],
  },
  { name: "find-agent-label", command: "find", args: ["explore", ...WIDE, "--include-subagents"] },
  { name: "find-no-hit", command: "find", args: ["zzz-no-such-token", ...WIDE] },
  { name: "read-claude-main", command: "read", args: ["main-sid", "--platform", "claude"] },
  { name: "read-claude-child", command: "read", args: ["abc", "--platform", "claude"] },
  { name: "read-amp", command: "read", args: ["T-amp-1", "--platform", "amp"] },
  { name: "read-opencode-prefix", command: "read", args: ["ses_", "--platform", "opencode"] },
  { name: "read-codex-thread", command: "read", args: ["thread-7", "--platform", "codex"] },
  {
    name: "list-opencode-files",
    command: "list",
    args: ["--platform", "opencode", "--root", "<OPENCODE_FILES>", ...WIDE, "--include-subagents"],
  },
]
