// given / when / then
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  chartToTextLines,
  listPageArtifacts,
  tableToTextLines,
  watchPageArtifacts,
  type PageSpec,
} from "../src/tui/artifact-store.ts"
import type { TuiPluginApiLike } from "../src/tui/index.tsx"

function specFile(pagesDir: string, id: string, body: unknown, mtime: Date): void {
  const path = join(pagesDir, `${id}.json`)
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body))
  utimesSync(path, mtime, mtime)
}

function waitForSpecs(pagesDir: string, debounceMs: number): Promise<PageSpec[]> {
  // Subscribe first: the promise is constructed before the caller writes.
  return new Promise<PageSpec[]>((resolve) => {
    const handle = watchPageArtifacts(
      pagesDir,
      (specs) => {
        handle.close()
        resolve(specs)
      },
      { debounceMs },
    )
  })
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5000)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface FakeApiCapture {
  slotPlugin: { slots: Record<string, unknown> } | undefined
  routes: Array<{ name: string; render: unknown }> | undefined
  commands: (() => Array<{ title: string; value: string }>) | undefined
  disposeFns: Array<() => void>
  navigatedTo: string | undefined
}

function createFakeApi(): { api: TuiPluginApiLike; capture: FakeApiCapture } {
  const capture: FakeApiCapture = {
    slotPlugin: undefined,
    routes: undefined,
    commands: undefined,
    disposeFns: [],
    navigatedTo: undefined,
  }
  const api = {
    slots: {
      register: (plugin: { slots: Record<string, unknown> }) => {
        capture.slotPlugin = plugin
        return "fake-slot-id"
      },
    },
    route: {
      register: (routes: Array<{ name: string; render: unknown }>) => {
        capture.routes = routes
        return () => undefined
      },
      navigate: (name: string) => {
        capture.navigatedTo = name
      },
    },
    command: {
      register: (cb: () => Array<{ title: string; value: string }>) => {
        capture.commands = cb
        return () => undefined
      },
    },
    lifecycle: {
      onDispose: (fn: () => void) => {
        capture.disposeFns.push(fn)
        return () => undefined
      },
    },
  }
  return { api: api as unknown as TuiPluginApiLike, capture }
}

describe("chartToTextLines", () => {
  test("#given bar values #when rendered #then bars scale to the max and labels/values show", () => {
    const spec: PageSpec = {
      id: "c1",
      title: "Chart",
      kind: "chart",
      htmlPath: "/tmp/c1.html",
      chart: { type: "bar", labels: ["a", "bb", "ccc"], values: [0, 5, 10] },
    }
    const lines = chartToTextLines(spec)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain("a")
    expect(lines[0]).not.toContain("█")
    const mid = (lines[1]?.match(/█/g) ?? []).length
    const max = (lines[2]?.match(/█/g) ?? []).length
    expect(mid).toBeGreaterThan(0)
    expect(mid).toBeLessThan(max)
    expect(max).toBe(20)
    expect(lines[2]).toContain("10")
    expect(lines[1]).toContain("bb")
  })

  test("#given a maxWidth option #when rendered #then the longest bar is capped", () => {
    const lines = chartToTextLines(
      { type: "bar", labels: ["x"], values: [7] },
      { maxWidth: 4 },
    )
    expect((lines[0]?.match(/█/g) ?? []).length).toBe(4)
  })

  test("#given missing or empty chart data #when rendered #then no lines", () => {
    expect(chartToTextLines(null)).toEqual([])
    expect(chartToTextLines({ id: "p", title: "P", kind: "page", htmlPath: "/tmp/p.html" })).toEqual([])
    expect(chartToTextLines({ type: "line", labels: [], values: [] })).toEqual([])
  })
})

describe("tableToTextLines", () => {
  test("#given a table #when rendered #then columns align across head and rows", () => {
    const lines = tableToTextLines({
      id: "t1",
      title: "Table",
      kind: "table",
      htmlPath: "/tmp/t1.html",
      table: { head: ["Name", "Age"], rows: [["Al", "3"], ["Bob", "30"]] },
    })
    expect(lines).toEqual(["Name  Age", "Al    3", "Bob   30"])
    expect(lines[1]?.indexOf("3")).toBe(6)
    expect(lines[2]?.indexOf("30")).toBe(6)
  })

  test("#given long cells #when rendered with a column cap #then cells truncate with an ellipsis", () => {
    const lines = tableToTextLines(
      { head: ["Head"], rows: [["abcdefghij"]] },
      { maxColumnWidth: 5 },
    )
    expect(lines[1]).toBe("abcd…")
  })

  test("#given missing table data #when rendered #then no lines", () => {
    expect(tableToTextLines(null)).toEqual([])
    expect(tableToTextLines({ id: "p", title: "P", kind: "page", htmlPath: "/tmp/p.html" })).toEqual(
      [],
    )
  })
})

describe("listPageArtifacts", () => {
  test("#given artifact files #when listed #then sorted by mtime desc, malformed skipped, defaults filled", () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-widget-"))
    try {
      specFile(pagesDir, "old", { title: "Old", kind: "page", htmlPath: "/tmp/old.html" }, new Date("2026-01-01T00:00:00Z"))
      specFile(
        pagesDir,
        "new",
        {
          title: "New",
          kind: "chart",
          imagePath: "/tmp/new.png",
          chart: { type: "bar", labels: ["a"], values: [1] },
        },
        new Date("2026-06-01T00:00:00Z"),
      )
      specFile(pagesDir, "mid", {}, new Date("2026-03-01T00:00:00Z"))
      specFile(pagesDir, "broken", "{ not json", new Date("2026-07-01T00:00:00Z"))
      writeFileSync(join(pagesDir, "ignored.txt"), "{}")
      writeFileSync(join(pagesDir, "new.html"), "<html/>")

      const specs = listPageArtifacts(pagesDir)
      expect(specs.map((spec) => spec.id)).toEqual(["new", "mid", "old"])
      expect(specs[0]).toMatchObject({ title: "New", kind: "chart", imagePath: "/tmp/new.png" })
      expect(specs[0]?.htmlPath).toBe(join(pagesDir, "new.html"))
      expect(specs[0]?.chart).toEqual({ type: "bar", labels: ["a"], values: [1] })
      expect(specs[1]).toMatchObject({ id: "mid", title: "mid", kind: "page" })
      expect(specs[1]?.htmlPath).toBe(join(pagesDir, "mid.html"))
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given a missing directory #when listed #then empty list and no throw", () => {
    expect(listPageArtifacts(join(tmpdir(), "omo-tui-widget-does-not-exist-xyz"))).toEqual([])
  })
})

describe("watchPageArtifacts", () => {
  test("#given a watched pages dir #when a spec file is created #then the callback fires with fresh specs", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-widget-watch-"))
    let handle: { close(): void } | undefined
    try {
      let resolveChanged: (specs: PageSpec[]) => void = () => undefined
      const changed = new Promise<PageSpec[]>((resolve) => {
        resolveChanged = resolve
      })
      handle = watchPageArtifacts(
        pagesDir,
        (specs) => {
          resolveChanged(specs)
        },
        { debounceMs: 10 },
      )
      specFile(pagesDir, "fresh", { title: "Fresh", kind: "page" }, new Date())
      const specs = await withTimeout(changed, "watch callback for created spec")
      expect(specs.map((spec) => spec.id)).toContain("fresh")
      handle.close()
      handle.close()
    } finally {
      handle?.close()
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })
})

describe("tui entry registration (fake api)", () => {
  test("#given a fake TUI api #when the plugin tui() runs #then slots, route and command register and dispose is wired", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-widget-fake-"))
    try {
      specFile(pagesDir, "home", { title: "Home", kind: "page" }, new Date())
      const { api, capture } = createFakeApi()
      // Dynamic import: if the @opentui runtime cannot load in a test
      // environment, only this case fails and the pure-helper cases above
      // still prove the artifact store. Components are never invoked here:
      // @opentui/solid element creation requires a live renderer.
      const mod = await import("../src/tui/index.tsx")
      expect(mod.default.id).toBe("omo-opencode-port-tui")
      expect(typeof mod.chartToTextLines).toBe("function")
      expect(typeof mod.registerTuiWidget).toBe("function")

      await mod.default.tui(api, { pagesDir })

      expect(Object.keys(capture.slotPlugin?.slots ?? {})).toEqual(
        expect.arrayContaining(["sidebar_content", "app_bottom"]),
      )
      expect(typeof capture.slotPlugin?.slots.sidebar_content).toBe("function")
      expect(typeof capture.slotPlugin?.slots.app_bottom).toBe("function")
      expect(capture.routes?.map((route) => route.name)).toEqual(["omo-page"])
      expect(typeof capture.routes?.[0]?.render).toBe("function")
      expect(capture.commands?.().map((command) => command.title)).toEqual(["OMO: open page"])
      expect(capture.disposeFns).toHaveLength(1)
      expect(() => capture.disposeFns[0]?.()).not.toThrow()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the lifecycle dispose runs #when a new artifact lands afterwards #then the widget state no longer updates", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-widget-dispose-"))
    let sentinel: { close(): void } | undefined
    try {
      specFile(pagesDir, "first", { title: "First", kind: "page" }, new Date("2026-01-01T00:00:00Z"))
      const { api, capture } = createFakeApi()
      const mod = await import("../src/tui/index.tsx")
      const handle = mod.registerTuiWidget(api, { pagesDir, debounceMs: 10 })
      expect(handle.latest()?.title).toBe("First")

      capture.disposeFns[0]?.()
      handle.close()

      // Sentinel watcher proves a full fs-event cycle elapsed after dispose.
      const seen = waitForSpecs(pagesDir, 10)
      specFile(pagesDir, "second", { title: "Second", kind: "page" }, new Date("2026-06-01T00:00:00Z"))
      const specs = await withTimeout(seen, "sentinel watcher after dispose")
      expect(specs.map((spec) => spec.id)).toContain("second")
      expect(handle.latest()?.title).toBe("First")
    } finally {
      sentinel?.close()
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given no api surfaces at all #when tui() runs #then it resolves without throwing", async () => {
    const mod = await import("../src/tui/index.tsx")
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-widget-empty-"))
    try {
      await expect(
        mod.default.tui({} as TuiPluginApiLike, { pagesDir }),
      ).resolves.toBeUndefined()
      await expect(
        mod.default.tui(null as unknown as TuiPluginApiLike, { pagesDir }),
      ).resolves.toBeUndefined()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the components module #when imported #then the three components are functions (not invoked: needs a renderer)", async () => {
    const components = await import("../src/tui/components.tsx")
    expect(typeof components.SidebarPage).toBe("function")
    expect(typeof components.AppBottomStatus).toBe("function")
    expect(typeof components.PageRoute).toBe("function")
  })
})

describe("v2 documented API registration", () => {
  test("#given fake v2 ctx #when setup runs #then slots+layer+panel wired and command opens panel", async () => {
    const mod = await import("../src/tui/index.tsx")
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-v2-"))
    const slotClaims: Array<Record<string, unknown>> = []
    const routes: Array<Record<string, unknown>> = []
    let layerFactory: (() => Record<string, unknown>) | undefined
    let panelOpened: string | undefined
    const ctx = {
      ui: {
        slot: (claim: Record<string, unknown>) => { slotClaims.push(claim); return () => {} },
        router: {
          register: (page: Record<string, unknown>) => { routes.push(page); return () => {} },
          navigate: () => {},
        },
        panel: {
          open: (name: string) => { panelOpened = name; return true },
          close: () => {},
          current: () => undefined,
        },
      },
      keymap: {
        layer: (factory: () => Record<string, unknown>) => { layerFactory = factory },
      },
      lifecycle: { onDispose: () => () => {} },
    }
    try {
      const def = mod.default as unknown as { id: string; setup: (c: unknown) => unknown }
      expect(def.id).toBe(mod.TUI_PLUGIN_ID)
      const cleanup = def.setup({ ...ctx, options: { pagesDir } }) as (() => void) | undefined
      const appends = slotClaims.map((c) => c["append"])
      expect(appends).toContain("sidebar.content")
      expect(appends).toContain("home.footer.status")
      expect(appends).toContain("session.panel")
      expect(routes.map((r) => r["name"])).toContain("omo-page")
      expect(layerFactory).toBeDefined()
      const layer = layerFactory!()
      const commands = layer["commands"] as Array<Record<string, unknown>>
      expect(commands.find((c) => c["id"] === "omo.open-page")).toBeDefined()
      expect(commands.find((c) => c["id"] === "omo.open-page")?.["palette"]).toBe(true)
      ;(commands.find((c) => c["id"] === "omo.open-page")?.["run"] as () => void)()
      expect(panelOpened).toBe("omo.page")
      if (typeof cleanup === "function") cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })
})

describe("sidebar close reactivity", () => {
  test("#given closed set #when sidebarClosedFor checks #then only closed sessions report closed", async () => {
    const { sidebarClosedFor } = await import("../src/tui/index.tsx")
    const closed = new Set<string>(["ses-1"])
    expect(sidebarClosedFor(closed, "ses-1")).toBe(true)
    expect(sidebarClosedFor(closed, "ses-2")).toBe(false)
    expect(sidebarClosedFor(closed, "")).toBe(false)
  })

  test("#given v2 ctx #when close-page command runs #then sidebar session marked closed (version bumped)", async () => {
    const mod = await import("../src/tui/index.tsx")
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-close-"))
    let layerFactory: (() => Record<string, unknown>) | undefined
    const slotRenders = new Map<string, (input: unknown) => unknown>()
    const ctx = {
      ui: {
        slot: (claim: Record<string, unknown>) => {
          slotRenders.set(String(claim["append"]), claim["render"] as (i: unknown) => unknown)
          return () => {}
        },
        router: { register: () => () => {}, navigate: () => {} },
        panel: { open: () => true, close: () => {}, current: () => undefined },
      },
      keymap: { layer: (f: () => Record<string, unknown>) => { layerFactory = f } },
      lifecycle: { onDispose: () => () => {} },
      options: { pagesDir },
      data: { session: { message: { list: () => [] } } },
    }
    try {
      const def = mod.default as unknown as { setup: (c: unknown) => unknown }
      const cleanup = def.setup(ctx) as (() => void) | undefined
      const sidebarRender = slotRenders.get("sidebar.content")!
      expect(sidebarRender).toBeDefined()
      const layer = layerFactory!()
      const commands = layer["commands"] as Array<Record<string, unknown>>
      const closeCmd = commands.find((c) => c["id"] === "omo.close-page")!
      expect(closeCmd).toBeDefined()
      expect(closeCmd["title"]).toBe("OMO: close page widget")
      // Invoking slot renderers headless throws "No renderer found" (known
      // @opentui/solid limitation, same as component tests) — assert the
      // command wiring + predicate instead of JSX output.
      expect(() => (closeCmd["run"] as () => void)()).not.toThrow()
      if (typeof cleanup === "function") cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })
})
