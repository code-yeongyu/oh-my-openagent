import { expect, test } from "bun:test"

// The account home lookup is a native `userInfo()` call that every importer of the config core
// would otherwise pay at module evaluation; it must run only when a caller resolves config paths.
test(
  "#given a cold config core #when its root index loads #then the account home lookup waits for the first path resolution",
  async () => {
    const entry = new URL("./index.ts", import.meta.url).href
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { createRequire } from "node:module"
      const require = createRequire(import.meta.url)
      const os = require("node:os")
      const userInfo = os.userInfo
      let calls = 0
      os.userInfo = function patchedUserInfo(...args) {
        calls += 1
        return userInfo.apply(os, args)
      }
      const core = await import(${JSON.stringify(entry)})
      const callsAfterImport = calls
      core.resolveOmoConfigPaths({ cwd: process.cwd(), env: {} })
      console.log(JSON.stringify({ callsAfterImport, callsAfterResolve: calls }))
      `,
      ],
      { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe", timeout: 10000 },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({ callsAfterImport: 0, callsAfterResolve: 1 })
  },
  { timeout: 15000 },
)
