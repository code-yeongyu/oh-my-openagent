// The whole synthetic store: one home directory holding every legacy source at its default location.
import { join } from "node:path"
import { pinMtimes } from "./fixture-core.ts"
import {
  buildAider,
  buildAmp,
  buildCodebuff,
  buildDroid,
  buildGemini,
  buildKimi,
  buildKiro,
  buildOpenclaw,
  buildQwen,
  buildVscodeTasks,
} from "./fixture-files.ts"
import { buildClaude, buildCodex, buildOpencodeDb, buildOpencodeFiles, buildPiFamily } from "./fixture-main.ts"
import {
  buildAside,
  buildCrush,
  buildCursorCli,
  buildKodu,
  buildMessageTableStores,
  buildZed,
} from "./fixture-sqlite.ts"

export type FixtureStore = {
  readonly root: string
  readonly home: string
  readonly xdgData: string
  readonly opencodeFiles: string
  readonly env: Readonly<Record<string, string>>
}

export const ROOT_PLACEHOLDER = "<ROOT>"

export function buildFixtureStore(root: string): FixtureStore {
  const home = join(root, "home")
  const xdgData = join(home, "xdg-data")
  const opencodeFiles = join(root, "opencode-files")
  buildClaude(home)
  buildCodex(home)
  buildPiFamily(home, xdgData)
  buildOpencodeDb(home)
  buildOpencodeFiles(opencodeFiles)
  buildOpenclaw(home)
  buildDroid(home)
  buildAmp(home)
  buildGemini(home)
  buildKimi(home)
  buildQwen(home)
  buildCodebuff(home)
  buildVscodeTasks(home)
  buildAider(home)
  buildKiro(home)
  buildKodu(home)
  buildCursorCli(home)
  buildMessageTableStores(home)
  buildCrush(home)
  buildZed(home)
  buildAside(home)
  pinMtimes(root)
  return { root, home, xdgData, opencodeFiles, env: { HOME: home, USERPROFILE: home, XDG_DATA_HOME: xdgData } }
}
