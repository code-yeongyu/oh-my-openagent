import { expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { fixture } from "../test-fixture"

test("Node-hosted caller clones with cp", async () => {
  const f = await fixture(),
    module = join(f.root, "reflink.mjs"),
    merged = join(f.root, "merged")
  await writeFile(join(f.repoRoot, "content"), "source")
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "reflink.ts")],
    target: "node",
  })
  expect(built.success).toBe(true)
  await writeFile(module, await built.outputs[0]!.text())
  const script = `
    import { ReflinkBackend } from ${JSON.stringify(pathToFileURL(module).href)};
    import { cp } from 'node:fs/promises';
    import { join } from 'node:path';
    const calls = [];
    const io = { platform: 'linux', which: () => true, device: async () => 1,
      run: async (argv, cwd) => {
        const [name, target] = argv.slice(-2);
        await cp(join(cwd, name), calls.push(argv) === 1 ? join(cwd, target) : join(target, name));
        return { code: 0, stdout: '', stderr: '' };
      } };
    const backend = new ReflinkBackend(io);
    const lower = ${JSON.stringify(f.repoRoot)}, merged = ${JSON.stringify(merged)};
    if (!(await backend.probe(lower, { id: 'node', baseDir: ${JSON.stringify(f.root)}, crossDevice: false })).available) throw new Error('probe unavailable');
    await backend.start(lower, merged, { id: 'node', baseDir: ${JSON.stringify(f.root)}, crossDevice: false });
    console.log(JSON.stringify(calls.at(-1)));
  `
  const { stdout } = await promisify(execFile)("node", ["--input-type=module", "-e", script], { timeout: 10000 })
  expect(JSON.parse(stdout.trim())).toEqual(["cp", "-a", "--reflink=always", "--", "content", merged])
  expect(await readFile(join(merged, "content"), "utf8")).toBe("source")
})
