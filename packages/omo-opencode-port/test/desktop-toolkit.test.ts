import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  createDesktopToolkitFeature,
  DESKTOP_TOOLKIT_GRANTS_KEY,
  DESKTOP_TOOLKIT_TOOLS,
  NO_WINDOW_LIST_API_ERROR,
  parseWmctrlWindows,
  type DesktopRunner,
  type DesktopRunnerOptions,
  type DesktopRunnerResult,
  type DesktopToolDefinition,
  type DesktopToolkitDeps,
} from "../src/features/desktop-toolkit.ts"

interface RunnerCall {
  command: string
  args: string[]
  options?: DesktopRunnerOptions
}

function recordingRunner(
  handler: (command: string, args: string[], options?: DesktopRunnerOptions) => DesktopRunnerResult,
): { runner: DesktopRunner; calls: RunnerCall[] } {
  const calls: RunnerCall[] = []
  const runner: DesktopRunner = (command, args, options) => {
    calls.push({ command, args: [...args], ...(options !== undefined ? { options } : {}) })
    return handler(command, [...args], options)
  }
  return { runner, calls }
}

const ok = (stdout = ""): DesktopRunnerResult => ({ stdout, stderr: "", status: 0 })
const fail = (stderr = "not found"): DesktopRunnerResult => ({ stdout: "", stderr, status: 1, error: new Error(stderr) })
const enoent = (command: string): DesktopRunnerResult => fail(`spawnSync ${command} ENOENT`)

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeFeatureContext(agentDir: string, services = new Map<string, unknown>()): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => {},
  }
}

function makeToolCtx(sessionID = "ses-desktop"): ToolContext {
  return { sessionID, agent: "main", ask: async () => undefined, abort: () => {} }
}

async function setup(deps: DesktopToolkitDeps, agentDir?: string, services?: Map<string, unknown>) {
  const dir = agentDir ?? makeTempDir("omo-desktop-toolkit-agent-")
  const feature = createDesktopToolkitFeature(deps)
  const registration = await feature.init(makeFeatureContext(dir, services))
  return { feature, dir, tools: registration.tools as Record<string, DesktopToolDefinition> }
}

async function call(tool: DesktopToolDefinition, args: Record<string, unknown>, ctx?: ToolContext): Promise<Record<string, unknown>> {
  return (await tool.execute(args, ctx ?? makeToolCtx())) as Record<string, unknown>
}

describe("desktop-toolkit claims", () => {
  test("#given the factory #when inspected #then it claims exactly the nine pinned tools", () => {
    const feature = createDesktopToolkitFeature()
    expect(feature.name).toBe("desktop-toolkit")
    expect(feature.claims?.tools).toEqual([...DESKTOP_TOOLKIT_TOOLS])
    expect(DESKTOP_TOOLKIT_TOOLS).toEqual([
      "desktop_status",
      "desktop_windows",
      "desktop_window_activate",
      "desktop_clipboard_read",
      "desktop_clipboard_write",
      "desktop_notify",
      "desktop_open",
      "desktop_show_html",
      "desktop_toolkit",
    ])
  })
})

describe("desktop_status", () => {
  test("#given which finds some binaries #when status runs #then it reports present and missing honestly", async () => {
    const present = new Set(["xdotool", "wmctrl", "xclip"])
    const { runner, calls } = recordingRunner((command, args) =>
      command === "which" && present.has(args[0]!) ? ok(`/usr/bin/${args[0]!}\n`) : command === "which" ? { stdout: "", stderr: "", status: 1 } : enoent(command),
    )
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_status"]!, {})
    expect(result.ok).toBe(true)
    expect(result.tier).toBe("read")
    expect(result.tools).toEqual({
      xdotool: true,
      wmctrl: true,
      ydotool: false,
      wtype: false,
      "notify-send": false,
      xclip: true,
      xsel: false,
      "wl-copy": false,
      "xdg-open": false,
    })
    expect(result.available).toEqual(["xdotool", "wmctrl", "xclip"])
    expect(result.missing).toContain("notify-send")
    expect((result.paths as Record<string, unknown>)["xdotool"]).toBe("/usr/bin/xdotool")
    expect(calls.every((c) => c.command === "which")).toBe(true)
    expect(calls.map((c) => c.args[0])).toEqual(["xdotool", "wmctrl", "ydotool", "wtype", "notify-send", "xclip", "xsel", "wl-copy", "xdg-open"])
  })

  test("#given no binaries exist #when status runs #then every probed tool reports missing", async () => {
    const { runner } = recordingRunner((command) => (command === "which" ? { stdout: "", stderr: "", status: 1 } : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_status"]!, {})
    expect(result.available).toEqual([])
    expect(Object.values(result.tools as Record<string, unknown>).every((v) => v === false)).toBe(true)
    expect(result.missing).toHaveLength(9)
  })
})

describe("desktop_windows", () => {
  test("#given wmctrl -l output #when windows runs #then it parses ids and titles", async () => {
    const { runner, calls } = recordingRunner((command) =>
      command === "wmctrl"
        ? ok("0x04a00001  0  myhost  Firefox — GitHub repo\n0x04a00002 -1  myhost  Terminal\n0x04a00003  0  myhost  \n")
        : enoent(command),
    )
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_windows"]!, {})
    expect(result.ok).toBe(true)
    expect(result.backend).toBe("wmctrl")
    expect(result.windows).toEqual([
      { id: "0x04a00001", title: "Firefox — GitHub repo" },
      { id: "0x04a00002", title: "Terminal" },
      { id: "0x04a00003", title: "" },
    ])
    expect(calls[0]).toMatchObject({ command: "wmctrl", args: ["-l"] })
  })

  test("#given wmctrl output parsing #when fed directly #then titles keep their spaces", () => {
    expect(parseWmctrlWindows("0x1  0  h  a title with spaces\n")).toEqual([{ id: "0x1", title: "a title with spaces" }])
    expect(parseWmctrlWindows("")).toEqual([])
  })

  test("#given a title filter #when windows runs #then only matching windows are returned", async () => {
    const { runner } = recordingRunner((command) =>
      command === "wmctrl" ? ok("0x1  0  h  Firefox\n0x2  0  h  Terminal\n") : enoent(command),
    )
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_windows"]!, { filter: { title: "fire" } })
    expect(result.windows).toEqual([{ id: "0x1", title: "Firefox" }])
  })

  test("#given wmctrl fails #when windows runs #then it falls back to xdotool search", async () => {
    const { runner, calls } = recordingRunner((command, args) => {
      if (command === "wmctrl") return enoent(command)
      if (command === "xdotool" && args[0] === "search") return ok("12345\n67890\n")
      if (command === "xdotool" && args[0] === "getwindowname") return ok(args[1] === "12345" ? "Editor\n" : "Browser\n")
      return enoent(command)
    })
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_windows"]!, {})
    expect(result.ok).toBe(true)
    expect(result.backend).toBe("xdotool")
    expect(result.windows).toEqual([
      { id: "12345", title: "Editor" },
      { id: "67890", title: "Browser" },
    ])
    expect(calls.some((c) => c.command === "xdotool" && c.args[0] === "search" && c.args.includes("--name"))).toBe(true)
  })

  test("#given neither backend answers #when windows runs #then it returns the honest no-API error", async () => {
    const { runner } = recordingRunner((command) => enoent(command))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_windows"]!, {})
    expect(result.ok).toBe(false)
    expect(result.error).toBe(NO_WINDOW_LIST_API_ERROR)
    expect(result.windows).toEqual([])
  })

  test("#given wmctrl succeeds with no windows #when windows runs #then the empty list is a success, not the no-API error", async () => {
    const { runner } = recordingRunner((command) => (command === "wmctrl" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_windows"]!, {})
    expect(result.ok).toBe(true)
    expect(result.windows).toEqual([])
  })
})

describe("desktop_window_activate", () => {
  test("#given no user confirmation #when activate runs #then it refuses and never touches the runner", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_window_activate"]!, { id: "0x04a00001" })
    expect(result.ok).toBe(false)
    expect(result.tier).toBe("write")
    expect(result.error).toContain("user confirmation")
    expect(calls).toEqual([])
  })

  test("#given confirmation and a hex id #when activate runs #then it calls wmctrl -i -a", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "wmctrl" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_window_activate"]!, { id: "0x04a00001", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.id).toBe("0x04a00001")
    expect(calls).toEqual([expect.objectContaining({ command: "wmctrl", args: ["-i", "-a", "0x04a00001"] })])
  })

  test("#given a non-hex or option-like id #when activate runs #then it refuses before the runner", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    for (const id of ["", "not hex!", "-i", "--help", "0xZZZ", "../etc/passwd"]) {
      const result = await call(tools["desktop_window_activate"]!, { id, __userConfirmed: true })
      expect(result.ok).toBe(false)
      expect(result.error).toContain("invalid window id")
    }
    expect(calls).toEqual([])
  })

  test("#given wmctrl fails #when activate runs #then it falls back to xdotool windowactivate", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "xdotool" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_window_activate"]!, { id: "0x04a00001", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.backend).toBe("xdotool")
    expect(calls.some((c) => c.command === "xdotool" && c.args[0] === "windowactivate")).toBe(true)
  })
})

describe("desktop_clipboard_read", () => {
  test("#given xclip answers #when read runs #then it returns the exact clipboard text", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "xclip" ? ok("hello clipboard") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_read"]!, {})
    expect(result.ok).toBe(true)
    expect(result.tier).toBe("read")
    expect(result.text).toBe("hello clipboard")
    expect(result.backend).toBe("xclip")
    expect(calls[0]).toMatchObject({ command: "xclip", args: ["-o", "-selection", "clipboard"] })
  })

  test("#given xclip fails #when read runs #then it falls back to wl-paste", async () => {
    const { runner } = recordingRunner((command) => (command === "wl-paste" ? ok("wayland text") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_read"]!, {})
    expect(result.ok).toBe(true)
    expect(result.text).toBe("wayland text")
    expect(result.backend).toBe("wl-paste")
  })

  test("#given no clipboard tool answers #when read runs #then it reports an honest error", async () => {
    const { runner } = recordingRunner((command) => enoent(command))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_read"]!, {})
    expect(result.ok).toBe(false)
    expect(typeof result.error).toBe("string")
    expect(result.error as string).toContain("xsel")
  })
})

describe("desktop_clipboard_write", () => {
  test("#given no user confirmation #when write runs #then it refuses and the runner is never called", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_write"]!, { text: "copied" })
    expect(result.ok).toBe(false)
    expect(result.tier).toBe("write")
    expect(result.error).toContain("user confirmation")
    expect(calls).toEqual([])
  })

  test("#given confirmation #when write runs #then xclip receives the text on stdin", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "xclip" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_write"]!, { text: "copied text", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.backend).toBe("xclip")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ command: "xclip", args: ["-i", "-selection", "clipboard"] })
    expect(calls[0]!.options?.input).toBe("copied text")
  })

  test("#given xclip fails #when write runs #then it falls back to wl-copy", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "wl-copy" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_write"]!, { text: "wayland text", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.backend).toBe("wl-copy")
    expect(calls.some((c) => c.command === "wl-copy")).toBe(true)
  })

  test("#given confirmation but no text #when write runs #then it refuses before the runner", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_clipboard_write"]!, { __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("text required")
    expect(calls).toEqual([])
  })
})

describe("desktop_notify", () => {
  test("#given a title and body #when notify runs #then notify-send gets both as argv", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "notify-send" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_notify"]!, { title: "Build done", body: "3 tests passed" })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([expect.objectContaining({ command: "notify-send", args: ["Build done", "3 tests passed"] })])
  })

  test("#given no title #when notify runs #then it refuses before the runner", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_notify"]!, { body: "orphan" })
    expect(result.ok).toBe(false)
    expect(calls).toEqual([])
  })

  test("#given notify-send is missing #when notify runs #then it reports the honest failure", async () => {
    const { runner } = recordingRunner((command) => enoent(command))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_notify"]!, { title: "Hi" })
    expect(result.ok).toBe(false)
    expect(result.error as string).toContain("notify-send")
  })
})

describe("desktop_open", () => {
  test("#given a URL target #when open runs #then xdg-open receives it", async () => {
    const { runner, calls } = recordingRunner((command) => (command === "xdg-open" ? ok("") : enoent(command)))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_open"]!, { target: "https://example.com/page" })
    expect(result.ok).toBe(true)
    expect(result.launched).toBe(true)
    expect(result.target).toBe("https://example.com/page")
    expect(calls).toEqual([expect.objectContaining({ command: "xdg-open", args: ["https://example.com/page"] })])
  })

  test("#given an option-like or control-char target #when open runs #then it refuses before the runner", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    for (const target of ["", "-rf", "--help", "https://exa\tmple.com"]) {
      const result = await call(tools["desktop_open"]!, { target })
      expect(result.ok).toBe(false)
    }
    expect(calls).toEqual([])
  })

  test("#given xdg-open is missing #when open runs #then it reports the honest failure", async () => {
    const { runner } = recordingRunner((command) => enoent(command))
    const { tools } = await setup({ runner })
    const result = await call(tools["desktop_open"]!, { target: "/tmp/report.pdf" })
    expect(result.ok).toBe(false)
    expect(result.error as string).toContain("xdg-open")
  })
})

describe("desktop_show_html", () => {
  test("#given html and a messy title #when show_html runs #then it writes the page and spec under the injected agentDir", async () => {
    const agentDir = makeTempDir("omo-desktop-pages-")
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner, agentDir }, agentDir)
    const html = "<html><body><h1>Report</h1></body></html>"
    const result = await call(tools["desktop_show_html"]!, { html, title: "  My\u0007  Report  " })
    expect(result.ok).toBe(true)
    const id = result.id as string
    const path = result.path as string
    const specPath = result.specPath as string
    expect(id).toBeTruthy()
    expect(basename(path)).toBe(`${id}.html`)
    expect(basename(specPath)).toBe(`${id}.json`)
    expect(path.startsWith(join(agentDir, "pages"))).toBe(true)
    expect(readFileSync(path, "utf8")).toBe(html)
    const spec = JSON.parse(readFileSync(specPath, "utf8")) as Record<string, unknown>
    expect(spec).toEqual({ title: "My Report", kind: "page", htmlPath: path })
    expect(statSync(join(agentDir, "pages")).mode & 0o777).toBe(0o700)
    expect(existsSync(path)).toBe(true)
    expect(calls).toEqual([])
  })

  test("#given missing html #when show_html runs #then it refuses and writes nothing", async () => {
    const agentDir = makeTempDir("omo-desktop-pages-empty-")
    const { runner } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner, agentDir }, agentDir)
    const result = await call(tools["desktop_show_html"]!, { title: "No html" })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("html required")
    expect(existsSync(join(agentDir, "pages"))).toBe(false)
  })
})

describe("desktop_toolkit dispatcher", () => {
  test("#given acquire/status/release #when sequenced per session #then grants latch per session and never leak tokens", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const services = new Map<string, unknown>()
    const { tools } = await setup({ runner }, undefined, services)
    const sesA = makeToolCtx("ses-a")
    const sesB = makeToolCtx("ses-b")

    const acquired = await call(tools["desktop_toolkit"]!, { op: "acquire", toolkit: "browser" }, sesA)
    expect(acquired.ok).toBe(true)
    expect(acquired.held).toEqual(["browser"])
    expect("token" in acquired).toBe(false)
    expect("endpoint" in acquired).toBe(false)

    const statusA = await call(tools["desktop_toolkit"]!, { op: "status", toolkit: "browser" }, sesA)
    expect(statusA.held).toEqual(["browser"])
    expect(statusA.granted).toBe(true)

    const statusB = await call(tools["desktop_toolkit"]!, { op: "status" }, sesB)
    expect(statusB.held).toEqual([])

    const grantsInServices = services.get(DESKTOP_TOOLKIT_GRANTS_KEY)
    expect(grantsInServices).toBeInstanceOf(Map)
    expect([...(grantsInServices as Map<string, Set<string>>).get("ses-a")!]).toEqual(["browser"])

    const released = await call(tools["desktop_toolkit"]!, { op: "release", toolkit: "browser" }, sesA)
    expect(released.ok).toBe(true)
    expect(released.held).toEqual([])

    const after = await call(tools["desktop_toolkit"]!, { op: "status", toolkit: "browser" }, sesA)
    expect(after.held).toEqual([])
    expect(after.granted).toBe(false)
    expect(calls).toEqual([])
  })

  test("#given a missing toolkit or an unknown op #when the dispatcher runs #then it refuses without runner calls", async () => {
    const { runner, calls } = recordingRunner(() => ok(""))
    const { tools } = await setup({ runner })
    const noToolkit = await call(tools["desktop_toolkit"]!, { op: "acquire" })
    expect(noToolkit.ok).toBe(false)
    const badOp = await call(tools["desktop_toolkit"]!, { op: "steal", toolkit: "browser" })
    expect(badOp.ok).toBe(false)
    expect(badOp.error as string).toContain("invalid op")
    expect(calls).toEqual([])
  })
})
