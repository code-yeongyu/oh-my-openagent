import { expect, test } from "bun:test"
import { access, chmod, link, mkdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixture } from "../test-fixture"
import { removeClone } from "./remove-clone"

test.skipIf(process.platform === "win32")(
  "a clone with folders nobody may write to is removed, and links keep their mode",
  async () => {
    const { root, repoRoot } = await fixture()
    const clone = join(root, "clone")
    await writeFile(join(repoRoot, "file"), "source", { mode: 0o444 })
    await mkdir(join(clone, "module", "inner"), { recursive: true })
    await link(join(repoRoot, "file"), join(clone, "module", "inner", "file"))
    await chmod(join(clone, "module", "inner"), 0o555)
    await chmod(join(clone, "module"), 0o555)
    await removeClone(clone)
    await expect(access(clone)).rejects.toThrow()
    expect((await stat(join(repoRoot, "file"))).mode & 0o777).toBe(0o444)
  },
)
