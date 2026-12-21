import type { Answer } from "./hosted-macos-live-questions.ts"

const ROWS = ["post-to-pid-echo", "post-to-pid-off-space"] as const

function row(id: (typeof ROWS)[number], image: string, verdict: string, evidence: string, link: string): string {
  const major = image.slice("macos-".length)
  return [
    id,
    image,
    verdict,
    evidence,
    `run ${link}`,
    `bun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})`,
    major,
  ]
    .map((value) => value.replace(/[\t\r\n]+/g, " "))
    .join("\t")
}

export function pidRouteLedger(image: string, link: string, echo: Answer, offSpace: Answer): string {
  return (
    [
      "row\timage\tverdict\tevidence\trun\tprobe\timage_major",
      row("post-to-pid-echo", image, echo.verdict, echo.evidence, link),
      row("post-to-pid-off-space", image, offSpace.verdict, offSpace.evidence, link),
    ].join("\n") + "\n"
  )
}
