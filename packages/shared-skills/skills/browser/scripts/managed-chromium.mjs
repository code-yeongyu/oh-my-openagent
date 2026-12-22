import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const CHROMIUM_FAMILY = /(?:chrom(?:e|ium)|edge|brave|vivaldi|arc|opera)/i

export function isInstalledChromium(browser) {
  return (
    browser?.installed === true &&
    CHROMIUM_FAMILY.test(`${browser.id ?? ""} ${browser.name ?? ""} ${browser.label ?? ""} ${browser.binary ?? ""}`)
  )
}

function sortedEntriesDescending(dir, exists = existsSync, readdir = readdirSync) {
  if (!exists(dir)) return []
  try {
    return readdir(dir)
      .slice()
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return []
  }
}

function chromeForTestingExecutables(platform) {
  if (platform === "darwin") {
    return [
      ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
      ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ]
  }
  if (platform === "win32") {
    return [
      ["chrome-win64", "chrome.exe"],
      ["chrome-win32", "chrome.exe"],
    ]
  }
  return [["chrome-linux64", "chrome"]]
}

function playwrightExecutables(platform) {
  if (platform === "darwin") {
    return [
      ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
      ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
      ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ]
  }
  if (platform === "win32") {
    return [["chrome-win", "chrome.exe"]]
  }
  return [["chrome-linux", "chrome"]]
}

function findInChromeCacheRoot(rootDir, platform, exists = existsSync, readdir = readdirSync) {
  const relCandidates = chromeForTestingExecutables(platform)
  for (const versionDir of sortedEntriesDescending(rootDir, exists, readdir)) {
    for (const rel of relCandidates) {
      const candidate = join(rootDir, versionDir, ...rel)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

function findInPlaywrightCacheRoot(rootDir, platform, exists = existsSync, readdir = readdirSync) {
  const relCandidates = playwrightExecutables(platform)
  for (const entry of sortedEntriesDescending(rootDir, exists, readdir)) {
    if (!entry.startsWith("chromium-")) continue
    for (const rel of relCandidates) {
      const candidate = join(rootDir, entry, ...rel)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

export function findManagedChromiumPath({
  browserPath,
  env = process.env,
  home = env.HOME ?? homedir(),
  platform = process.platform,
  raw,
  browsers,
  exists = existsSync,
  readdir = readdirSync,
} = {}) {
  if (typeof browserPath === "string" && browserPath.length > 0) return browserPath

  const envPath = env.OMO_MANAGED_CHROMIUM_PATH
  if (typeof envPath === "string" && envPath.length > 0 && exists(envPath)) return envPath

  if (typeof raw?.findCloakBrowserPath === "function") {
    try {
      const cloakPath = raw.findCloakBrowserPath()
      if (typeof cloakPath === "string" && cloakPath.length > 0 && exists(cloakPath)) return cloakPath
    } catch {
      // CloakBrowser throws when ~/.cloakbrowser has no installed build; continue checking other caches.
    }
  }

  for (const cacheRoot of [
    join(home, ".cache", "dori-chrome", "chrome"),
    join(home, ".cache", "puppeteer", "chrome"),
  ]) {
    const found = findInChromeCacheRoot(cacheRoot, platform, exists, readdir)
    if (found !== undefined) return found
  }

  const playwrightRoot =
    platform === "darwin" ? join(home, "Library", "Caches", "ms-playwright") : join(home, ".cache", "ms-playwright")
  const playwrightFound = findInPlaywrightCacheRoot(playwrightRoot, platform, exists, readdir)
  if (playwrightFound !== undefined) return playwrightFound

  if (typeof raw?.findBrowserBinary === "function") {
    const found = raw.findBrowserBinary()
    if (typeof found === "string" && found.length > 0 && exists(found)) return found
  }

  if (Array.isArray(browsers)) {
    const installed = browsers.find(isInstalledChromium)?.binary
    if (typeof installed === "string" && installed.length > 0) return installed
  }

  return undefined
}

export async function withManagedChromium(connectPipe, browserPathOrRun, maybeRun) {
  const hasExplicitPath = typeof maybeRun === "function"
  const run = hasExplicitPath ? maybeRun : browserPathOrRun
  const explicitPath = hasExplicitPath ? browserPathOrRun : undefined
  if (typeof run !== "function") throw new Error("A managed Chromium callback is required")

  const browserPath = findManagedChromiumPath({ browserPath: explicitPath })
  if (typeof browserPath !== "string" || browserPath.length === 0) {
    throw new Error(
      "No managed Chromium executable was found (checked OMO_MANAGED_CHROMIUM_PATH, ~/.cache/dori-chrome/chrome, ~/.cache/puppeteer/chrome, and ms-playwright)",
    )
  }

  const browser = await connectPipe({
    browserPath,
    browserArgs: ["--headless"],
    dialogPolicy: { accept: true },
  })
  try {
    return await run(browser)
  } finally {
    await browser.close()
  }
}
