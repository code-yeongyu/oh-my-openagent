import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const native = resolve(import.meta.dir, "..")
const commands = {
  daemon: ["run", "adopt", "status", "stop", "handoff", "gc", "rollback-prepare"],
  host: ["ensure", "handoff", "status", "stop", "gc", "shard-path", "session"],
}

// On win32 the daemon refuses before it reads options (exit 4: no unix socket, docs/reference/omo-daemon.md), and the
// engine's own host ensure/handoff does not refuse an unknown option there (#15312), so those rows are POSIX contracts.
const win32 = process.platform === "win32"
for (const [family, verb] of [
  ["daemon", "run"],
  ["daemon", "handoff"],
  ["host", "ensure"],
  ["host", "handoff"],
]) {
  test.skipIf(win32 && family === "host")(`${family} ${verb} refuses an unknown flag with usage`, () => {
    const home = mkdtempSync(join(tmpdir(), "bad-host-option-"))
    try {
      const result = spawnSync("node", [join(native, "bin/omo.js"), family, verb, "--typo"], {
        cwd: home,
        encoding: "utf8",
        env: { HOME: home, PATH: process.env.PATH, OMO_RUNTIME: "node" },
      })
      if (win32) {
        expect(result.status, result.stderr).toBe(4)
        expect(result.stderr).toContain("win32")
        return
      }
      expect(result.status, result.stderr).toBe(2)
      expect(result.stderr.toLowerCase()).toContain("usage:")
      expect(result.stderr).toContain("--typo")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}

for (const entry of ["npm", "compiled"]) {
  for (const [family, verbs] of Object.entries(commands)) {
    for (const verb of verbs) {
      test(`${entry}: ${family} ${verb} answers help before runtime selection or trust`, () => {
        const home = mkdtempSync(join(tmpdir(), "host-help-"))
        try {
          const credentials = join(home, ".omo", "credentials.json")
          mkdirSync(join(home, ".omo"))
          const guard = join(home, "guard.cjs")
          writeFileSync(
            guard,
            `
        const deny = () => { process.stderr.write("UNEXPECTED HOST I/O\\n"); process.exit(79) }
        const cp = require("node:child_process")
        for (const name of ["spawn", "spawnSync", "exec", "execFile", "fork"]) cp[name] = deny
        require("node:net").Socket.prototype.connect = deny
        process.execve = deny
        require("node:module").syncBuiltinESMExports()
        if (!process.versions.bun) require("node:module").registerHooks({
          load(url, context, nextLoad) {
            if (url.includes("/bin/lib/")) process.stderr.write("LOAD " + url.split("/").pop() + "\\n")
            return nextLoad(url, context)
          },
        })
      `,
          )
          const invoke = (...args: string[]) =>
            spawnSync(
              entry === "npm" ? "node" : process.execPath,
              entry === "npm"
                ? ["--require", guard, join(native, "bin/omo.js"), ...args]
                : ["--preload", guard, join(native, "compile-entry.ts"), ...args],
              {
                cwd: home,
                encoding: "utf8",
                env: {
                  HOME: home,
                  USERPROFILE: home,
                  PATH: process.env.PATH,
                  OMO_RUNTIME: "bun",
                  OMO_EXTRA_CA_CERTIFICATES: "invalid-relative-path",
                },
              },
            )
          for (const args of [
            [family, verb, "--json", "--help"],
            [family, "-h", verb],
          ]) {
            writeFileSync(
              credentials,
              JSON.stringify({ signingPrivateKey: "synthetic", sealingPrivateKey: "synthetic" }),
            )
            const result = invoke(...args)
            expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0)
            expect(result.stdout).toContain(`usage: omo ${family}`)
            if (entry === "npm") {
              expect(result.stderr).toContain("LOAD host-help.js")
              expect(result.stderr).not.toMatch(/LOAD (?:launcher|remote-attach-launch|setup-import)\.js/)
            }
            expect(result.stderr).not.toContain("UNEXPECTED HOST I/O")
            expect(result.stderr).not.toContain("omo login")
            expect(existsSync(credentials)).toBe(false)
          }
        } finally {
          rmSync(home, { recursive: true, force: true })
        }
      })
    }
  }
}
