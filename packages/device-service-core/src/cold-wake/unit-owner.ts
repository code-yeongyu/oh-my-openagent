import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { OMO_HOME_ENV, omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"

import type { ColdWakeHost, ColdWakeOutcome } from "./host.ts"
import { readInstalledSessionHostUnit } from "./installed-unit.ts"
import { sessionHostUnitPath } from "./refresh.ts"
import type { SessionHostLaunch } from "./session-host-unit.ts"

const real = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path))

type Env = Readonly<Record<string, string | undefined>>

/** The omo home `env` names, when it is not the default one. */
export const ownOmoHome = (env: Env, home: string = userHomeDir()): string | undefined => {
  const omoHome = omoHomeDir(env, home)
  return real(omoHome) === real(omoHomeDir({}, home)) ? undefined : omoHome
}

/** The launch's own omo home, unless its agent dir lies elsewhere: a unit for the default agent dir must never name it. */
export const servedOmoHome = (agentDir: string, env: Env, home?: string): string | undefined => {
  const omoHome = ownOmoHome(env, home)
  return omoHome !== undefined && real(join(omoHome, "agent")) === real(agentDir) ? omoHome : undefined
}

/**
 * The refusal when the session host unit is another omo home's, which still has the same unit name (#18037); undefined
 * when there is no unit or it is the launch's own. A unit written before #12978 names no omo home: it is the launch's
 * when its agent dir lies in the launch's home, else the default home's, and so is one that cannot be read.
 */
export function otherOmoHome(host: ColdWakeHost, launch: SessionHostLaunch): ColdWakeOutcome | undefined {
  const unit = sessionHostUnitPath(host)
  if (!existsSync(unit)) return undefined
  const defaultHome = omoHomeDir({}, host.home)
  const own = new Map(launch.env).get(OMO_HOME_ENV) ?? defaultHome
  const installed = readInstalledSessionHostUnit(readFileSync(unit, "utf8"), host.platform === "darwin")?.env
  const agentDir = installed?.get("OMO_CODING_AGENT_DIR")
  const unnamed = agentDir !== undefined && real(dirname(agentDir)) === real(own) ? own : defaultHome
  const omoHome = installed?.get(OMO_HOME_ENV) ?? unnamed
  // Another home that is gone keeps nobody out: nobody could remove its unit any more.
  if (omoHome !== defaultHome && !existsSync(omoHome)) return undefined
  return real(omoHome) === real(own) ? undefined : { kind: "other_home", unit, omoHome }
}
