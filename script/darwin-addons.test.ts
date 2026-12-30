import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { linkSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fetchAddons, replaceAddon, stageAddons, verifyStagedAddons } from "../.github/scripts/darwin-addons"
import { verifyRuntime } from "../.github/scripts/darwin-runtime-verify"
import { removeTempRoot } from "./remove-temp-root"

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "darwin-addons-"))
})
afterEach(() => removeTempRoot(root))

const grep = "native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node"
const pty = "native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node"
const tui = "native/darwin/prebuilds/darwin-arm64/darwin-platform.node"
const x64 = (path: string) => path.replaceAll("arm64", "x64")

async function archives() {
  const entries: Record<string, unknown[]> = {}
  const registry = new Map<string, Uint8Array>()
  for (const [name, alias, path] of [
    ["senpi", "@code-yeongyu/senpi", grep],
    ["senpi-pty", "@earendil-works/pi-pty", pty],
    ["senpi-tui", "@earendil-works/pi-tui", tui],
  ]) {
    const files = {
      [`package/${path}`]: path,
      [`package/${x64(path)}`]: x64(path),
      "package/linux/other.node": "other",
    }
    const bytes = await new Bun.Archive(files, { compress: "gzip" }).bytes()
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64")
    entries[alias] = [`@code-yeongyu/${name}@1.2.3-4`, "", {}, integrity]
    registry.set(`https://registry.npmjs.org/@code-yeongyu/${name}/-/${name}-1.2.3-4.tgz`, bytes)
  }
  const request = async (url: string) => {
    const data = registry.get(url)
    if (!data) throw new Error("Unexpected URL " + url)
    return new Response(data)
  }
  return { lock: JSON.stringify({ packages: entries }), request }
}

describe("Darwin release addons", () => {
  test("#given aliased lock entries #then all six Darwin files are selected only from verified archives", async () => {
    const { lock, request } = await archives()
    await expect(fetchAddons(lock, root, async () => new Response("bad archive"))).rejects.toThrow("integrity")
    const signed = join(root, "signed")
    await fetchAddons(lock, signed, request)
    const paths = [grep, pty, tui, x64(grep), x64(pty), x64(tui)]
    expect(
      [...new Bun.Glob("**/*").scanSync({ cwd: signed, onlyFiles: true })]
        .map((path) => path.replaceAll("\\", "/"))
        .sort(),
    ).toEqual(paths.sort())
    for (const path of paths) expect(readFileSync(join(signed, path), "utf8")).toBe(path)
    const installed: Record<string, string> = {}
    for (const [name, path] of [
      ["senpi", grep],
      ["senpi-pty", pty],
      ["senpi-tui", tui],
    ]) {
      installed[name] = join(root, "installed", name)
      for (const file of [path, x64(path)]) await Bun.write(join(installed[name], file), "unsigned")
    }
    const unsigned = Buffer.alloc(32)
    unsigned.writeUInt32LE(0xfeedfacf)
    writeFileSync(join(signed, grep), unsigned)
    expect(() => stageAddons(signed, installed)).toThrow("no code signature")
    await Bun.write(join(installed["senpi-tui"], "native/darwin/extra.node"), "extra")
    expect(() => stageAddons(signed, installed)).toThrow("extra.node")
  })

  test("#given a hard-linked prebuild #when replaced #then the store retains its original bytes", () => {
    const store = join(root, "store")
    const target = join(root, "target")
    const signed = join(root, "signed")
    writeFileSync(store, "unsigned")
    writeFileSync(signed, "signed")
    linkSync(store, target)
    replaceAddon(signed, target)
    expect(readFileSync(store, "utf8")).toBe("unsigned")
    expect(readFileSync(target, "utf8")).toBe("signed")
  })

  test("#given an arm64 payload #then both TUI architectures and only the signed target prebuilds reach the manifest", async () => {
    const { lock, request } = await archives()
    await fetchAddons(lock, root, request)
    const entries = [grep, pty, tui, x64(tui)].map((relPath) => ({
      relPath,
      sha256: createHash("sha256").update(relPath).digest("hex"),
    }))
    const verify = (files: typeof entries) => verifyStagedAddons(root, files, [grep, pty])
    verify(entries)
    expect(() => verify(entries.slice(0, -1))).toThrow(x64(tui))
    expect(() => verify([...entries, { relPath: x64(pty), sha256: "" }])).toThrow(x64(pty))
    expect(() => verify([{ relPath: grep, sha256: "unsigned" }, ...entries.slice(1)])).toThrow("differs")
  })

  test("#when unpacked #then every Mach-O reaches verification, including nested non-executables", async () => {
    await Bun.write(join(root, "README"), "plain text")
    await expect(verifyRuntime(root, () => {})).rejects.toThrow("No Mach-O")
    await Bun.write(join(root, "omo"), Buffer.from("cffaedfe", "hex"))
    await Bun.write(join(root, ".hidden/helper"), Buffer.from("cafebabe", "hex"))
    await Bun.write(join(root, x64(tui)), Buffer.from("cffaedfe", "hex"))
    const checked: string[] = []
    await verifyRuntime(root, (file) => checked.push(relative(root, file).replaceAll("\\", "/")))
    expect(checked.sort()).toEqual([".hidden/helper", x64(tui), "omo"])
    await expect(
      verifyRuntime(root, () => {
        throw new Error("wrong team")
      }),
    ).rejects.toThrow("wrong team")
  })
})
