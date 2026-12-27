import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { join } from "node:path"

// The real thing: the superuser changes a person's Codex config. Runs where sudo needs no password, as on hosted CI, or
// as the superuser itself.
const isRoot = process.getuid?.() === 0
const sudo = isRoot || (process.platform !== "win32" && spawnSync("sudo", ["-n", "true"]).status === 0)
const trial = join(import.meta.dir, "__fixtures__", "superuser-config-trial.mjs")

describe.skipIf(!sudo)("a person's Codex config changed by the superuser", () => {
  test.each([
    ["the installer", process.execPath],
    ["the hook", "node"],
  ])(
    "#given real files and links #when %s runs under sudo #then only what the person could change is changed",
    (name, runtime) => {
      const which = spawnSync("sh", ["-c", 'command -v "$0"', runtime], { encoding: "utf8" }).stdout.trim()
      const command = [which, trial, name === "the hook" ? "hook" : "installer"]
      const result = isRoot
        ? spawnSync(command[0] ?? "", command.slice(1), { encoding: "utf8" })
        : spawnSync("sudo", ["-n", ...command], { encoding: "utf8" })

      expect(result.status, result.stderr).toBe(0)
      const refused = expect.stringContaining("without sudo")
      expect(JSON.parse(result.stdout)).toEqual({
        "new config": { config: "person 600", answer: "ok" },
        "own config": { config: "person 600", answer: "ok" },
        "own link to an own file": { config: "person 600", link: true, answer: "ok" },
        "the superuser's link to an own file": { config: "person 600", link: true, answer: "ok" },
        "own link to the superuser's file": { config: "superuser 600", unchanged: true, answer: refused },
        "own folder link to the superuser's folder": { config: "superuser 644", unchanged: true, answer: refused },
        "config only the superuser can read": { config: "superuser 600", unchanged: true, answer: refused },
        "what an earlier run left": { config: "person 600", backup: "person 600", answer: "ok" },
        "a project's own config": { config: "person 664", answer: "ok" },
        "a project's link to the superuser's file": { config: "superuser 644", unchanged: true, answer: refused },
        rights: "superuser",
      })
    },
  )
})
