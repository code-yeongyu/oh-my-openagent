import { expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Node resolution from a staged consumer package, not TypeScript's source import map.
test("the published SDK's private session alias resolves the shipped sidecar", async () => {
  const temp = mkdtempSync(join(tmpdir(), "omo-sdk-private-import-"))
  try {
    const pack = join(temp, "node_modules", "omo-ai"),
      root = join(import.meta.dir, "..")
    mkdirSync(join(pack, "bin/lib"), { recursive: true })
    cpSync(join(root, "package.json"), join(pack, "package.json"))
    cpSync(join(root, "bin/lib/omo-sdk.generated.js"), join(pack, "bin/lib/omo-sdk.generated.js"))
    mkdirSync(join(pack, "plugin/extensions"), { recursive: true })
    cpSync(
      join(root, "../omo-senpi/plugin/extensions/omo-thread-client.js"),
      join(pack, "plugin/extensions/omo-thread-client.js"),
    )
    cpSync(join(root, "../omo-senpi/plugin/package.json"), join(pack, "plugin/package.json"))
    const probe = join(pack, "bin/lib/probe.mjs")
    writeFileSync(
      probe,
      `import {createOmoSdk} from 'omo-ai/sdk';import {fileURLToPath} from 'node:url';import {existsSync} from 'node:fs';const url=import.meta.resolve('#omo-thread-session-runtime');if(!url.endsWith('/plugin/extensions/omo-thread-client.js')||!existsSync(fileURLToPath(url))||typeof createOmoSdk!=='function')throw Error('incorrect package mapping');console.log('package-map-ok')`,
    )
    const proc = Bun.spawn(["node", probe], { cwd: temp, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect({ code, err, out: out.trim() }).toEqual({ code: 0, err: "", out: "package-map-ok" })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
