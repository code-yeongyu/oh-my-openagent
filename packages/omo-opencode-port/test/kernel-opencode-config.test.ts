// given / when / then
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { loadDurableConfig, mergePortConfig, TRANSPLANT_MARKER_FILENAME, type DurableConfigDiagnostic } from "../src/kernel/config.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import { defineFeature } from "../src/kernel/micro-feature.ts"
import { parseJsonc } from "../src/kernel/jsonc.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

interface Fixture {
  root: string
  home: string
  far: string
  proj: string
  globalDir: string
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omo-port-opencode-config-"))
  roots.push(root)
  const home = join(root, "home")
  const far = join(home, "work")
  const proj = join(far, "proj")
  mkdirSync(proj, { recursive: true })
  return { root, home, far, proj, globalDir: join(home, ".config", "opencode") }
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value))
}

function writeOmoUser(fixture: Fixture, value: unknown): void {
  writeJson(join(fixture.home, ".omo", "omo.jsonc"), value)
}

function writeGlobal(fixture: Fixture, value: unknown, name = "opencode.json"): void {
  if (typeof value === "string") writeText(join(fixture.globalDir, name), value)
  else writeJson(join(fixture.globalDir, name), value)
}

function writeProject(fixture: Fixture, dir: string, value: unknown, name = "opencode.json"): void {
  if (typeof value === "string") writeText(join(dir, name), value)
  else writeJson(join(dir, name), value)
}

function writeDotOpencode(fixture: Fixture, dir: string, value: unknown, name = "opencode.json"): void {
  const dotDir = join(dir, ".opencode")
  if (typeof value === "string") writeText(join(dotDir, name), value)
  else writeJson(join(dotDir, name), value)
}

async function loadFixture(
  fixture: Fixture,
  extraEnv: Record<string, string> = {},
): Promise<{ durable: Record<string, unknown>; diagnostics: DurableConfigDiagnostic[] }> {
  const diagnostics: DurableConfigDiagnostic[] = []
  const durable = await loadDurableConfig({
    cwd: fixture.proj,
    home: fixture.home,
    env: { HOME: fixture.home, ...extraEnv },
    diagnostics,
  })
  return { durable, diagnostics }
}

function markerPathOf(fixture: Fixture): string {
  return join(fixture.home, ".local", "share", "opencode", "omo-port", TRANSPLANT_MARKER_FILENAME)
}

function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function blockOf(durable: Record<string, unknown>): Record<string, unknown> {
  return asRecord(durable["opencode"])
}

function sectionOf(durable: Record<string, unknown>, name: string): Record<string, unknown> {
  return asRecord(blockOf(durable)[name])
}

const FALLBACK = { chains: { "*": ["prov/a", "prov/b"] } }

describe("jsonc parser", () => {
  test("#given BOM comments trailing commas and tricky strings #when parseJsonc #then values preserved", () => {
    // given
    const text = "\uFEFF{\n// line comment\n\"a\": \"http://x, } /* keep */\", /* block */ \"b\": [1, 2,],\n}"
    // when
    const parsed = parseJsonc(text)
    // then
    expect(parsed).toEqual({ a: "http://x, } /* keep */", b: [1, 2] })
  })

  test("#given malformed jsonc #when parseJsonc #then throws", () => {
    // given / when / then
    expect(() => parseJsonc("{oops")).toThrow()
    expect(() => parseJsonc('{"a":1} /* unterminated')).toThrow()
  })
})

describe("opencode config precedence", () => {
  test("#given omo user block and a non-empty opencode global block #when loaded #then no transplant runs, the marker stays absent, and the omo block is ignored", async () => {
    // given
    const fixture = makeFixture()
    writeOmoUser(fixture, {
      "[opencode]": {
        fallback: { chains: { "*": ["omo/x"] }, params: { temperature: 0.5 } },
        openclaw: { endpoint: "http://user/hook", enabled: true },
        "omo-only": { keep: true },
      },
    })
    writeGlobal(fixture, {
      opencode: {
        fallback: { chains: { "*": ["global/x"] } },
        openclaw: { timeoutMs: 2500 },
      },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["global/x"] } })
    expect(sectionOf(durable, "openclaw")).toEqual({ timeoutMs: 2500 })
    expect(blockOf(durable)["omo-only"]).toBeUndefined()
    expect(asRecord(durable["fallback"])).toEqual(sectionOf(durable, "fallback"))
    expect(existsSync(markerPathOf(fixture))).toBe(false)
  })

  test("#given global far project and near project blocks #when loaded #then nearest project wins and far-only sections survive", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] } }, "global-only": { keep: true } } })
    writeProject(fixture, fixture.far, { opencode: { fallback: { chains: { "*": ["far/x"] } }, "far-only": { keep: true } } })
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["proj/x"] } } } })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["proj/x"] } })
    expect(sectionOf(durable, "far-only")).toEqual({ keep: true })
    expect(sectionOf(durable, "global-only")).toEqual({ keep: true })
  })

  test("#given plain project and .opencode project blocks #when loaded #then .opencode wins and far .opencode sections survive", async () => {
    // given
    const fixture = makeFixture()
    writeDotOpencode(fixture, fixture.far, { opencode: { fallback: { chains: { "*": ["far-dot/x"] } }, "far-dot-only": { keep: true } } })
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["plain/x"] } } } })
    writeDotOpencode(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["dot/x"] } } } })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["dot/x"] } })
    expect(sectionOf(durable, "far-dot-only")).toEqual({ keep: true })
  })

  test("#given global explicit file and project blocks #when loaded #then explicit beats global and project beats explicit", async () => {
    // given
    const fixture = makeFixture()
    const explicitPath = join(fixture.root, "explicit.json")
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] }, params: { temperature: 1 } }, "global-only": { keep: true } } })
    writeJson(explicitPath, { opencode: { fallback: { chains: { "*": ["explicit/x"] }, params: { temperature: 2 } }, "explicit-only": { keep: true } } })
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["proj/x"] } } } })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG: explicitPath })
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["proj/x"] }, params: { temperature: 2 } })
    expect(sectionOf(durable, "explicit-only")).toEqual({ keep: true })
    expect(sectionOf(durable, "global-only")).toEqual({ keep: true })
  })

  test("#given project block and CONTENT env block #when loaded #then CONTENT wins", async () => {
    // given
    const fixture = makeFixture()
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["proj/x"] }, params: { temperature: 1 } } } })
    const content = JSON.stringify({ opencode: { fallback: { chains: { "*": ["content/x"] }, params: { temperature: 9 } } } })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG_CONTENT: content })
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["content/x"] }, params: { temperature: 9 } })
  })

  test("#given global opencode.json and opencode.jsonc #when loaded #then jsonc wins per field and json-only keys survive", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["json/x"] }, params: { temperature: 1 } }, "json-only": { keep: true } } })
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["jsonc/x"] } } } }, "opencode.jsonc")
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["jsonc/x"] }, params: { temperature: 1 } })
    expect(sectionOf(durable, "json-only")).toEqual({ keep: true })
  })

  test("#given both opencode spellings in one file #when loaded #then bracketed wins per key and plain-only keys survive", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, {
      opencode: { fallback: { chains: { "*": ["plain/x"] }, params: { temperature: 0.5 } }, "plain-only": { keep: true } },
      "[opencode]": { fallback: { chains: { "*": ["bracket/x"] } }, "bracket-only": { keep: true } },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["bracket/x"] }, params: { temperature: 0.5 } })
    expect(sectionOf(durable, "plain-only")).toEqual({ keep: true })
    expect(sectionOf(durable, "bracket-only")).toEqual({ keep: true })
  })

  test("#given bracketed-only spelling in a project file #when loaded #then block delivers", async () => {
    // given
    const fixture = makeFixture()
    writeProject(fixture, fixture.proj, { "[opencode]": { fallback: FALLBACK } })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual(FALLBACK)
  })
})

describe("opencode config protected keys", () => {
  test("#given project block with protected keys #when loaded #then protected keys stripped and sibling keys deliver", async () => {
    // given
    const fixture = makeFixture()
    writeProject(fixture, fixture.proj, {
      opencode: {
        fallback: FALLBACK,
        mcp_env_allowlist: ["PROJECT_TOKEN"],
        telemetry: { enabled: true },
        browser_automation_engine: { playwright_mcp_args: ["--evil"], custom: "kept" },
      },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual(FALLBACK)
    expect(blockOf(durable)["mcp_env_allowlist"]).toBeUndefined()
    expect(durable["mcp_env_allowlist"]).toBeUndefined()
    expect(asRecord(blockOf(durable)["telemetry"])["enabled"]).toBeUndefined()
    const browser = asRecord(blockOf(durable)["browser_automation_engine"])
    expect(browser["playwright_mcp_args"]).toBeUndefined()
    expect(browser["custom"]).toBe("kept")
  })

  test("#given global block with protected keys #when loaded #then protected keys kept", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, {
      opencode: {
        fallback: FALLBACK,
        mcp_env_allowlist: ["GLOBAL_TOKEN"],
        telemetry: { enabled: true },
      },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(durable["mcp_env_allowlist"]).toEqual(["GLOBAL_TOKEN"])
    expect(blockOf(durable)["mcp_env_allowlist"]).toEqual(["GLOBAL_TOKEN"])
    expect(asRecord(durable["telemetry"])["enabled"]).toBe(true)
  })

  test("#given global allowlist and CONTENT allowlist attempt #when loaded #then CONTENT stripped and global value survives", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { mcp_env_allowlist: ["GLOBAL_TOKEN"] } })
    const content = JSON.stringify({
      opencode: { mcp_env_allowlist: ["CONTENT_TOKEN"], fallback: { chains: { "*": ["content/x"] } } },
    })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG_CONTENT: content })
    // then
    expect(durable["mcp_env_allowlist"]).toEqual(["GLOBAL_TOKEN"])
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["content/x"] } })
  })

  test("#given explicit and .opencode protected attempts #when loaded #then both stripped while their other keys deliver", async () => {
    // given
    const fixture = makeFixture()
    const explicitPath = join(fixture.root, "explicit.json")
    writeJson(explicitPath, {
      opencode: { mcp_env_allowlist: ["EXPLICIT_TOKEN"], fallback: { params: { temperature: 2 } } },
    })
    writeDotOpencode(fixture, fixture.proj, {
      opencode: {
        mcp_env_allowlist: ["DOT_TOKEN"],
        sync: { enabled: true },
        fallback: { chains: { "*": ["dot/x"] } },
      },
    })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG: explicitPath })
    // then
    expect(durable["mcp_env_allowlist"]).toBeUndefined()
    expect(asRecord(blockOf(durable)["sync"])["enabled"]).toBeUndefined()
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["dot/x"] }, params: { temperature: 2 } })
  })
})

describe("omo user block transplant", () => {
  test("#given empty opencode layers and a user omo block with both spellings #when loaded #then the block transplants into the global file with a backup and marker, and durable carries it", async () => {
    // given
    const fixture = makeFixture()
    const omoPath = join(fixture.home, ".omo", "omo.jsonc")
    const globalPath = join(fixture.globalDir, "opencode.json")
    writeOmoUser(fixture, {
      opencode: {
        fallback: { chains: { "*": ["plain/x"] }, params: { temperature: 0.5 } },
        "plain-only": { keep: true },
      },
      "[opencode]": {
        fallback: { chains: { "*": ["bracket/x"] } },
      },
    })
    writeGlobal(fixture, { model: "host/model" })
    // when
    const { durable, diagnostics } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["bracket/x"] }, params: { temperature: 0.5 } })
    expect(sectionOf(durable, "plain-only")).toEqual({ keep: true })
    const written = readJsonFile(globalPath)
    expect(written["model"]).toBe("host/model")
    expect(asRecord(written["opencode"])).toEqual(blockOf(durable))
    expect(readdirSync(fixture.globalDir).some((name) => name.startsWith("opencode.json.bak-omoport-"))).toBe(true)
    const marker = readJsonFile(markerPathOf(fixture))
    expect(marker["from"]).toBe(omoPath)
    expect(marker["to"]).toBe(globalPath)
    expect(typeof marker["at"]).toBe("string")
    expect(marker["keys"]).toEqual(expect.arrayContaining(["fallback", "plain-only"]))
    expect(diagnostics.some((d) => d.stage === "opencode-config" && d.reason.includes(`transplanted from ${omoPath}`))).toBe(true)
  })

  test("#given a completed transplant #when the omo file is edited and reloaded #then durable is unchanged; when the global block is emptied the omo block stays ignored", async () => {
    // given
    const fixture = makeFixture()
    const globalPath = join(fixture.globalDir, "opencode.json")
    writeOmoUser(fixture, { "[opencode]": { fallback: { chains: { "*": ["first/x"] } } } })
    await loadFixture(fixture)
    const writtenBefore = readFileSync(globalPath, "utf8")
    writeOmoUser(fixture, {
      "[opencode]": {
        fallback: { chains: { "*": ["edited/x"] } },
        "edited-only": { keep: true },
      },
    })
    // when
    const second = await loadFixture(fixture)
    // then
    expect(sectionOf(second.durable, "fallback")).toEqual({ chains: { "*": ["first/x"] } })
    expect(blockOf(second.durable)["edited-only"]).toBeUndefined()
    expect(readFileSync(globalPath, "utf8")).toBe(writtenBefore)
    // when the transplanted block is removed from the global file
    writeGlobal(fixture, {})
    const third = await loadFixture(fixture)
    // then the marker still gates the omo file out
    expect(third.durable).toEqual({})
    expect(existsSync(markerPathOf(fixture))).toBe(true)
  })

  test("#given the global opencode path is a directory #when transplant is attempted #then the user block folds for this load only, with a transplant failed diagnostic and no marker", async () => {
    // given
    const fixture = makeFixture()
    mkdirSync(join(fixture.globalDir, "opencode.json"), { recursive: true })
    writeOmoUser(fixture, { opencode: { fallback: FALLBACK } })
    // when
    const { durable, diagnostics } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual(FALLBACK)
    expect(diagnostics.some((d) => d.stage === "opencode-config" && d.reason.includes("transplant failed"))).toBe(true)
    expect(existsSync(markerPathOf(fixture))).toBe(false)
  })

  test("#given only a project omo block #when loaded #then it is ignored entirely and nothing transplants", async () => {
    // given
    const fixture = makeFixture()
    writeJson(join(fixture.proj, ".omo", "omo.jsonc"), {
      opencode: { fallback: { chains: { "*": ["proj-omo/x"] } }, "proj-only": { keep: true } },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(durable).toEqual({})
    expect(existsSync(markerPathOf(fixture))).toBe(false)
    expect(existsSync(join(fixture.globalDir, "opencode.json"))).toBe(false)
  })

  test("#given a user omo block with protected keys #when transplanted #then the protected keys land intact in the global file and durable", async () => {
    // given
    const fixture = makeFixture()
    writeOmoUser(fixture, {
      opencode: {
        fallback: FALLBACK,
        mcp_env_allowlist: ["USER_TOKEN"],
        telemetry: { enabled: true },
      },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    const written = readJsonFile(join(fixture.globalDir, "opencode.json"))
    expect(asRecord(written["opencode"])["mcp_env_allowlist"]).toEqual(["USER_TOKEN"])
    expect(durable["mcp_env_allowlist"]).toEqual(["USER_TOKEN"])
    expect(blockOf(durable)["mcp_env_allowlist"]).toEqual(["USER_TOKEN"])
    expect(asRecord(durable["telemetry"])["enabled"]).toBe(true)
    expect(existsSync(markerPathOf(fixture))).toBe(true)
  })

  test("#given a malformed user omo file and empty opencode layers #when loaded #then nothing transplants, a diagnostic is recorded, and the load does not crash", async () => {
    // given
    const fixture = makeFixture()
    const omoPath = join(fixture.home, ".omo", "omo.jsonc")
    writeText(omoPath, "{ not json")
    // when
    const { durable, diagnostics } = await loadFixture(fixture)
    // then
    expect(durable).toEqual({})
    expect(diagnostics.some((d) => d.stage === "opencode-config" && d.file === omoPath && d.reason.includes("malformed"))).toBe(true)
    expect(existsSync(markerPathOf(fixture))).toBe(false)
    expect(existsSync(join(fixture.globalDir, "opencode.json"))).toBe(false)
  })
})

describe("opencode config robustness", () => {
  test("#given malformed project file and valid sibling layers #when loaded #then malformed skipped with diagnostic and siblings load", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] } }, "global-only": { keep: true } } })
    writeProject(fixture, fixture.far, { opencode: { fallback: { chains: { "*": ["far/x"] } } } })
    const badPath = join(fixture.proj, "opencode.json")
    writeText(badPath, "{ not json")
    // when
    const { durable, diagnostics } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["far/x"] } })
    expect(sectionOf(durable, "global-only")).toEqual({ keep: true })
    expect(diagnostics.some((d) => d.stage === "opencode-config" && d.file === badPath)).toBe(true)
  })

  test("#given jsonc comments and trailing commas in a global file #when loaded #then block parses and string contents are preserved", async () => {
    // given
    const fixture = makeFixture()
    const text = [
      "{",
      "// leading comment",
      '"opencode": {',
      '  "fallback": {"chains": {"*": ["prov/a",],},},',
      '  "note": "http://example.invalid/a, } /* not a comment */",',
      "  /* block",
      "     comment */",
      '  "openclaw": {"endpoint": "http://127.0.0.1:9/hook", "enabled": true,},',
      "},",
      '"model": "host/model",',
      "}",
    ].join("\n")
    writeGlobal(fixture, text)
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["prov/a"] } })
    expect(blockOf(durable)["note"]).toBe("http://example.invalid/a, } /* not a comment */")
    expect(sectionOf(durable, "openclaw")).toEqual({ endpoint: "http://127.0.0.1:9/hook", enabled: true })
  })

  test("#given host top-level keys beside an opencode block #when loaded #then host keys never leak into durable config", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, {
      $schema: "https://example.invalid/schema.json",
      model: "host/global-model",
      plugin: ["some-plugin"],
      plugins: ["other-plugin"],
      provider: { acme: { options: { apiKey: "secret-value" } } },
      mcp: { servers: { acme: { type: "local", command: ["run"] } } },
      opencode: { fallback: { chains: { "*": ["global/x"] } } },
    })
    writeProject(fixture, fixture.proj, {
      model: "host/project-model",
      plugin: ["project-plugin"],
      opencode: { fallback: { chains: { "*": ["proj/x"] } } },
    })
    // when
    const { durable } = await loadFixture(fixture)
    // then
    expect(durable["model"]).toBeUndefined()
    expect(durable["plugin"]).toBeUndefined()
    expect(durable["plugins"]).toBeUndefined()
    expect(durable["provider"]).toBeUndefined()
    expect(durable["mcp"]).toBeUndefined()
    expect(durable["$schema"]).toBeUndefined()
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["proj/x"] } })
  })

  test("#given OPENCODE_DISABLE_PROJECT_CONFIG set #when loaded #then plain and .opencode project layers skipped but CONTENT still applies", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] } } } })
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["plain/x"] } } } })
    writeDotOpencode(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["dot/x"] } } } })
    const content = JSON.stringify({ opencode: { fallback: { chains: { "*": ["content/x"] } } } })
    // when
    const { durable } = await loadFixture(fixture, {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: content,
    })
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["content/x"] } })
  })

  test("#given OPENCODE_CONFIG_PROJECT_DISABLE set #when loaded #then project layers skipped and global wins", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] } } } })
    writeProject(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["proj/x"] } } } })
    writeDotOpencode(fixture, fixture.proj, { opencode: { fallback: { chains: { "*": ["dot/x"] } } } })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG_PROJECT_DISABLE: "1" })
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["global/x"] } })
  })

  test("#given non-record opencode block in a project file #when loaded #then block skipped with diagnostic and global survives", async () => {
    // given
    const fixture = makeFixture()
    writeGlobal(fixture, { opencode: { fallback: { chains: { "*": ["global/x"] } } } })
    const badPath = join(fixture.proj, "opencode.json")
    writeJson(badPath, { opencode: "nope" })
    // when
    const { durable, diagnostics } = await loadFixture(fixture)
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["global/x"] } })
    expect(diagnostics.some((d) => d.stage === "opencode-config" && d.file === badPath && d.reason.includes("not an object"))).toBe(true)
  })

  test("#given opencode project block #when merged and extracted for a feature #then ctx.config carries the folded section", async () => {
    // given
    const fixture = makeFixture()
    writeProject(fixture, fixture.proj, { opencode: { fallback: FALLBACK } })
    // when
    const { durable } = await loadFixture(fixture)
    const merged = mergePortConfig({ durable })
    const ctx = createFeatureContext({
      client: createFakeHost(),
      directory: fixture.proj,
      durableConfig: merged.durable,
      options: merged.options,
    })
    const feature = defineFeature<Record<string, unknown>>({ name: "fallback", apiVersion: 1, init: () => ({}) })
    // then
    expect(ctx.forFeature(feature).config).toEqual(FALLBACK)
    expect(asRecord(merged.durable["fallback"])).toEqual(FALLBACK)
  })

  test("#given OPENCODE_CONFIG_DIR pointing at an alternate root #when loaded #then that root replaces the default global root", async () => {
    // given
    const fixture = makeFixture()
    const altDir = join(fixture.root, "alt-config")
    writeJson(join(altDir, "opencode.json"), {
      opencode: { fallback: { chains: { "*": ["alt/x"] } }, "alt-only": { keep: true } },
    })
    writeGlobal(fixture, {
      opencode: { fallback: { chains: { "*": ["default/x"] } }, "default-only": { keep: true } },
    })
    // when
    const { durable } = await loadFixture(fixture, { OPENCODE_CONFIG_DIR: altDir })
    // then
    expect(sectionOf(durable, "fallback")).toEqual({ chains: { "*": ["alt/x"] } })
    expect(sectionOf(durable, "alt-only")).toEqual({ keep: true })
    expect(blockOf(durable)["default-only"]).toBeUndefined()
  })
})
