import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"

import { resolveCommentCheckerReleaseAsset } from "@oh-my-opencode/comment-checker-core"
import { commentCheckerRuntimePath, resolveCodexCommentChecker } from "../../../shared/src/comment-checker-binary.ts"
import { downloadChecksummedAsset, type FetchLike } from "./download.ts"
import type { BootstrapState, BootstrapStepOutcome, BootstrapWorkerContext } from "./worker.ts"

// SHA-256 digests from the GitHub release. A new pin needs matching assets.
const ARCHIVE_SHA256: Readonly<Record<string, string>> = {
  "comment-checker_v0.8.0_darwin_amd64.tar.gz": "7408f026ece59fcc90fb7e598364e3c947e1cab277e59c639bf59096822ee4dc",
  "comment-checker_v0.8.0_darwin_arm64.tar.gz": "ac73b76f1ecf9615e859a0a7a00e76f25305563f87a7ee168cdd2e76c8e3855a",
  "comment-checker_v0.8.0_linux_amd64.tar.gz": "0ff026fe244aa0af9567d53b0461c97abf5a50f86ce1ceb5531fd5419497dd4f",
  "comment-checker_v0.8.0_linux_arm64.tar.gz": "213e6d06c3d93c0614cc81ff52d542ad0fb59bc66af9d93c532981e098f18ae6",
  "comment-checker_v0.8.0_windows_amd64.zip": "6f69120be60b64bc25f8e36666b23bc4c2c62769b4da0a19b3b533f6c824ce95",
}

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
  const sha256 = seams.sha256 ?? ARCHIVE_SHA256[asset.assetName]
  if (!sha256) throw new Error(`Missing checksum for ${asset.assetName}`)

  const destination = commentCheckerRuntimePath(pluginData, platform)
  const binary = basename(destination)
  await mkdir(dirname(destination), { recursive: true })
  const stage = await mkdtemp(join(dirname(destination), ".install-"))
  try {
    const archive = await downloadChecksummedAsset({
      url: asset.url,
      sha256,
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
