import { join } from "node:path"

/** Release pin: https://github.com/code-yeongyu/go-claude-code-comment-checker/releases */
export const COMMENT_CHECKER_RELEASE_VERSION = "0.8.0"
const COMMENT_CHECKER_RELEASE_REPO = "code-yeongyu/go-claude-code-comment-checker"

export type CommentCheckerArchiveExtension = "tar.gz" | "zip"

export interface CommentCheckerReleaseAsset {
  readonly os: string
  readonly arch: string
  readonly ext: CommentCheckerArchiveExtension
  readonly assetName: string
  readonly url: string
  /** SHA-256 of the archive, as hex. */
  readonly sha256: string
}

interface ReleasePlatform {
  readonly os: string
  readonly arch: string
  readonly ext: CommentCheckerArchiveExtension
  readonly sha256: string
}

/** The checksums belong to COMMENT_CHECKER_RELEASE_VERSION: change both together. */
const RELEASE_PLATFORMS: Readonly<Record<string, ReleasePlatform>> = {
  "darwin-arm64": {
    os: "darwin",
    arch: "arm64",
    ext: "tar.gz",
    sha256: "ac73b76f1ecf9615e859a0a7a00e76f25305563f87a7ee168cdd2e76c8e3855a",
  },
  "darwin-x64": {
    os: "darwin",
    arch: "amd64",
    ext: "tar.gz",
    sha256: "7408f026ece59fcc90fb7e598364e3c947e1cab277e59c639bf59096822ee4dc",
  },
  "linux-arm64": {
    os: "linux",
    arch: "arm64",
    ext: "tar.gz",
    sha256: "213e6d06c3d93c0614cc81ff52d542ad0fb59bc66af9d93c532981e098f18ae6",
  },
  "linux-x64": {
    os: "linux",
    arch: "amd64",
    ext: "tar.gz",
    sha256: "0ff026fe244aa0af9567d53b0461c97abf5a50f86ce1ceb5531fd5419497dd4f",
  },
  "win32-x64": {
    os: "windows",
    arch: "amd64",
    ext: "zip",
    sha256: "6f69120be60b64bc25f8e36666b23bc4c2c62769b4da0a19b3b533f6c824ce95",
  },
}

export function resolveCommentCheckerReleaseAsset(platform: string, arch: string): CommentCheckerReleaseAsset | null {
  const target = RELEASE_PLATFORMS[`${platform}-${arch}`]
  if (target === undefined) return null
  const version = COMMENT_CHECKER_RELEASE_VERSION
  const assetName = `comment-checker_v${version}_${target.os}_${target.arch}.${target.ext}`
  return {
    os: target.os,
    arch: target.arch,
    ext: target.ext,
    assetName,
    url: `https://github.com/${COMMENT_CHECKER_RELEASE_REPO}/releases/download/v${version}/${assetName}`,
    sha256: target.sha256,
  }
}

export function commentCheckerBinaryName(platform: string): string {
  return platform === "win32" ? "comment-checker.exe" : "comment-checker"
}

export interface CommentCheckerCacheDirInput {
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly homedir: string
  readonly cacheDirName: string
}

/** `%LOCALAPPDATA%\<name>\bin` on Windows, `$XDG_CACHE_HOME/<name>/bin` (default `~/.cache`) elsewhere. */
export function commentCheckerCacheDir(input: CommentCheckerCacheDirInput): string {
  if (input.platform === "win32") {
    const localAppData = input.env.LOCALAPPDATA || input.env.APPDATA
    const base = localAppData || join(input.homedir, "AppData", "Local")
    return join(base, input.cacheDirName, "bin")
  }
  const base = input.env.XDG_CACHE_HOME || join(input.homedir, ".cache")
  return join(base, input.cacheDirName, "bin")
}
