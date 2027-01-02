import { describe, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cgroupPath,
  liveHostScopeProbes,
  memoryMaxBytes,
  moveIntoHostScope,
  planHostScope,
  startTransientScopeArgs,
  type HostScopeProbes,
} from "../host-scope"
import { userLingers } from "../bin/lib/linger.js"
import { INTERNAL_SUPERVISOR_FLAG } from "../supervisor-fast-path"

const SUPERVISOR_ARGS = [INTERNAL_SUPERVISOR_FLAG, "--socket", "/tmp/p.sock"]

function recordingProbes(overrides: Partial<HostScopeProbes> = {}): { probes: HostScopeProbes; calls: string[] } {
  const calls: string[] = []
  const probes: HostScopeProbes = {
    platform: "linux",
    args: SUPERVISOR_ARGS,
    hasUserBus: () => {
      calls.push("bus")
      return true
    },
    ownsUserManager: () => {
      calls.push("manager")
      return true
    },
    findBusctl: () => {
      calls.push("busctl")
      return "/usr/bin/busctl"
    },
    memTotalBytes: () => {
      calls.push("memory")
      return 1_000
    },
    cgroup: () => "/user.slice/user-1000.slice/session-3.scope",
    memoryMaxOf: () => "max\n",
    lingers: () => {
      calls.push("linger")
      return true
    },
    ...overrides,
  }
  return { probes, calls }
}

describe("host scope decision", () => {
  test("plans a StartTransientUnit call that moves the supervisor pid into its own scope", () => {
    // given a Linux supervisor with its own user manager and busctl
    const { probes } = recordingProbes()

    // when
    const plan = planHostScope(probes, 4242, "abcdef012345")

    // then the call carries the pid, OOMPolicy=continue, the byte MemoryMax and --collect's CollectMode
    expect(plan).toEqual({
      busctl: "/usr/bin/busctl",
      unit: "omo-host-4242-abcdef012345.scope",
      pid: 4242,
      argv: startTransientScopeArgs("omo-host-4242-abcdef012345.scope", 4242, 1_000),
    })
    expect(plan?.argv).toEqual([
      "--user",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "StartTransientUnit",
      "ssa(sv)a(sa(sv))",
      "omo-host-4242-abcdef012345.scope",
      "fail",
      "4",
      "PIDs",
      "au",
      "1",
      "4242",
      "OOMPolicy",
      "s",
      "continue",
      "MemoryMax",
      "t",
      "1000",
      "CollectMode",
      "s",
      "inactive-or-failed",
      "0",
    ])
  })

  test.each([
    ["macOS", { platform: "darwin" as const }, []],
    ["Windows", { platform: "win32" as const }, []],
    ["a launch that is not a host supervisor", { args: ["--mode", "rpc"] }, []],
    ["no user bus", { hasUserBus: () => false }, []],
    ["no user manager of its own", { ownsUserManager: () => false }, ["bus"]],
    ["no busctl", { findBusctl: () => undefined }, ["bus", "manager", "linger"]],
    ["an unreadable MemTotal", { memTotalBytes: () => undefined }, ["bus", "manager", "linger", "busctl"]],
  ])("keeps the launch where it is for %s, probing only what the cheaper checks allow", (_label, overrides, probed) => {
    const { probes, calls } = recordingProbes(overrides)
    expect(planHostScope(probes, 4242, "abcdef012345")).toBeUndefined()
    expect(calls).toEqual(probed)
  })

  const LANE = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-lane.slice/lane.service"

  test("keeps the caller's slice and the smallest memory limit above it", () => {
    // given a supervisor started inside a unit capped at 600 bytes, below a slice capped at 800
    const limits: Record<string, string> = { [LANE]: "600\n", [LANE.replace("/lane.service", "")]: "800\n" }
    const { probes, calls } = recordingProbes({ cgroup: () => LANE, memoryMaxOf: (path) => limits[path] ?? "max\n" })

    // when
    const plan = planHostScope(probes, 4242, "abcdef012345")

    // then the scope cannot use more than the unit it leaves, and stays below the same slice
    expect(plan?.argv).toEqual(startTransientScopeArgs("omo-host-4242-abcdef012345.scope", 4242, 600, "app-lane.slice"))
    expect(plan?.argv.slice(-4)).toEqual(["Slice", "s", "app-lane.slice", "0"])
    // and logind is not asked: the answer cannot change the plan
    expect(calls).not.toContain("linger")
  })

  test("leaves a host of a login session where it is when the user does not linger", () => {
    // a scope of the user manager would end with the last login session, which the session's own scope survives
    expect(planHostScope(recordingProbes({ lingers: () => false }).probes, 4242, "abcdef012345")).toBeUndefined()
    // a unit of the user manager ends then anyway, so it keeps its own scope and OOMPolicy
    for (const cgroup of [LANE, "/user.slice/user-1000.slice/user@1000.service/no-slice.service"]) {
      const { probes } = recordingProbes({ lingers: () => false, cgroup: () => cgroup })
      expect(planHostScope(probes, 4242, "abcdef012345")).toBeDefined()
    }
  })

  test.skipIf(process.platform === "win32")("asks logind whether the uid lingers and takes no answer as yes", () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-linger-"))
    const loginctl = join(dir, "loginctl")
    // uid 1000 does not linger, 1001 does, logind does not know any other
    writeFileSync(
      loginctl,
      '#!/bin/sh\n[ "$1 $3 $4 $5" = "show-user -p Linger --value" ] || exit 2\ncase $2 in 1000) echo no ;; 1001) echo yes ;; *) exit 1 ;; esac\n',
    )
    chmodSync(loginctl, 0o755)
    try {
      expect(userLingers(1000, loginctl)).toBe(false)
      expect(userLingers(1001, loginctl)).toBe(true)
      expect(userLingers(4242, loginctl)).toBe(true)
      expect(userLingers(1000, join(dir, "missing"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reads the cgroup v2 path and ignores v1 lines", () => {
    expect(cgroupPath("12:memory:/legacy\n0::/user.slice/a.scope\n")).toBe("/user.slice/a.scope")
    expect(cgroupPath("12:memory:/legacy\n")).toBeUndefined()
  })

  test("caps the scope at 90% of MemTotal in bytes", () => {
    expect(memoryMaxBytes("MemTotal:       94535368 kB\nMemFree: 1 kB\n")).toBe(Math.floor(94535368 * 1024 * 0.9))
    expect(memoryMaxBytes("MemFree: 1 kB\n")).toBeUndefined()
  })
})

const live = liveHostScopeProbes(SUPERVISOR_ARGS, process.env)
const hasUserManager =
  process.platform === "linux" && live.hasUserBus() && live.ownsUserManager() && live.findBusctl() !== undefined

describe("host scope against the user manager", () => {
  test.skipIf(!hasUserManager)("moves a running process into a scope with the requested limits", async () => {
    // given a dummy process in this test's cgroup
    const dummy = spawn("sleep", ["30"], { stdio: "ignore" })
    const pid = dummy.pid
    if (pid === undefined) throw new Error("sleep did not start")
    try {
      const plan = planHostScope({ ...live, lingers: () => true }, pid, `test${Date.now().toString(16)}`)
      if (plan === undefined) throw new Error("no plan on a host with a user manager")

      // when
      const failure = await moveIntoHostScope(plan, process.env)

      // then the kernel reports the dummy inside the new scope
      expect(failure).toBeUndefined()
      expect(readFileSync(`/proc/${pid}/cgroup`, "utf8")).toContain(`/${plan.unit}`)
      const shown = execFileSync("systemctl", ["--user", "show", plan.unit, "-p", "OOMPolicy,MemoryMax", "--value"], {
        encoding: "utf8",
      })
      const [policy, memoryMax] = shown.trim().split("\n")
      expect(policy).toBe("continue")
      expect(Number(memoryMax)).toBeLessThanOrEqual(live.memTotalBytes() ?? 0)
      expect(memoryMax).toBe(plan.argv[plan.argv.indexOf("MemoryMax") + 2])
    } finally {
      dummy.kill("SIGKILL")
    }
  })

  test.skipIf(process.platform !== "linux")("kills a hanging busctl at the bound and reports it", async () => {
    // given a busctl stub that records its pid and then hangs
    const dir = mkdtempSync(join(tmpdir(), "omo-host-scope-"))
    const stub = join(dir, "busctl")
    writeFileSync(stub, `#!/bin/sh\necho $$ > ${join(dir, "pid")}\nexec sleep 30\n`)
    chmodSync(stub, 0o755)
    try {
      const startedAt = Date.now()

      // when
      const failure = await moveIntoHostScope(
        { busctl: stub, argv: [], unit: "omo-host-1-x.scope", pid: 1 },
        process.env,
      )

      // then it gives up within the bound and the stub is gone
      expect(failure).toContain("SIGKILL")
      expect(Date.now() - startedAt).toBeLessThan(3_000)
      const stubPid = Number(readFileSync(join(dir, "pid"), "utf8"))
      expect(Number.isInteger(stubPid) && stubPid > 1).toBe(true)
      expect(() => process.kill(stubPid, 0)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("reports a failing busctl instead of throwing", async () => {
    // given a busctl stub that exits 1 (/bin/false is /usr/bin/false on macOS; a #! stub cannot run on Windows)
    const dir = mkdtempSync(join(tmpdir(), "omo-host-scope-"))
    const stub = join(dir, "busctl")
    writeFileSync(stub, "#!/bin/sh\nexit 1\n")
    chmodSync(stub, 0o755)
    try {
      const plan = { busctl: stub, argv: [], unit: "omo-host-1-x.scope", pid: process.pid }
      expect(await moveIntoHostScope(plan, process.env)).toContain("exit 1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
