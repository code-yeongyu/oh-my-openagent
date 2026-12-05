import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeClaims } from "./writes"

test.skipIf(process.platform === "win32")(
  "foreign file claims use filesystem identity within the workspace; opaque refs stay distinct",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-root-"))
    try {
      const ws = join(dir, "work")
      mkdirSync(ws)
      const file = join(ws, "File")
      writeFileSync(file, "")
      writeFileSync(join(dir, "elsewhere"), "")
      symlinkSync(file, join(ws, "alias"))
      symlinkSync(join(dir, "elsewhere"), join(ws, "escape"))
      const expected = realpathSync(file)
      expect(await writeClaims(ws, ["File", "./alias", "ref:branch/task", file])).toEqual(
        [expected, "ref:branch/task"].sort(),
      )
      for (const value of ["../elsewhere", "escape", "missing"]) {
        expect(
          await writeClaims(ws, [value]).then(
            () => "allowed",
            () => "denied",
          ),
        ).toBe("denied")
      }
      if (existsSync(join(ws, "file"))) {
        expect(await writeClaims(ws, ["file"])).toEqual([expected])
      } else {
        writeFileSync(join(ws, "file"), "")
        expect(await writeClaims(ws, ["file", "File"])).toHaveLength(2)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
