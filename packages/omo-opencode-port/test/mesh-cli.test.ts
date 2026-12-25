// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MESH_HOST_TIMEOUT_MS,
  MESH_HOST_VERBS,
  runMeshCli,
  type MeshCliDeps,
  type MeshRunResult,
  type MeshRunner,
} from "../src/cli/mesh.ts"
import { saveRegistry } from "../src/daemon/registry.ts"
import { meshRosterPath, type MeshHostProbe } from "../src/features/mesh-pairing.ts"

const SENTINEL_SECRET = "pairing-sentinel-secret-7f3a"
const JOIN_SENTINEL = "join-sentinel-code-9b2c"
const PUBKEY_SENTINEL = "registry-pubkey-sentinel-value"
const ROSTER_TOKEN_SENTINEL = "roster-token-sentinel-value"
const RAW_FINGERPRINT = "a1b2c3d4e5f60718"
const ENROLLED_AT = "2026-12-13T00:00:00.000Z"

// Verbatim measured 0.1.54 outputs (.omo/evidence/20261213-residuals/doriface-shape.txt).
const NOT_IN_MESH_STDOUT = "this host is in no mesh\n"
const NO_HOST_RUNNING_STDERR = [
  "doriface-host: no doriface-host is running on /tmp/opencode/doriface-probe-state",
  "",
  "usage: doriface-host mesh pair [--auto] [--no-qr] [--web-origin <url>] [--relay <url>]",
  "       doriface-host mesh join <mesh link | code> [--fingerprint <fp>] [--name <mesh name>] [--yes] [--wait-host <secs>]",
].join("\n") + "\n"

const absentHost: MeshHostProbe = () => ({ present: false })
const presentHost: MeshHostProbe = () => ({ present: true, path: "/fake/bin/doriface-host", version: "doriface-host 0.1.54" })

interface CapturedCall {
  command: string
  args: string[]
  input: string
  timeoutMs?: number
}

function recordingRunner(calls: CapturedCall[], result: MeshRunResult = { status: 0, stdout: "", stderr: "" }): MeshRunner {
  return (command, args, options) => {
    calls.push({ command, args: [...args], input: options.input, timeoutMs: options.timeoutMs })
    return result
  }
}

describe("mesh CLI status (non-TTY)", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given an absent doriface-host probe and no TTY #when mesh status runs #then exit 0 with a degraded line naming the binary and the host runner is never invoked", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("degraded: doriface-host binary not found on PATH")
    expect(out).toContain("doriface-host is installed (upstream installer)")
    expect(out).toContain("mesh: 0 device(s) enrolled in daemon registry")
    expect(out).toContain("mesh: 0 roster record(s) at")
    expect(calls).toEqual([])
  })

  test("#given a present host whose mesh status prints the verbatim not-in-mesh text with exit 1 #when mesh status runs #then exit 0 degraded naming not-in-mesh, via mesh status args with no --json", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      hostProbe: presentHost,
      runner: recordingRunner(calls, { status: 1, stdout: NOT_IN_MESH_STDOUT, stderr: "" }),
    }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("doriface-host: present at /fake/bin/doriface-host")
    expect(out).toContain("(version doriface-host 0.1.54)")
    expect(out).toContain("degraded: doriface-host mesh status: this host is in no mesh")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["mesh", "status"])
    expect(calls[0]?.input).toBe("")
    expect(calls[0]?.timeoutMs).toBe(MESH_HOST_TIMEOUT_MS)
  })

  test("#given a present host and --json passed to our status #when mesh status runs #then --json is not forwarded blindly to the host runner", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      hostProbe: presentHost,
      runner: recordingRunner(calls, { status: 1, stdout: NOT_IN_MESH_STDOUT, stderr: "" }),
    }

    // when
    const result = runMeshCli(["status", "--json"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls[0]?.args).toEqual(["mesh", "status"])
    expect(calls[0]?.args).not.toContain("--json")
  })

  test("#given a present host with no host running on the state dir (verbatim exit 2 stderr) #when mesh status runs #then exit 0 degraded host-not-configured line carrying the first stderr line only", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      hostProbe: presentHost,
      runner: recordingRunner(calls, { status: 2, stdout: "", stderr: NO_HOST_RUNNING_STDERR }),
    }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("degraded: doriface-host mesh status: host not configured")
    expect(out).toContain("doriface-host: no doriface-host is running on /tmp/opencode/doriface-probe-state")
    expect(out).not.toContain("mesh join <mesh link | code>")
  })

  test("#given a present host whose mesh status exits 0 with synthetic lines #when mesh status runs #then ok and the lines pass through verbatim trimmed (in-mesh shape itself is unmeasured)", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      hostProbe: presentHost,
      runner: recordingRunner(calls, {
        status: 0,
        stdout: "  synthetic host line one  \n\nsynthetic host line two\n",
        stderr: "",
      }),
    }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: ok")
    expect(out).toContain("host mesh status: synthetic host line one")
    expect(out).toContain("host mesh status: synthetic host line two")
    expect(out).not.toContain("degraded")
  })

  test("#given a present host but the status runner returns a spawn error #when mesh status runs #then exit 0 degraded could-not-run, never a crash", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      hostProbe: presentHost,
      runner: recordingRunner(calls, {
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawnSync doriface-host ENOENT"),
      }),
    }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("degraded: doriface-host mesh status could not be run")
    expect(out).toContain("ENOENT")
  })

  test("#given a seeded registry and roster #when mesh status runs #then device and grouped-fingerprint roster lines print without pubkeys or roster tokens", () => {
    // given
    saveRegistry(agentDir, [
      {
        deviceID: "dev-1",
        name: "laptop",
        host: "laptop.local",
        pubkey: PUBKEY_SENTINEL,
        enrolledAt: ENROLLED_AT,
        lastSeenAt: "2026-12-13T01:00:00.000Z",
      },
    ])
    mkdirSync(join(agentDir, "mesh"), { recursive: true })
    writeFileSync(
      meshRosterPath(agentDir),
      `${JSON.stringify({ deviceID: "dev-1", fingerprint: RAW_FINGERPRINT, status: "paired", token: ROSTER_TOKEN_SENTINEL })}\n`,
      "utf8",
    )
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh: 1 device(s) enrolled in daemon registry")
    expect(out).toContain("device dev-1:")
    expect(out).toContain("name: laptop")
    expect(out).toContain("host: laptop.local")
    expect(out).toContain("lastSeen: 2026-12-13T01:00:00.000Z")
    expect(out).toContain("mesh: 1 roster record(s) at")
    expect(out).toContain("roster dev-1: fingerprint a1b2 c3d4 e5f6 0718 status: paired")
    expect(out).not.toContain(PUBKEY_SENTINEL)
    expect(out).not.toContain("pubkey")
    expect(out).not.toContain(ROSTER_TOKEN_SENTINEL)
    expect(out).not.toContain(RAW_FINGERPRINT)
  })

  test("#given a throwing host probe #when mesh status runs #then exit 0 degraded naming the binary, never a crash", () => {
    // given
    const throwing: MeshHostProbe = () => {
      throw new Error("spawn exploded")
    }
    const deps: MeshCliDeps = { agentDir, hostProbe: throwing }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("doriface-host presence probe failed: spawn exploded")
  })

  test("#given a literal leading mesh token in argv #when runMeshCli runs #then it strips the token and still dispatches status", () => {
    // given
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost }

    // when
    const result = runMeshCli(["mesh", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("mesh status: degraded")
  })
})

describe("real doriface-host 0.1.54 verb map", () => {
  test("#given the measured grammar #when MESH_HOST_VERBS is inspected #then status/pair/join/revoke are the mesh-scoped tuple paths, not bare verbs", () => {
    // given / when / then
    expect(MESH_HOST_VERBS).toEqual({
      status: ["mesh", "status"],
      pair: ["mesh", "pair"],
      join: ["mesh", "join"],
      revoke: ["mesh", "revoke"],
    })
  })
})

describe("mesh CLI ceremonies TTY gate", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given no TTY #when mesh pair runs #then TTY refusal transcript, nonzero exit, and neither runner nor secret reader is invoked", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.code).not.toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("TTY required")
    expect(out).toContain("omo-port mesh pair in a terminal")
    expect(out).not.toContain(SENTINEL_SECRET)
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })

  test("#given no TTY #when mesh join and mesh revoke run #then both refuse TTY-required and the runner is never invoked", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => JOIN_SENTINEL,
    }

    // when
    const join = runMeshCli(["join"], deps)
    const revoke = runMeshCli(["revoke", "member-1"], deps)

    // then
    expect(join.code).toBe(1)
    expect(join.lines.join("\n")).toContain("TTY required")
    expect(join.lines.join("\n")).toContain("omo-port mesh join in a terminal")
    expect(revoke.code).toBe(1)
    expect(revoke.lines.join("\n")).toContain("TTY required")
    expect(revoke.lines.join("\n")).toContain("omo-port mesh revoke in a terminal")
    expect(calls).toEqual([])
  })

  test("#given an unknown mesh subcommand #when runMeshCli runs #then usage refusal naming the mesh verbs and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["bogus"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("unknown mesh subcommand: bogus")
    expect(out).toContain("mesh status|pair|join|revoke")
    expect(calls).toEqual([])
  })
})

describe("mesh CLI pair ceremony with TTY", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a TTY and a fake runner #when mesh pair --auto --no-qr runs #then argv is mesh pair with boolean flags only, no secret is read, stdin stays empty, and host offer lines pass through", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, { status: 0, stdout: "doriface://pair#synthetic-offer\n", stderr: "" }),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["pair", "--auto", "--no-qr"], deps)

    // then
    expect(result.code).toBe(0)
    expect(secretReads).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["mesh", "pair", "--auto", "--no-qr"])
    expect(calls[0]?.input).toBe("")
    expect(calls[0]?.timeoutMs).toBe(MESH_HOST_TIMEOUT_MS)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: offer opened by doriface-host mesh pair")
    expect(out).toContain("host mesh pair: doriface://pair#synthetic-offer")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given legacy assumed --device/--name pair flags #when mesh pair runs on a TTY #then unsupported-flag refusal naming the real grammar, no runner call and no secret read", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["pair", "--device", "dev-1", "--name", "Phone"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused; unsupported flag --device")
    expect(out).toContain("mesh pair [--auto] [--no-qr]")
    expect(out).not.toContain(SENTINEL_SECRET)
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })

  test("#given a positional pair argument #when mesh pair runs on a TTY #then refusal that mesh pair takes no positional argument and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["pair", "dev-1"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("mesh pair takes no positional argument")
    expect(calls).toEqual([])
  })

  test("#given a TTY and a fake runner returning an ENOENT-style error #when mesh pair runs #then refusal names doriface-host mesh pair and echoes no secret", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, {
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawnSync doriface-host ENOENT"),
      }),
      readSecretLine: () => SENTINEL_SECRET,
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toEqual(["mesh", "pair"])
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host")
    expect(out).toContain("binary unavailable")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given a TTY and a throwing fake runner #when mesh pair runs #then refusal names doriface-host and echoes no secret", () => {
    // given
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: () => {
        throw new Error("doriface-host not found on PATH")
      },
      readSecretLine: () => SENTINEL_SECRET,
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given host stderr on a nonzero pair exit #when mesh pair runs #then the refusal names doriface-host mesh pair exited with the exit code", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, {
        status: 2,
        stdout: "",
        stderr: "host rejected the offer badly",
      }),
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host mesh pair exited 2")
    expect(out).toContain("host rejected the offer badly")
  })

  test("#given a timed-out pair runner (interactive admission a pipe cannot answer) #when mesh pair runs #then refusal says the ceremony requires a real TTY and names the direct terminal command", () => {
    // given
    const timeoutError = Object.assign(new Error("spawnSync doriface-host ETIMEDOUT"), { code: "ETIMEDOUT" })
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner([], { status: null, stdout: "", stderr: "", error: timeoutError }),
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain(
      "interactive ceremony requires a real TTY; run doriface-host mesh pair directly in a terminal",
    )
  })

  test("#given a secret-looking CLI flag #when mesh pair runs on a TTY #then secret-in-args refusal, no runner call, no secret read, and no echo of the value", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when / then
    for (const argv of [
      ["pair", "--secret", SENTINEL_SECRET],
      ["pair", "--code", SENTINEL_SECRET],
      ["pair", `--token=${SENTINEL_SECRET}`],
    ]) {
      const result = runMeshCli(argv, deps)
      expect(result.code).toBe(1)
      expect(result.lines).toEqual(["secret refused in CLI args; use interactive prompt"])
      expect(result.lines.join("\n")).not.toContain(SENTINEL_SECRET)
    }
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })
})

describe("mesh CLI join ceremony with TTY", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a TTY stdin join code #when mesh join runs #then argv is mesh join --from-file temp path only, the code is in that file during the run and deleted after, never in argv or stdin", () => {
    // given
    const calls: CapturedCall[] = []
    const prompts: string[] = []
    let seenPath = ""
    let seenDuringRun = ""
    const runner: MeshRunner = (command, args, options) => {
      calls.push({ command, args: [...args], input: options.input, timeoutMs: options.timeoutMs })
      const fromFile = args[args.indexOf("--from-file") + 1] ?? ""
      seenPath = fromFile
      seenDuringRun = existsSync(fromFile) ? readFileSync(fromFile, "utf8") : ""
      return { status: 0, stdout: "", stderr: "" }
    }
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner,
      readSecretLine: (prompt) => {
        prompts.push(prompt)
        return JOIN_SENTINEL
      },
    }

    // when
    const result = runMeshCli(["join"], deps)

    // then
    expect(result.code).toBe(0)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("join code")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args.slice(0, 3)).toEqual(["mesh", "join", "--from-file"])
    expect(calls[0]?.args).toHaveLength(4)
    expect(calls[0]?.args.join(" ")).not.toContain(JOIN_SENTINEL)
    expect(calls[0]?.input).toBe("")
    expect(seenDuringRun).toBe(`${JOIN_SENTINEL}\n`)
    expect(existsSync(seenPath)).toBe(false)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: joined")
    expect(out).not.toContain(JOIN_SENTINEL)
  })

  test("#given an operator --from-file #when mesh join runs #then argv forwards mesh join --from-file with name/yes flags, no secret read, empty stdin", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return JOIN_SENTINEL
      },
    }

    // when
    const result = runMeshCli(["join", "--from-file", "/tmp/invite.txt", "--yes", "--name", "laptop"], deps)

    // then
    expect(result.code).toBe(0)
    expect(secretReads).toBe(0)
    expect(calls[0]?.args).toEqual(["mesh", "join", "--from-file", "/tmp/invite.txt", "--name", "laptop", "--yes"])
    expect(calls[0]?.input).toBe("")
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: joined")
    expect(out).toContain("mesh join --from-file: /tmp/invite.txt")
    expect(out).not.toContain(JOIN_SENTINEL)
  })

  test("#given a positional join link/code argument #when mesh join runs on a TTY #then refusal citing the argv channel, no runner call, no secret read, and no echo of the value", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return JOIN_SENTINEL
      },
    }

    // when
    const result = runMeshCli(["join", JOIN_SENTINEL], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: refused")
    expect(out).toContain("--from-file")
    expect(out).not.toContain(JOIN_SENTINEL)
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })

  test("#given a grouped --fingerprint pin (public, measured grammar) #when mesh join runs #then it is forwarded after --from-file and is not refused as a secret flag", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => JOIN_SENTINEL,
    }

    // when
    const result = runMeshCli(["join", "--fingerprint", "340F CB22 8691 454C"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls[0]?.args.slice(0, 3)).toEqual(["mesh", "join", "--from-file"])
    expect(calls[0]?.args.slice(4)).toEqual(["--fingerprint", "340F CB22 8691 454C"])
  })

  test("#given a TTY but an empty join code line #when mesh join runs #then refusal before any runner invocation or temp file use", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => "",
    }

    // when
    const result = runMeshCli(["join"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("join code empty")
    expect(calls).toEqual([])
  })

  test("#given a TTY but no injected secret reader #when mesh join runs #then refusal naming stdin and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["join"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: refused")
    expect(out).toContain("stdin")
    expect(out).not.toContain(JOIN_SENTINEL)
    expect(calls).toEqual([])
  })

  test("#given host stderr echoing the entered join code on a nonzero exit #when mesh join runs #then the detail line redacts the sentinel and the temp file is gone", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, {
        status: 2,
        stdout: "",
        stderr: `host rejected join material ${JOIN_SENTINEL} badly`,
      }),
      readSecretLine: () => JOIN_SENTINEL,
    }

    // when
    const result = runMeshCli(["join"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: refused")
    expect(out).toContain("doriface-host mesh join exited 2")
    expect(out).toContain("[redacted]")
    expect(out).not.toContain(JOIN_SENTINEL)
    const tempPath = calls[0]?.args[3] ?? ""
    expect(tempPath).not.toBe("")
    expect(existsSync(tempPath)).toBe(false)
  })
})

describe("mesh CLI revoke ceremony with TTY", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a TTY and a fake runner #when mesh revoke --compromised <member> runs #then argv is mesh revoke with the boolean flag before the positional member, no secret is read, and stdin stays empty", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["revoke", "--compromised", "member-1"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["mesh", "revoke", "--compromised", "member-1"])
    expect(calls[0]?.input).toBe("")
    expect(secretReads).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh revoke: revoked")
    expect(out).toContain("mesh revoke member: member-1")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given the legacy --device alias #when mesh revoke runs #then it forwards as the positional member of mesh revoke", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["revoke", "--device", "member-2"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls[0]?.args).toEqual(["mesh", "revoke", "member-2"])
    expect(result.lines.join("\n")).toContain("mesh revoke member: member-2")
  })

  test("#given a TTY but no member #when mesh revoke runs #then refusal naming the missing member and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["revoke"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh revoke: refused")
    expect(out).toContain("member required")
    expect(calls).toEqual([])
  })
})
