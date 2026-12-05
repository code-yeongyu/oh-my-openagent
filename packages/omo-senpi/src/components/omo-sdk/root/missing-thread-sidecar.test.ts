import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Exercise the real principal and call gates bundled outside their source package, with a missing or broken private sidecar.
for (const mode of ["missing", "throws"] as const)
  test(`a ${mode} thread sidecar never turns a denied connector call into an import exception`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "denied-connector-"))
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ type: "module", imports: { "#omo-thread-session-runtime": "./client.js" } }),
      )
      if (mode === "throws") writeFileSync(join(dir, "client.js"), "throw Error('private-path-canary')")
      const src = join(dir, "probe.ts")
      writeFileSync(
        src,
        `import {assembleThreadFacade} from ${JSON.stringify(join(import.meta.dir, "../thread-assembly.ts"))};const {root}=assembleThreadFacade({env:{HOME:${JSON.stringify(dir)}},cwd:${JSON.stringify(dir)},agentDir:${JSON.stringify(dir)},principal:{kind:'connector',binding:'binding-1'}});try {const t=root.threads, calls=[t.read({thread:'self'}),t.read({thread:'peer'}),t.handoff({thread:'peer',message:'x',match:'fuzzy'}),t.handoff({thread:'peer',message:'x',match:'exact'}),t.create({permission_preset:'full-access'})];console.log(JSON.stringify((await Promise.all(calls)).map(a=>a.error.code)))}finally{await root.dispose()}`,
      )
      const built = await Bun.build({
        entrypoints: [src],
        target: "bun",
        format: "esm",
        external: ["#omo-thread-session-runtime"],
        outdir: dir,
      })
      expect(built.success).toBe(true)
      const proc = Bun.spawn([process.execPath, join(dir, "probe.js")], { cwd: dir, stdout: "pipe", stderr: "pipe" })
      const [out, err, exit] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect({ exit, err }).toEqual({ exit: 0, err: "" })
      expect(JSON.parse(out)).toEqual([
        "caller_context_missing",
        "sender_not_allowed",
        "not_found",
        "sender_not_allowed",
        "scope_denied",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
