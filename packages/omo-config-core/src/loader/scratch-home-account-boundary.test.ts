import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"

// Bun's userInfo().homedir follows HOME, so a run with a scratch HOME (CI boxes, `env -i` suites, sandboxes) used to
// lose the account-home boundary and load the account's ~/.omo/omo.jsonc as a PROJECT layer. Only a fresh process with
// HOME set before start shows it; the account's files are never touched, the walk reads a fake filesystem.
test.skipIf(process.platform === "win32")(
  "#given a Bun process started with a scratch HOME #when it walks project config up from a directory inside the account home #then the account home's .omo is never a project layer",
  () => {
    const scratchHome = mkdtempSync(join(tmpdir(), "omo-scratch-home-"))
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: scratchHome }
      delete env.USERPROFILE
      const accountHome = spawnSync("node", ["-e", `process.stdout.write(require("node:os").userInfo().homedir)`], {
        env,
        encoding: "utf8",
        windowsHide: true,
      }).stdout
      expect(accountHome).not.toBe(scratchHome)

      const pathsModule = JSON.stringify(join(import.meta.dirname, "paths.ts"))
      const script = `
        import { join } from "node:path"
        import { findProjectConfigPathsFarthestFirst, resolveHomeDir } from ${pathsModule}
        const accountHome = ${JSON.stringify(accountHome)}
        const existing = new Set([join(accountHome, ".omo"), join(accountHome, ".omo", "omo.jsonc")])
        const fileSystem = {
          existsSync: (path) => existing.has(path),
          lstatSync: () => ({ isSymbolicLink: () => false }),
          readFileSync: () => "{}",
        }
        const found = findProjectConfigPathsFarthestFirst(join(accountHome, "work", "project"), resolveHomeDir(process.env), fileSystem)
        process.stdout.write(JSON.stringify(found))
      `
      const walk = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8", windowsHide: true })
      expect(walk.stderr).toBe("")

      expect(JSON.parse(walk.stdout)).toEqual([])
    } finally {
      rmSync(scratchHome, { recursive: true, force: true })
    }
  },
)
