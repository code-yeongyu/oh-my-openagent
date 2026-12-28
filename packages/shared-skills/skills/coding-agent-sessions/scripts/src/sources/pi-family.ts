import { join } from "node:path"
import { existing, glob, recent, stemId } from "../fsx.ts"
import { envPath, jsonlParallel } from "../transcript.ts"
import type { ScanContext, Scanner, Session } from "../types.ts"

type Family = { readonly platform: string; readonly configDirs: readonly string[]; readonly xdgApp: string }

const SENPI: Family = { platform: "senpi", configDirs: [".omo", ".senpi", ".pi"], xdgApp: "senpi" }
const OH_MY_PI: Family = { platform: "oh-my-pi", configDirs: [".omp"], xdgApp: "omp" }
const GAJAE_CODE: Family = { platform: "gajae-code", configDirs: [".gjc"], xdgApp: "gjc" }

export const scanSenpi: Scanner = (ctx) => scanFamily(ctx, SENPI)
export const scanOhMyPi: Scanner = (ctx) => scanFamily(ctx, OH_MY_PI)
export const scanGajaeCode: Scanner = (ctx) => scanFamily(ctx, GAJAE_CODE)

async function scanFamily(ctx: ScanContext, family: Family): Promise<readonly Session[]> {
  const paths = familyRoots(ctx, family).flatMap((root) => glob(join(root, "sessions"), "**/*.jsonl"))
  return jsonlParallel(recent(paths), ctx.workers, family.platform, (path) => stemId(path, "_"))
}

function familyRoots(ctx: ScanContext, family: Family): readonly string[] {
  const roots: string[] = []
  for (const configDir of family.configDirs) {
    const base = join(ctx.env.home, configDir)
    roots.push(join(base, "agent"))
    roots.push(...glob(base, "profiles/*/agent", "dirs"))
  }
  const xdgData = envPath(ctx.env, "XDG_DATA_HOME")
  if (xdgData !== undefined) {
    const appRoot = join(xdgData, family.xdgApp)
    roots.push(appRoot)
    roots.push(...glob(appRoot, "profiles/*", "dirs"))
  }
  roots.push(...ctx.roots)
  return existing(roots)
}
