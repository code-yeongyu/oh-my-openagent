import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  ColdWakeUnitError,
  launchdSessionHostPlist,
  SessionHostLaunch,
  systemdSessionHostUnit,
} from "../../src/cold-wake/session-host-unit.ts"
import { deviceServiceUnitNames } from "../../src/instance-names.ts"

// omo#13594: the unit files are a platform contract. The unit is always on beside the device service, which also starts it
// by these names for a cold wake (the default instance's fixed ones, another instance's suffixed, omo#16914), and it runs exactly the omo binary with `daemon run --pinned` for the registered
// agent dir, nothing a caller can widen.

const AGENT_DIR = "/home/u/.omo/agent"

describe("the cold-wake unit names", () => {
  const home = { platform: "linux" as const, env: {}, home: "/home/u" }
  const fixed = deviceServiceUnitNames("/home/u/.omo/device-service", home)
  const instance = deviceServiceUnitNames("/srv/omo-instances/a/device-service", home)

  test("are the default instance's fixed names", () => {
    expect([fixed.sessionHostSystemdUnit, fixed.sessionHostLaunchdLabel]).toEqual([
      "omo-session-host.service",
      "ai.omo.session-host",
    ])
  })

  test.each([
    ["the default instance", fixed],
    ["another instance", instance],
  ])("of %s pass the device service's table rules (a .service unit, a label not starting with -)", (_, units) => {
    expect(units.sessionHostSystemdUnit).toMatch(/^[A-Za-z0-9][A-Za-z0-9@._-]{0,119}\.service$/)
    expect(units.sessionHostLaunchdLabel).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  })
})

describe("the systemd user unit", () => {
  test("runs the compiled omo's pinned daemon run once per start (oneshot, no rerun loop), never killing the host it started", () => {
    const launch = SessionHostLaunch.from({
      omoBin: "/home/u/.local/bin/omo",
      execPath: "/home/u/.local/bin/omo",
      agentDir: AGENT_DIR,
      path: "/home/u/.local/bin:/usr/bin",
    })
    expect(systemdSessionHostUnit(launch)).toBe(
      [
        "[Unit]",
        "Description=OmO session host",
        "StartLimitIntervalSec=0",
        "",
        "[Service]",
        "Type=oneshot",
        "TimeoutStartSec=300",
        'ExecStart="/home/u/.local/bin/omo" "daemon" "run" "--pinned"',
        'Environment="OMO_CODING_AGENT_DIR=/home/u/.omo/agent"',
        'Environment="PATH=/home/u/.local/bin:/usr/bin"',
        "KillMode=process",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    )
  })

  test("runs an npm launcher script under the runtime that ran it", () => {
    const launch = SessionHostLaunch.from({
      omoBin: "/usr/lib/node_modules/omo-ai/bin/omo.js",
      execPath: "/usr/bin/node",
      agentDir: AGENT_DIR,
    })
    expect(launch.argv).toEqual([
      "/usr/bin/node",
      "/usr/lib/node_modules/omo-ai/bin/omo.js",
      "daemon",
      "run",
      "--pinned",
    ])
    expect(systemdSessionHostUnit(launch)).not.toContain("PATH=")
  })

  // omo#13781: a compiled omo writing the unit for an npm launcher must not pair its own executable with omo.js.
  test.each([
    ["node", "/runtime/node"],
    [undefined, "/runtime/bun"],
  ] as const)(
    "runs an npm launcher from a compiled caller under a JS runtime (preferred %s)",
    (preferredRuntime, expected) => {
      const launch = SessionHostLaunch.from({
        omoBin: "/npm/bin/omo.js",
        execPath: "/bin/omo",
        agentDir: AGENT_DIR,
        preferredRuntime,
        findRuntime: (name) => `/runtime/${name}`,
      })
      expect(launch.argv).toEqual([expected, "/npm/bin/omo.js", "daemon", "run", "--pinned"])
    },
  )

  test("falls back to node for an npm launcher when a compiled caller finds no bun", () => {
    const launch = SessionHostLaunch.from({
      omoBin: "/npm/bin/omo.js",
      execPath: "/bin/omo",
      agentDir: AGENT_DIR,
      findRuntime: (name) => (name === "node" ? "/usr/bin/node" : null),
    })
    expect(launch.argv[0]).toBe("/usr/bin/node")
  })

  // The unit's PATH is a POSIX `:` list and the lookup skips a non-executable `bun`; Windows has neither the delimiter
  // nor an execute bit, and no systemd unit runs there.
  test.skipIf(process.platform === "win32")(
    "finds the JS runtime for an npm launcher on the unit PATH when the caller passes no lookup",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "session-host-unit-"))
      try {
        writeFileSync(join(dir, "bun"), "")
        writeFileSync(join(dir, "node"), "")
        chmodSync(join(dir, "node"), 0o755)
        const launch = SessionHostLaunch.from({
          omoBin: "/npm/bin/omo.js",
          execPath: "/bin/omo",
          agentDir: AGENT_DIR,
          path: `/missing:${dir}`,
        })
        expect(launch.argv[0]).toBe(join(dir, "node"))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  test("refuses an npm launcher when a compiled caller finds no JS runtime", () => {
    expect(() =>
      SessionHostLaunch.from({
        omoBin: "/npm/bin/omo.js",
        execPath: "/bin/omo",
        agentDir: AGENT_DIR,
        findRuntime: () => null,
      }),
    ).toThrow(ColdWakeUnitError)
  })

  test("escapes quotes, backslashes, % specifiers and $ expansion so a path stays one literal argument", () => {
    const launch = SessionHostLaunch.from({
      omoBin: '/opt/a "b"\\c/%h/$HOME/omo',
      execPath: "/usr/bin/node",
      agentDir: "/home/u/100%/$X",
    })
    const unit = systemdSessionHostUnit(launch)
    expect(unit).toContain('ExecStart="/opt/a \\"b\\"\\\\c/%%h/$$HOME/omo" "daemon" "run" "--pinned"')
    expect(unit).toContain('Environment="OMO_CODING_AGENT_DIR=/home/u/100%%/$X"')
  })
})

describe("the launchd LaunchAgent", () => {
  test("runs at load and on each kickstart, is never kept alive (no rerun loop), and abandons the detached host to keep running", () => {
    const launch = SessionHostLaunch.from({
      omoBin: "/Users/u/.local/bin/omo",
      execPath: "/Users/u/.local/bin/omo",
      agentDir: "/Users/u/.omo/agent",
      path: "/opt/homebrew/bin:/usr/bin",
    })
    expect(launchdSessionHostPlist(launch, "ai.omo.session-host")).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.omo.session-host</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/u/.local/bin/omo</string>
    <string>daemon</string>
    <string>run</string>
    <string>--pinned</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OMO_CODING_AGENT_DIR</key>
    <string>/Users/u/.omo/agent</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`)
  })

  test("escapes XML in every value", () => {
    const launch = SessionHostLaunch.from({ omoBin: "/a&b/<omo>", execPath: "/a&b/<omo>", agentDir: '/d/"q"' })
    const plist = launchdSessionHostPlist(launch, "ai.omo.session-host")
    expect(plist).toContain("<string>/a&amp;b/&lt;omo&gt;</string>")
    expect(plist).toContain("<string>/d/&quot;q&quot;</string>")
  })
})

describe("a launch that could break out of its unit is refused", () => {
  test.each([
    ["a relative omo binary", { omoBin: "omo", execPath: "/usr/bin/node", agentDir: AGENT_DIR }],
    ["a relative runtime for a launcher script", { omoBin: "/x/omo.js", execPath: "node", agentDir: AGENT_DIR }],
    ["a relative agent dir", { omoBin: "/x/omo", execPath: "/x/omo", agentDir: ".omo/agent" }],
    [
      "a newline in the binary path",
      { omoBin: "/x/omo\nExecStartPre=/bin/sh", execPath: "/x/omo", agentDir: AGENT_DIR },
    ],
    ["a newline in PATH", { omoBin: "/x/omo", execPath: "/x/omo", agentDir: AGENT_DIR, path: "/bin\nUser=root" }],
  ])("%s", (_name, options) => {
    expect(() => SessionHostLaunch.from(options)).toThrow(ColdWakeUnitError)
  })
})
