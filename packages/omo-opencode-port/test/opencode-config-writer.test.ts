import { afterEach, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseJsoncObject } from "../src/kernel/config.ts"
import {
  mergeOpencodeBlockIntoText,
  OpencodeConfigWriteError,
  RefusedForeignShimError,
  removeDropInShim,
  upsertPluginSpecIntoText,
  writeOpencodeConfigFile,
} from "../src/kernel/opencode-config-writer.ts"
import { locateTopLevelKeySpan } from "../src/kernel/jsonc.ts"
import { runCli } from "../src/cli/main.ts"

const PACKAGE_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."))

const tmpDirs: string[] = []

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sliceOf(text: string, key: string): string {
  const span = locateTopLevelKeySpan(text, key)
  if (span === undefined) throw new Error(`no top-level span for ${key}`)
  return text.slice(span.valueStart, span.valueEnd)
}

describe("locateTopLevelKeySpan", () => {
  it("#given nested same-name keys, strings with braces, and fake keys in comments #when locating #then only the top-level value spans are returned", () => {
    const text = [
      "{",
      '  // "plugin": ["fake"]',
      '  "nested": { "plugin": ["inner"], "opencode": { "x": "} {" } },',
      '  "s": "} { \\"plugin\\": []",',
      '  "plugin": ["outer"],',
      '  "opencode": { "a": 1 }',
      "}",
      "",
    ].join("\n")
    expect(sliceOf(text, "plugin")).toBe('["outer"]')
    expect(parseJsoncObject(sliceOf(text, "opencode"))).toEqual({ a: 1 })
    expect(sliceOf(text, "s")).toBe('"} { \\"plugin\\": []"')
  })

  it("#given string and literal values #when locating #then spans cover exactly the value tokens", () => {
    const text = '{"model": "x{y}", "n": 42, "flag": true}\n'
    expect(sliceOf(text, "model")).toBe('"x{y}"')
    expect(sliceOf(text, "n")).toBe("42")
    expect(sliceOf(text, "flag")).toBe("true")
  })

  it("#given a key that only exists nested #when locating #then the result is undefined", () => {
    const text = '{"outer": { "plugin": ["inner"] } }\n'
    expect(locateTopLevelKeySpan(text, "plugin")).toBeUndefined()
    expect(locateTopLevelKeySpan(text, "missing")).toBeUndefined()
  })
})

describe("mergeOpencodeBlockIntoText", () => {
  it("#given no opencode key #when merging #then the block is inserted first and existing keys survive", () => {
    const text = '{\n  // keep me\n  "model": "m1"\n}\n'
    const out = mergeOpencodeBlockIntoText(text, { feature: { enabled: true } }, { prefer: "incoming" })
    const doc = parseJsoncObject(out)
    expect(doc?.["model"]).toBe("m1")
    expect(doc?.["opencode"]).toEqual({ feature: { enabled: true } })
    expect(out).toContain("// keep me")
    expect(out.indexOf('"opencode"')).toBeLessThan(out.indexOf('"model"'))
  })

  it("#given a missing file shape {} #when merging #then the document holds only the block", () => {
    const out = mergeOpencodeBlockIntoText("{}\n", { a: 1 }, { prefer: "existing" })
    expect(parseJsoncObject(out)).toEqual({ opencode: { a: 1 } })
  })

  it("#given an existing block and comments outside its span #when merging with either preference #then outside comments survive and the inside comment is lost", () => {
    const text = [
      "{",
      "  // header comment",
      '  "opencode": {',
      "    // inside comment",
      '    "a": 1,',
      '    "c": 3',
      "  },",
      '  "model": "m" // trailing comment',
      "}",
      "",
    ].join("\n")
    const existingWins = mergeOpencodeBlockIntoText(text, { a: 9, b: 2 }, { prefer: "existing" })
    expect(parseJsoncObject(existingWins)?.["opencode"]).toEqual({ a: 1, b: 2, c: 3 })
    const incomingWins = mergeOpencodeBlockIntoText(text, { a: 9, b: 2 }, { prefer: "incoming" })
    expect(parseJsoncObject(incomingWins)?.["opencode"]).toEqual({ a: 9, b: 2, c: 3 })
    for (const out of [existingWins, incomingWins]) {
      expect(out).toContain("// header comment")
      expect(out).toContain("// trailing comment")
      expect(out).not.toContain("// inside comment")
      expect(parseJsoncObject(out)?.["model"]).toBe("m")
    }
  })

  it("#given nested records on both sides #when preferring existing #then deep merge keeps existing leaves and adds incoming ones", () => {
    const text = '{"opencode": { "db": { "host": "old", "port": 1 } } }\n'
    const out = mergeOpencodeBlockIntoText(text, { db: { port: 2, user: "u" } }, { prefer: "existing" })
    expect(parseJsoncObject(out)?.["opencode"]).toEqual({ db: { host: "old", port: 1, user: "u" } })
  })

  it("#given no prefer option #when merging #then it throws instead of guessing", () => {
    const bad = mergeOpencodeBlockIntoText as unknown as (
      t: string,
      b: Record<string, unknown>,
      o?: { prefer: "existing" | "incoming" },
    ) => string
    expect(() => bad("{}", { a: 1 })).toThrow("prefer")
  })
})

describe("upsertPluginSpecIntoText", () => {
  it("#given no plugin key #when upserting #then plugin is inserted first with only the spec", () => {
    const text = '{\n  "model": "m1"\n}\n'
    const out = upsertPluginSpecIntoText(text, "/abs/pkg")
    const doc = parseJsoncObject(out)
    expect(doc?.["plugin"]).toEqual(["/abs/pkg"])
    expect(doc?.["model"]).toBe("m1")
    expect(out.indexOf('"plugin"')).toBeLessThan(out.indexOf('"model"'))
  })

  it("#given an existing plugin array with foreign entries #when upserting #then the spec is appended and comments outside the array survive", () => {
    const text = '{\n  // header\n  "plugin": ["other", ["tuple-other", { "x": 1 }]] // after array\n}\n'
    const out = upsertPluginSpecIntoText(text, "/abs/pkg")
    expect(parseJsoncObject(out)?.["plugin"]).toEqual(["other", ["tuple-other", { x: 1 }], "/abs/pkg"])
    expect(out).toContain("// header")
    expect(out).toContain("// after array")
  })

  it("#given a trailing comma in the plugin array #when upserting #then the spec is appended and the result still parses", () => {
    const out = upsertPluginSpecIntoText('{ "plugin": ["a",] }\n', "/abs/pkg")
    expect(parseJsoncObject(out)?.["plugin"]).toEqual(["a", "/abs/pkg"])
  })

  it("#given our own tuple entry #when upserting with a match value #then the tuple is replaced by the single spec entry", () => {
    const text = '{ "plugin": [["/old/pkg", { "verbose": true }], "other"] }\n'
    const out = upsertPluginSpecIntoText(text, "/abs/pkg", { matchValues: ["/old/pkg"] })
    expect(parseJsoncObject(out)?.["plugin"]).toEqual(["/abs/pkg", "other"])
  })

  it("#given a comment inside the array before our entry #when replacing surgically #then the comment survives", () => {
    const text = '{ "plugin": [/* keep */ "/old/pkg", "other"] }\n'
    const out = upsertPluginSpecIntoText(text, "/abs/pkg", { matchValues: ["/old/pkg"] })
    expect(parseJsoncObject(out)?.["plugin"]).toEqual(["/abs/pkg", "other"])
    expect(out).toContain("/* keep */")
  })

  it("#given a spec tuple #when upserting #then the tuple entry is written verbatim", () => {
    const out = upsertPluginSpecIntoText("{}", ["/abs/pkg", { verbose: true }])
    expect(parseJsoncObject(out)?.["plugin"]).toEqual([["/abs/pkg", { verbose: true }]])
  })

  it("#given duplicate own entries #when upserting #then a single spec entry remains", () => {
    const out = upsertPluginSpecIntoText('{ "plugin": ["/abs/pkg", "other", "/abs/pkg"] }\n', "/abs/pkg")
    expect(parseJsoncObject(out)?.["plugin"]).toEqual(["/abs/pkg", "other"])
  })
})

describe("writeOpencodeConfigFile", () => {
  it("#given a missing file in a missing directory #when writing #then the file is created from the empty document with no backup", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "nested", "opencode.json")
    let seen = ""
    const result = writeOpencodeConfigFile(path, (text) => {
      seen = text
      return upsertPluginSpecIntoText(text, "/abs/pkg")
    })
    expect(seen).toBe("{}\n")
    expect(result.changed).toBe(true)
    expect(result.backupPath).toBeUndefined()
    expect(parseJsoncObject(readFileSync(path, "utf8"))?.["plugin"]).toEqual(["/abs/pkg"])
  })

  it("#given an existing file #when writing with an injected clock #then a timestamped backup holds the previous content", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "opencode.json")
    const original = '{\n  "model": "m1"\n}\n'
    writeFileSync(path, original)
    const result = writeOpencodeConfigFile(path, (text) => upsertPluginSpecIntoText(text, "/abs/pkg"), {
      now: () => "2026-01-02T03:04:05.000Z",
    })
    const expectedBackup = `${path}.bak-omoport-2026-01-02T03-04-05-000Z`
    expect(result).toEqual({ changed: true, backupPath: expectedBackup })
    expect(readFileSync(expectedBackup, "utf8")).toBe(original)
    expect(parseJsoncObject(readFileSync(path, "utf8"))?.["plugin"]).toEqual(["/abs/pkg"])
    expect(readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  it("#given an identity mutate #when writing #then nothing is written and no backup is made", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "opencode.json")
    writeFileSync(path, '{"model": "m1"}\n')
    const past = new Date("2020-01-01T00:00:00.000Z")
    utimesSync(path, past, past)
    const result = writeOpencodeConfigFile(path, (text) => text)
    expect(result).toEqual({ changed: false })
    expect(statSync(path).mtime.getTime()).toBe(past.getTime())
    expect(readdirSync(dir)).toEqual(["opencode.json"])
  })

  it("#given a mutate returning malformed text #when writing #then a typed error throws before the file is touched", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "opencode.json")
    writeFileSync(path, '{"model": "m1"}\n')
    expect(() => writeOpencodeConfigFile(path, () => "{not json")).toThrow(OpencodeConfigWriteError)
    expect(readFileSync(path, "utf8")).toBe('{"model": "m1"}\n')
    expect(readdirSync(dir)).toEqual(["opencode.json"])
  })

  it("#given backup disabled #when writing #then no backup file is made", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "opencode.json")
    writeFileSync(path, "{}\n")
    const result = writeOpencodeConfigFile(path, () => '{"a": 1}\n', { backup: false })
    expect(result).toEqual({ changed: true })
    expect(readdirSync(dir)).toEqual(["opencode.json"])
  })

  it("#given an existing file with mode 0640 #when writing #then the mode is preserved", () => {
    const dir = makeTmpDir("omo-port-writer-")
    const path = join(dir, "opencode.json")
    writeFileSync(path, "{}\n", { mode: 0o640 })
    chmodSync(path, 0o640)
    writeOpencodeConfigFile(path, () => '{"a": 1}\n')
    expect(statSync(path).mode & 0o777).toBe(0o640)
  })
})

describe("removeDropInShim", () => {
  const ourShim = 'export { default } from "/somewhere/packages/omo-opencode-port/dist/index.js"\n'

  it("#given our drop-in shim #when removing #then the file is gone and the result is true", () => {
    const dir = makeTmpDir("omo-port-shim-")
    const path = join(dir, "omo-port.js")
    writeFileSync(path, ourShim)
    expect(removeDropInShim(path)).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it("#given a foreign file #when removing #then it refuses and the file is untouched", () => {
    const dir = makeTmpDir("omo-port-shim-")
    const path = join(dir, "omo-port.js")
    writeFileSync(path, "export const mine = true\n")
    expect(() => removeDropInShim(path)).toThrow(RefusedForeignShimError)
    expect(readFileSync(path, "utf8")).toBe("export const mine = true\n")
  })

  it("#given marker text without an export-from re-export #when removing #then it refuses", () => {
    const dir = makeTmpDir("omo-port-shim-")
    const path = join(dir, "omo-port.js")
    writeFileSync(path, "// omo-opencode-port/dist/index.js\nconsole.log(1)\n")
    expect(() => removeDropInShim(path)).toThrow(RefusedForeignShimError)
    expect(existsSync(path)).toBe(true)
  })

  it("#given a missing shim #when removing #then the result is false without throwing", () => {
    const dir = makeTmpDir("omo-port-shim-")
    expect(removeDropInShim(join(dir, "omo-port.js"))).toBe(false)
  })

  it("#given a custom expected marker #when removing #then a matching re-export is removed", () => {
    const dir = makeTmpDir("omo-port-shim-")
    const path = join(dir, "custom.js")
    writeFileSync(path, 'export { default } from "/somewhere/custom-marker.js"\n')
    expect(removeDropInShim(path, { expectedMarker: "custom-marker.js" })).toBe(true)
    expect(existsSync(path)).toBe(false)
  })
})

describe("setup install wiring", () => {
  const ourShim = 'export { default } from "/somewhere/packages/omo-opencode-port/dist/index.js"\n'

  function seedHome(configName: string, configText: string, shimText?: string): { home: string; configPath: string; shimPath: string } {
    const home = makeTmpDir("omo-port-setup-home-")
    const configDir = join(home, ".config", "opencode")
    mkdirSync(join(configDir, "plugin"), { recursive: true })
    const configPath = join(configDir, configName)
    writeFileSync(configPath, configText)
    const shimPath = join(configDir, "plugin", "omo-port.js")
    if (shimText !== undefined) writeFileSync(shimPath, shimText)
    return { home, configPath, shimPath }
  }

  it("#given a seeded global config and our shim #when setup runs for real under a TTY #then the spec is written with a backup and the shim is removed", () => {
    const original = '{\n  // keep\n  "model": "m1",\n  "plugin": ["other"]\n}\n'
    const { home, configPath, shimPath } = seedHome("opencode.json", original, ourShim)
    const result = runCli(["setup"], { isTTY: true, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("detect: run -")
    expect(result.lines).toContain(`setup install config: ${configPath}`)
    const backupLine = result.lines.find((line) => line.startsWith("setup install backup: "))
    expect(backupLine).toBeDefined()
    const backupPath = backupLine!.slice("setup install backup: ".length)
    expect(readFileSync(backupPath, "utf8")).toBe(original)
    expect(result.lines).toContain(`setup install shim removed: ${shimPath}`)
    const finalText = readFileSync(configPath, "utf8")
    expect(finalText).toContain("// keep")
    expect(parseJsoncObject(finalText)?.["plugin"]).toEqual(["other", PACKAGE_ROOT])
    expect(existsSync(shimPath)).toBe(false)
  })

  it("#given only an opencode.jsonc #when setup runs for real #then the jsonc file is the target and no json file is created", () => {
    const { home, configPath } = seedHome("opencode.jsonc", '{ "plugin": [] }\n')
    const result = runCli(["setup"], { isTTY: true, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(0)
    expect(result.lines).toContain(`setup install config: ${configPath}`)
    expect(parseJsoncObject(readFileSync(configPath, "utf8"))?.["plugin"]).toEqual([PACKAGE_ROOT])
    expect(existsSync(join(dirname(configPath), "opencode.json"))).toBe(false)
  })

  it("#given a foreign shim #when setup runs for real #then the shim is preserved with a warning line and the spec is still written", () => {
    const { home, configPath, shimPath } = seedHome("opencode.json", "{}\n", 'console.log("foreign")\n')
    const result = runCli(["setup"], { isTTY: true, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(0)
    const warning = result.lines.find((line) => line.includes("shim warning"))
    expect(warning).toBeDefined()
    expect(warning).toContain(shimPath)
    expect(warning).toContain("double-activation")
    expect(readFileSync(shimPath, "utf8")).toBe('console.log("foreign")\n')
    expect(parseJsoncObject(readFileSync(configPath, "utf8"))?.["plugin"]).toEqual([PACKAGE_ROOT])
  })

  it("#given no shim on disk #when setup runs for real #then the shim line reports absent", () => {
    const { home, shimPath } = seedHome("opencode.json", "{}\n")
    const result = runCli(["setup"], { isTTY: true, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(0)
    expect(result.lines).toContain(`setup install shim absent: ${shimPath}`)
  })

  it("#given setup already installed the spec #when setup runs again #then the config is unchanged and no second backup is made", () => {
    const { home, configPath } = seedHome("opencode.json", "{}\n")
    const deps = { isTTY: true, homeDir: home, env: { HOME: home } }
    const first = runCli(["setup"], deps)
    expect(first.code).toBe(0)
    const configDir = dirname(configPath)
    const backupsAfterFirst = readdirSync(configDir).filter((name) => name.includes(".bak-omoport-"))
    const second = runCli(["setup"], deps)
    expect(second.code).toBe(0)
    expect(second.lines).toContain(`setup install config unchanged: ${configPath}`)
    expect(second.lines).toContain("setup install backup: none")
    expect(parseJsoncObject(readFileSync(configPath, "utf8"))?.["plugin"]).toEqual([PACKAGE_ROOT])
    expect(readdirSync(configDir).filter((name) => name.includes(".bak-omoport-"))).toEqual(backupsAfterFirst)
  })

  it("#given --dry-run #when setup runs #then the plan prints in stage order and nothing on disk changes", () => {
    const { home, configPath, shimPath } = seedHome("opencode.json", '{ "plugin": ["other"] }\n', ourShim)
    const result = runCli(["setup", "--dry-run"], { isTTY: false, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(result.lines[0]).toBe("setup plan (dry-run):")
    expect(out.indexOf("detect:")).toBeLessThan(out.indexOf("model-choices:"))
    expect(out).not.toContain("setup install")
    expect(readFileSync(configPath, "utf8")).toBe('{ "plugin": ["other"] }\n')
    expect(existsSync(shimPath)).toBe(true)
    expect(readdirSync(dirname(configPath)).filter((name) => name.includes(".bak-omoport-"))).toEqual([])
  })

  it("#given no TTY and no --dry-run #when setup runs #then it refuses and writes nothing", () => {
    const home = makeTmpDir("omo-port-setup-home-")
    const configDir = join(home, ".config", "opencode")
    const result = runCli(["setup"], { isTTY: false, homeDir: home, env: { HOME: home } })
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("TTY required")
    expect(existsSync(configDir)).toBe(false)
  })
})
