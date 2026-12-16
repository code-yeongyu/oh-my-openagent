import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("#given caller XDG files #when running tests from omo-opencode #then cleanup leaves them alone (#16987)", () => {
  // given
  const home = mkdtempSync(join(tmpdir(), "opencode-caller-"))
  try {
    const cache = join(home, "cache")
    const data = join(home, "data")
    const dirs = [join(cache, "oh-my-opencode"), join(data, "opencode", "storage", "rules-injector")]
    for (const dir of dirs) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "keep"), "caller")
    }

    // when
    const result = spawnSync(process.execPath, ["test", "./src/shared/plugin-identity.test.ts"], {
      cwd: join(import.meta.dir, "../packages/omo-opencode"),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: data,
        XDG_STATE_HOME: join(home, "state"),
        XDG_RUNTIME_DIR: join(home, "run"),
      },
      encoding: "utf8",
      timeout: 30_000,
    })

    // then
    expect(result.status, result.stderr).toBe(0)
    expect(dirs.filter((dir) => !existsSync(join(dir, "keep")))).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 40_000)
