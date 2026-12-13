import { pool } from "./fsx.ts"
import { scanAgy } from "./sources/agy.ts"
import { scanAider, scanKiro } from "./sources/aider-kiro.ts"
import { scanAside } from "./sources/aside.ts"
import { scanClaude } from "./sources/claude.ts"
import { scanCodex } from "./sources/codex.ts"
import { scanAmp, scanCline, scanCodebuff, scanGemini, scanKiloCode, scanRooCode } from "./sources/json-stores.ts"
import { scanDroid, scanKimi, scanOpenclaw, scanQwen } from "./sources/jsonl-stores.ts"
import { scanCrush, scanGoose, scanHermes, scanKiloCli, scanZed } from "./sources/message-stores.ts"
import { scanOmoHarness } from "./sources/omo-harness.ts"
import { scanOpencode } from "./sources/opencode.ts"
import { scanGajaeCode, scanOhMyPi, scanSenpi } from "./sources/pi-family.ts"
import { scanCursorCli, scanKodu } from "./sources/sqlite-stores.ts"
import type { ScanContext, Scanner, Session } from "./types.ts"

const SOURCE_SCANNERS = {
  codex: scanCodex,
  claude: scanClaude,
  senpi: scanSenpi,
  "oh-my-pi": scanOhMyPi,
  "gajae-code": scanGajaeCode,
  opencode: scanOpencode,
  openclaw: scanOpenclaw,
  droid: scanDroid,
  amp: scanAmp,
  gemini: scanGemini,
  kimi: scanKimi,
  qwen: scanQwen,
  codebuff: scanCodebuff,
  "roo-code": scanRooCode,
  "kilo-code": scanKiloCode,
  cline: scanCline,
  kodu: scanKodu,
  "cursor-cli": scanCursorCli,
  aider: scanAider,
  "kilo-cli": scanKiloCli,
  hermes: scanHermes,
  goose: scanGoose,
  crush: scanCrush,
  zed: scanZed,
  kiro: scanKiro,
  aside: scanAside,
  agy: scanAgy,
  "omo-harness": scanOmoHarness,
} as const satisfies Record<string, Scanner>

export type SourceId = keyof typeof SOURCE_SCANNERS

function isSourceId(name: string): name is SourceId {
  return Object.hasOwn(SOURCE_SCANNERS, name)
}

export const SOURCE_IDS: readonly SourceId[] = Object.keys(SOURCE_SCANNERS).filter(isSourceId)

export const SOURCE_ALIASES: Readonly<Record<string, SourceId>> = {
  cursor: "cursor-cli",
  factory: "droid",
  roo: "roo-code",
  roocode: "roo-code",
  kilocode: "kilo-code",
  kilo: "kilo-cli",
  omp: "oh-my-pi",
  ohmypi: "oh-my-pi",
  oh_my_pi: "oh-my-pi",
  gjc: "gajae-code",
  gajae: "gajae-code",
  gajaecode: "gajae-code",
  "aside-browser": "aside",
  antigravity: "agy",
  harness: "omo-harness",
  "fap-drivers": "omo-harness",
}

export type SourceSelection =
  | { readonly kind: "ok"; readonly sources: readonly SourceId[] }
  | { readonly kind: "unknown"; readonly names: readonly string[] }
  | { readonly kind: "comma"; readonly name: string }

/** Resolves names and aliases; an empty list means every source. A comma-joined value is refused, as before. */
export function selectSources(names: readonly string[]): SourceSelection {
  if (names.length === 0) return { kind: "ok", sources: SOURCE_IDS }
  const selected = new Set<SourceId>()
  const unknown: string[] = []
  for (const raw of names) {
    const name = raw.trim().toLowerCase()
    if (name.includes(",")) return { kind: "comma", name: raw }
    const id = SOURCE_ALIASES[name] ?? name
    if (isSourceId(id)) selected.add(id)
    else unknown.push(raw)
  }
  if (unknown.length > 0) return { kind: "unknown", names: unknown }
  return { kind: "ok", sources: SOURCE_IDS.filter((id) => selected.has(id)) }
}

export async function scan(ctx: ScanContext, sources: readonly SourceId[]): Promise<readonly Session[]> {
  const found = await pool(sources, ctx.workers, (id) => SOURCE_SCANNERS[id](ctx))
  return dedupe(found.flat())
}

function linkageScore(item: Session): number {
  return (item.parentId === null ? 0 : 1) + (item.agent === null ? 0 : 1)
}

/** Python `_dedupe`: the copy with more linkage wins (the first one on a tie) and inherits the twin's prompts. */
function dedupe(sessions: readonly Session[]): readonly Session[] {
  const found = new Map<string, Session>()
  for (const item of sessions) {
    const key = `${item.platform}\u0000${item.id}`
    const current = found.get(key)
    if (current === undefined) {
      found.set(key, item)
      continue
    }
    const [winner, twin] = linkageScore(item) > linkageScore(current) ? [item, current] : [current, item]
    found.set(
      key,
      winner.userMessages === null && twin.userMessages !== null
        ? { ...winner, userMessages: twin.userMessages }
        : winner,
    )
  }
  return [...found.values()]
}
