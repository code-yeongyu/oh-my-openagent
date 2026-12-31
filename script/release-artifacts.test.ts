import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const CAPABILITIES = "omo-runtime-capabilities.json"
const CAPABILITIES_BYTES = '{"keychainHandoff":1}\n'

test.each(["darwin-x64", "linux-x64", "windows-arm64"])(
  "#given a %s artifact #then verify its producer id, file set and bytes before staging",
  (target) => {
    const root = mkdtempSync(join(tmpdir(), "release-artifacts-"))
    try {
      const output = join(root, "output")
      const name = "release-binary-" + target
      const dir = join(root, name)
      const file = join(dir, "omo-" + target + (target.startsWith("windows") ? ".exe" : ""))
      mkdirSync(dir)
      writeFileSync(file, "launcher")
      writeFileSync(join(dir, CAPABILITIES), CAPABILITIES_BYTES)
      const invoke = (args: string[], records: unknown = []) =>
        spawnSync("node", [join(import.meta.dir, "../.github/scripts/release-artifacts.mjs"), ...args], {
          encoding: "utf8",
          cwd: root,
          env: { ...process.env, GITHUB_OUTPUT: output, RECORDS: JSON.stringify(records) },
        })
      const record = invoke(["record", target, "123", name, dir])
      expect(record.status, record.stderr).toBe(0)
      const descriptor = JSON.parse(readFileSync(output, "utf8").trim().split("=")[1])
      expect(descriptor.id).toBe("123")
      const verify = (records: unknown = [descriptor]) => invoke(["verify", dir], records)
      expect(verify().status).toBe(0)
      expect(verify([]).status).toBe(1)
      expect(verify([{ ...descriptor, id: "" }]).status).toBe(1)
      expect(verify([{ ...descriptor, name: "release-binary-other" }]).status).toBe(1)
      writeFileSync(join(dir, "omo-extra"), "other")
      expect(verify().status).toBe(1)
      rmSync(join(dir, "omo-extra"))
      writeFileSync(join(dir, CAPABILITIES), '{"keychainHandoff":2}\n')
      expect(verify().status).toBe(1)
      writeFileSync(join(dir, CAPABILITIES), CAPABILITIES_BYTES)
      rmSync(join(dir, CAPABILITIES))
      expect(verify().status).toBe(1)
      const missingCapabilities = invoke(["record", target, "123", name, dir])
      expect(missingCapabilities.status).toBe(1)
      writeFileSync(join(dir, CAPABILITIES), CAPABILITIES_BYTES)
      writeFileSync(file, "changed")
      expect(verify().status).toBe(1)
      rmSync(file)
      expect(verify().status).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
