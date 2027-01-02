// A running app's window is reused. Give every call its own bundle in the folder
// the backend enumerates, and keep it alive for late activations.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

export function fixtures({ bin, env }) {
  const root = join(env.HOME, "Applications")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "MacQA-"))
  const close = () => rmSync(dir, { force: true, recursive: true })
  try {
    const prefix = basename(dir)
    const events = join(dir, "events")
    writeFileSync(events, "")
    for (let i = 1; i <= 6; i++) {
      const name = `${prefix}-${i}`
      const contents = join(dir, name + ".app", "Contents")
      mkdirSync(join(contents, "MacOS"), { recursive: true })
      copyFileSync(join(bin, "qa-open"), join(contents, "MacOS", "qa-open"))
      writeFileSync(join(contents, "Info.plist"), `<plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>org.macqa.${name}</string>
        <key>CFBundleExecutable</key><string>qa-open</string>
        <key>CFBundleName</key><string>${name}</string>
        <key>CFBundlePackageType</key><string>APPL</string>
      </dict></plist>`)
    }
    return { prefix, events, close }
  } catch (error) {
    close()
    throw error
  }
}
