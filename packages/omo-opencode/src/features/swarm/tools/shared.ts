import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { SwarmStore } from "../store"
import { SwarmDrive } from "../drive"
import { IssueBoard } from "../issue-board"
import { swarmRootDir } from "../paths"

export function openStore(args: {
  readonly ctx: PluginInput
  readonly pluginConfig: OhMyOpenCodeConfig
  readonly swarmId: string
}): SwarmStore {
  return new SwarmStore({
    projectRoot: args.ctx.directory,
    id: args.swarmId,
    baseDir: args.pluginConfig.swarm?.base_dir ?? null,
  })
}

export function openDrive(args: {
  readonly ctx: PluginInput
  readonly pluginConfig: OhMyOpenCodeConfig
  readonly swarmId: string
}): SwarmDrive {
  const root = swarmRootDir({
    projectRoot: args.ctx.directory,
    swarmId: args.swarmId,
    baseDir: args.pluginConfig.swarm?.base_dir ?? null,
  })
  return new SwarmDrive(`${root}/drive`)
}

export function openIssues(args: {
  readonly ctx: PluginInput
  readonly pluginConfig: OhMyOpenCodeConfig
  readonly swarmId: string
}): IssueBoard {
  const root = swarmRootDir({
    projectRoot: args.ctx.directory,
    swarmId: args.swarmId,
    baseDir: args.pluginConfig.swarm?.base_dir ?? null,
  })
  return new IssueBoard(`${root}/issues-board`)
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function fail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return json({ ok: false, error: message })
}
