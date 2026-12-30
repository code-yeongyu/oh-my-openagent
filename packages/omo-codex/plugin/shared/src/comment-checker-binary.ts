import { accessSync, constants, existsSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"

import {
  COMMENT_CHECKER_RELEASE_VERSION,
  commentCheckerBinaryName,
  resolveCommentCheckerBinary,
} from "@oh-my-opencode/comment-checker-core"

export function commentCheckerRuntimePath(pluginData: string, platform = process.platform): string {
  return join(
    pluginData,
    "comment-checker",
    COMMENT_CHECKER_RELEASE_VERSION,
    `${platform}-${process.arch}`,
    commentCheckerBinaryName(platform),
  )
}

export function resolveCodexCommentChecker(importMetaUrl: string, pluginData: string | undefined): string | undefined {
  const installed = resolveCommentCheckerBinary({
    binaryName: commentCheckerBinaryName(process.platform),
    cachedBinaryPath: null,
    existsSync,
    importMetaUrl,
  })
  if (installed !== null) return installed
  if (!pluginData || !isAbsolute(pluginData)) return undefined
  const cached = commentCheckerRuntimePath(pluginData)
  try {
    if (!statSync(cached).isFile()) return undefined
    accessSync(cached, constants.X_OK)
    return cached
  } catch {
    return undefined
  }
}
