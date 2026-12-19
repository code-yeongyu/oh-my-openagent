import { afterEach, expect, it } from "bun:test"
import { createRepo, removeTempDirs, run, writeFiles } from "./hooks.test-support"

afterEach(removeTempDirs)

it.skipIf(process.platform === "win32")(
  "pre-commit accepts large staged memory markdown without broken pipe diagnostics when SIGPIPE is ignored",
  async () => {
    // given
    const dir = await createRepo()
    const path = "reference/notes.md"
    const body = "The garden path follows the river.\n".repeat(16_384)
    await writeFiles(dir, { [path]: `---\ndescription: "Garden notes"\n---\n\n${body}` })
    expect((await run(["git", "add", "--", path], dir)).code).toBe(0)

    // when
    const result = await run(["sh", "-c", "trap '' PIPE && exec .git/hooks/pre-commit"], dir, { LC_ALL: "C" })

    // then
    expect(result.code).toBe(0)
    expect(result.stderr).not.toMatch(/broken pipe/i)
  },
)
