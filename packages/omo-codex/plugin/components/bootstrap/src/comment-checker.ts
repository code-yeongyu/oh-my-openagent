import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"

import { resolveCommentCheckerReleaseAsset } from "@oh-my-opencode/comment-checker-core"
import { commentCheckerRuntimePath, resolveCodexCommentChecker } from "../../../shared/src/comment-checker-binary.ts"
import { downloadChecksummedAsset, type FetchLike } from "./download.ts"
import type { BootstrapState, BootstrapStepOutcome, BootstrapWorkerContext } from "./worker.ts"

export interface CommentCheckerProvisionSeams {
  readonly fetchImpl?: FetchLike
  readonly sha256?: string
}

export function needsCommentChecker(pluginRoot: string, pluginData: string, state?: BootstrapState): boolean {
  if (state?.degraded?.some((entry) => entry.component === "comment-checker")) return false
  const cli = join(pluginRoot, "components", "comment-checker", "dist", "cli.js")
  return existsSync(cli) && resolveCodexCommentChecker(cli, pluginData) === undefined
}

export async function runCommentCheckerProvision(
  context: BootstrapWorkerContext,
  seams: CommentCheckerProvisionSeams = {},
): Promise<BootstrapStepOutcome> {
  const { platform, pluginData, pluginRoot } = context
  if (!needsCommentChecker(pluginRoot, pluginData)) return { degraded: [] }
  const asset = resolveCommentCheckerReleaseAsset(platform, process.arch)
  if (!asset) throw new Error(`No comment-checker release for ${platform}-${process.arch}`)

  const destination = commentCheckerRuntimePath(pluginData, platform)
  const binary = basename(destination)
  await mkdir(dirname(destination), { recursive: true })
  const stage = await mkdtemp(join(dirname(destination), ".install-"))
  try {
    const archive = await downloadChecksummedAsset({
      url: asset.url,
      sha256: seams.sha256 ?? asset.sha256,
      destination: join(stage, asset.assetName),
      fetchImpl: seams.fetchImpl ?? ((url) => fetch(url, { signal: AbortSignal.timeout(60_000) })),
    })
    const tar = platform === "win32" ? join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar"
    await promisify(execFile)(tar, ["-xf", archive, binary], {
      cwd: stage,
      env: { ...process.env, TAR_OPTIONS: undefined },
      windowsHide: true,
    })
    const extracted = join(stage, binary)
    if (platform !== "win32") await chmod(extracted, 0o755)
    await rename(extracted, destination)
    return { degraded: [] }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
