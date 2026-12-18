import type { SgManifestAsset, SgRuntimeArch, SgRuntimePlatform, SgRuntimeSlug } from "./types"

export const SG_PINNED_VERSION = "0.51.4"

export const SG_RELEASE_ASSETS = {
  "darwin-arm64": {
    sha256: "84f40ecf1732d4c3adf62a1a5e4b4d02f825f05cf82acdfcd71a85e7100fea2c",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-aarch64-apple-darwin.zip",
  },
  "darwin-x64": {
    sha256: "ac58607739258f84bcfa3ca1dac5cfff91f264135a9ade70893f4d2bae826ff3",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-x86_64-apple-darwin.zip",
  },
  "linux-arm64": {
    sha256: "f69f77886e2facaf1ef953566f2dc50cbdc8a6ee0f491d77bbb213443fc7113b",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-aarch64-unknown-linux-gnu.zip",
  },
  "linux-x64": {
    sha256: "d45e3e09868fe7feda84a8d3ea507529c651b5a251e4a39b628a4030180b02e1",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-x86_64-unknown-linux-gnu.zip",
  },
  "win32-arm64": {
    sha256: "6b7802e86c7a954222471320ddcceea1937d8f1932667bec2e0a0dbd815d9de5",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-aarch64-pc-windows-msvc.zip",
  },
  "win32-x64": {
    sha256: "815abb95d923b4468dc5cae419b8e5af337de2622711cff51545539294114295",
    url: "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-x86_64-pc-windows-msvc.zip",
  },
} as const satisfies Record<SgRuntimeSlug, SgManifestAsset>

export function normalizeRuntimePlatform(platform: NodeJS.Platform = process.platform): SgRuntimePlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform
  return "linux"
}

export function normalizeRuntimeArch(arch: string = process.arch): SgRuntimeArch {
  if (arch === "arm64" || arch === "aarch64") return "arm64"
  return "x64"
}

export function runtimeSlug(platform: NodeJS.Platform = process.platform, arch: string = process.arch): SgRuntimeSlug {
  return `${normalizeRuntimePlatform(platform)}-${normalizeRuntimeArch(arch)}`
}

export function sgBinaryName(platform: NodeJS.Platform = process.platform): "sg" | "sg.exe" {
  return normalizeRuntimePlatform(platform) === "win32" ? "sg.exe" : "sg"
}
