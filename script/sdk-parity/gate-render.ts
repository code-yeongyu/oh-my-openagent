import type { GateReport } from "./gate"
import { removalMark } from "./row-removal"
import { printedPair } from "./declared-change"
const reviewed = (report: GateReport): string[] => [
  ...report.candidates,
  ...report.liveSchema.map((id) => `${id}#live-schema`),
  ...report.rowCleared.map((id) => `${id}#row-cleared`),
  ...(report.threadMarks ?? []),
  ...report.exempted,
  ...report.presentationRows,
  ...report.versionMasked,
  ...report.gateChanges,
  ...report.rowRemoved.map(removalMark),
]

export function renderReport(report: GateReport): string {
  const lines = [
    `## SDK parity gate${report.initialization ? " (initialization: the merge base has no registry)" : ""}`,
    "",
  ]
  if (report.failures.length === 0) lines.push("No failure.")
  else lines.push(`${report.failures.length} failure(s):`, "", ...report.failures.map((failure) => `- ${failure}`))
  lines.push("")
  lines.push(
    `SDK-Parity-Candidates: head=${report.head} digest=${report.digest} count=${reviewed(report).length} ids=${reviewed(report).join(",")}`,
    "",
  )
  if (report.liveSchema.length > 0)
    lines.push(
      `LIVE SCHEMA CHECK: ${report.liveSchema.join(", ")}: built calls whose input schema changed; the reviewer confirms against the live schema that the set of accepted inputs is the same in both directions (nothing newly refused, nothing newly accepted) before CLEAR.`,
      "",
    )
  if (report.rowCleared.length > 0)
    lines.push(
      `CLEARED ROWS: ${report.rowCleared
        .map((id) => {
          const seen = report.rowOutcomes[id] ?? { compared: 0, differ: [], added: false }
          const outcomes =
            seen.differ.length > 0
              ? `outcomes differ: ${seen.differ.join(" ")}`
              : `${seen.compared} compared, none differs`
          return `${id} (${seen.added ? "new row; " : ""}${outcomes})`
        })
        .join(
          ", ",
        )}: rows that leave unresolved.json in this pull request, or are added already resolved; the reviewer confirms each is cleared by its run evidence and that any change of behaviour is the one intended before CLEAR.`,
      "",
    )
  if (report.threadMarks?.length)
    lines.push("\nVerified thread fold/projection proofs (not unchanged descriptors):", ...report.threadMarks)
  if (report.rowRemoved.length > 0)
    lines.push(
      "REMOVED ROWS:",
      ...report.rowRemoved.map(({ removed, replacement }) => `- ${removed} -> ${replacement}`),
      "",
    )
  if (report.presentation.length > 0)
    lines.push(
      `PRESENTATION ONLY: ${report.presentationRows.map((entry) => entry.replace("#presentation=", " (row ") + ")").join(", ")}: the usage text of an existing verb changed with the exit code, the structure and every other line equal, as named in script/sdk-parity/presentation.json; the reviewer confirms the change is wording, not a capability, before CLEAR.`,
      "",
    )
  if (report.versionMasked.length > 0)
    lines.push(
      `VERSION MASK: ${report.versionMasked.map((entry) => entry.replace("#version-mask", "")).join(", ")}: equal only once each tree's own declared omo package version and engine pin (packages/omo-native/package.json) are replaced by placeholders; the reviewer confirms the version is the only difference before CLEAR.`,
      "",
    )
  if (report.changed.length > 0)
    lines.push(
      `CHANGED ON PURPOSE: ${report.changed.length} declared scenario(s); the body's SDK-Parity-Changed lines, each held by its kind. Their capabilities are not candidates; the reviewer's digest covers them.`,
      "",
      ...report.changed.flatMap((change) => [
        `- ${change.scenario} (${change.capability}) ${[change.kind, ...change.args].join(" ")}`,
        ...printedPair(change.before, change.after),
      ]),
      "",
    )
  if (report.gateChanges.length > 0)
    lines.push(
      `GATE CHANGE: this pull request changes the parity harness's own modules (${report.gateChanges.map((id) => id.replace("#gate-change", "")).join(", ")}), which produce, normalize or judge the outcomes; what the harness calls in the product is what the outcomes compare. Read it as a gate change; the security reader signs the digest.`,
      "",
    )
  if (report.candidates.length === 0) lines.push("No unresolved capability is a candidate: no closure moved.")
  else
    lines.push(
      `${report.candidates.length} candidate(s): unresolved capabilities whose closure or contract annotation moved, with every descriptor and outcome equal. A merge requirement: the body carries \`SDK-Parity-Unchanged: yes\` and the reviewer's verdict at this head carries \`SDK-Parity-Reviewed: ${report.digest}\`.`,
      "",
      report.candidates.join(", "),
      "",
      report.unchangedLine
        ? "The body carries `SDK-Parity-Unchanged: yes`."
        : "MISSING: the body needs the line `SDK-Parity-Unchanged: yes`.",
    )
  return `${lines.join("\n")}\n`
}
