const runners = [
  { runner: "windows-latest", arch: "x64" },
  { runner: "windows-11-arm", arch: "arm64" },
] as const

type WindowRole = "origin" | "target"
type Trace = {
  readonly before: WindowRole | null
  readonly enter: WindowRole | null
  readonly restore: WindowRole | null
}

type Fixtures = {
  readonly "foreground-acquire"?: { readonly foreground: Trace }
  readonly "virtual-desktop"?: {
    readonly foreground: Trace
    readonly desktop: Trace | { readonly before: "both" } | null
  }
}

type Matrix = Partial<Readonly<Record<(typeof runners)[number]["arch"], Fixtures>>>

const syntheticWindows = {
  "foreground-acquire": {
    foreground: { before: "origin", enter: "target", restore: "origin" },
  },
  "virtual-desktop": {
    foreground: { before: "origin", enter: "target", restore: "origin" },
    desktop: { before: "origin", enter: "target", restore: "origin" },
  },
} as const

function fixtureResult(leg: keyof Fixtures, fixtures: Fixtures | undefined): string {
  const trace = fixtures?.[leg]
  if (!trace) return "SKIPPED:missing_trace"
  const { foreground } = trace
  const desktop = leg === "virtual-desktop" ? fixtures?.[leg]?.desktop : undefined
  if (leg === "virtual-desktop" && !desktop) return "SKIPPED:incomplete_trace"
  if (desktop?.before === "both") return "SKIPPED:no_second_desktop"
  if (Object.values(foreground).includes(null) || (desktop && Object.values(desktop).includes(null))) {
    return "SKIPPED:incomplete_trace"
  }
  if (foreground.before !== "origin") return "SKIPPED:origin_not_foreground"
  if (desktop && desktop.before !== "origin") return "SKIPPED:origin_not_current"
  if (foreground.enter !== "target") return "MISMATCH:foreground_entry"
  if (desktop && desktop.enter !== "target") return "MISMATCH:desktop_entry"
  if (foreground.restore !== "origin") return "MISMATCH:foreground_restore"
  if (desktop && desktop.restore !== "origin") return "MISMATCH:desktop_restore"
  return "MATCH"
}

export function placementReport(matrix: Matrix = { x64: syntheticWindows, arm64: syntheticWindows }): string {
  const header = "runner\tarch\tleg\thosted_run\tverdict\treason\tsynthetic_result"
  const rows = runners.flatMap(({ runner, arch }) =>
    (["foreground-acquire", "virtual-desktop"] as const).map((leg) => {
      const result = fixtureResult(leg, matrix[arch])
      return [runner, arch, leg, "SKIPPED", "UNMEASURED", "synthetic_only", result].join("\t")
    }),
  )
  return `${[header, ...rows].join("\n")}\n`
}

if (import.meta.main) process.stdout.write(placementReport())
