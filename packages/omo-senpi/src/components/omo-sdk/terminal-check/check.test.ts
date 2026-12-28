import { describe, expect, test } from "bun:test"

import { classifyTerminal, confirmCode, NotConfirmedError, showOnce, type Admitted, type Refused } from "./check"
import {
  CALLER,
  confirmWorld,
  EMULATOR,
  homeFile,
  listedEmulatorWorld,
  node,
  rootFile,
  signed,
  terminalPorts,
  virtualConsoleWorld,
  type PortCall,
  type World,
} from "./fake.test-support"
import { TERMINAL_HOSTS, type TerminalHosts } from "./hosts"

// Security design 5.2, "The terminal check": default deny, steps 1 to 5 and the by-host list, on fake ports only.

const PANE = rootFile("/usr/bin/fake-product-pane-host")
const HARNESS = rootFile("/usr/bin/fake-agent-harness")
const TMUX = rootFile("/usr/bin/tmux")
const SSHD = rootFile("/usr/sbin/sshd")
const EDITOR = rootFile("/usr/share/fake-editor/editor")

const HOSTS: TerminalHosts = {
  ...TERMINAL_HOSTS,
  admitted: [
    { kind: "linux_file", path: EMULATOR.kind === "linux_file" ? EMULATOR.path : "" },
    { kind: "darwin_signature", team_id: "TEAMFAKE01", bundle_id: "com.example.term" },
  ],
  productPanes: [{ kind: "linux_file", path: "/usr/bin/fake-product-pane-host" }],
  agentHarnesses: [{ kind: "linux_file", path: "/usr/bin/fake-agent-harness" }],
  refusedClasses: [
    ...TERMINAL_HOSTS.refusedClasses,
    { rule: { kind: "linux_file", path: "/usr/share/fake-editor/editor" }, class: "editor_terminal" },
  ],
}

const holding = (...identities: (ReturnType<typeof rootFile> | null)[]): Partial<World> => ({
  holders: identities.map((identity, index) => node(3000 + index, identity)),
})

async function classify(change: Partial<World>, hosts: TerminalHosts = HOSTS) {
  return classifyTerminal(terminalPorts({ ...listedEmulatorWorld(), ...change }), hosts)
}

async function admitted(): Promise<Admitted> {
  const answer = await classify({})
  if (!answer.admitted) throw new Error(`fixture refused: ${answer.reason}`)
  return answer
}

describe("the terminal check admits", () => {
  test("#given a listed emulator holding the pty and the caller in the foreground #then it is admitted with the holder's identity on the destination", async () => {
    expect(await classify({})).toMatchObject({
      admitted: true,
      destination: {
        tty: "/dev/pts/7",
        session_id: 4100,
        leader: { pid: 4100, started_at: "start-4100" },
        host: { pid: 3000, started_at: "start-3000", identity: "linux_file:/usr/bin/fake-listed-emulator" },
        walk_ended_at: { pid: 1, started_at: "start-1", by: "root" },
        uid: 1000,
      },
    })
  })

  test("#given a macOS emulator whose verified signature is listed #then it is admitted", async () => {
    expect(
      await classify({ identityPlatform: "darwin", ...holding(signed("TEAMFAKE01", "com.example.term")) }),
    ).toMatchObject({
      admitted: true,
    })
  })

  test("#given the kernel's virtual console with the shipped list #then it is admitted with the console as its host", async () => {
    expect(await classifyTerminal(terminalPorts(virtualConsoleWorld()), TERMINAL_HOSTS)).toMatchObject({
      admitted: true,
      destination: { tty: "/dev/tty3", host: { identity: "virtual_console" } },
    })
  })
})

describe("the terminal check refuses, one row per 5.2 step", () => {
  const rows: readonly [string, Partial<World>, Refused["step"], Refused["reason"], Refused["holder_class"]?][] = [
    ["no controlling terminal", { terminal: null }, 1, "no_controlling_terminal"],
    [
      "standard output captured (a pipe, a file, a tool runner)",
      { stdioOnTerminal: false },
      1,
      "no_controlling_terminal",
    ],
    ["a background process group", { callerPgid: CALLER.pgid + 1 }, 1, "not_foreground"],
    ["the PI_CODING_AGENT marker, even empty", { env: { PI_CODING_AGENT: "" } }, 2, "agent_marker"],
    ["the AI_AGENT marker", { env: { AI_AGENT: "1" } }, 2, "agent_marker"],
    ["the CI marker", { env: { CI: "true" } }, 2, "agent_marker"],
    [
      "an agent harness on the walk",
      { walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), node(99, HARNESS), node(1, rootFile("/sbin/init"))] },
      2,
      "agent_harness_on_walk",
    ],
    [
      "an unreadable executable on the walk",
      { walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), node(1, null)] },
      2,
      "walk_unreadable",
    ],
    ["a walk that cannot be read", { walk: "unreadable" }, 2, "walk_unreadable"],
    [
      "a serial console",
      {
        terminal: {
          tty: "/dev/ttyS0",
          kind: "serial",
          foreground_pgid: CALLER.pgid,
          session_id: 4100,
          leader: node(4100, rootFile("/usr/bin/bash")),
        },
        holders: [],
      },
      3,
      "serial_console",
    ],
    [
      "a terminal device of no known kind",
      {
        terminal: {
          tty: "/dev/ttyX",
          kind: "other",
          foreground_pgid: CALLER.pgid,
          session_id: 4100,
          leader: node(4100, rootFile("/usr/bin/bash")),
        },
      },
      3,
      "holder_unreadable",
    ],
    ["a pty with no visible holder", { holders: [] }, 3, "holder_unreadable"],
    ["holders that cannot be enumerated", { holders: "unreadable" }, 3, "holder_unreadable"],
    ["a holder whose executable cannot be read", holding(EMULATOR, null), 3, "holder_unreadable"],
    ["a pane of the product's own terminal host", holding(PANE), 3, "holder_unlisted", "product_pane"],
    ["a multiplexer (tmux)", holding(TMUX), 3, "holder_unlisted", "multiplexer"],
    [
      "a multiplexer started inside one of our own panes, as the check sees it",
      holding(TMUX),
      3,
      "holder_unlisted",
      "multiplexer",
    ],
    ["our own pane and a multiplexer both visible", holding(TMUX, PANE), 3, "holder_unlisted", "product_pane"],
    [
      "a remote login, whatever its session leader is called",
      {
        ...holding(SSHD),
        terminal: {
          tty: "/dev/pts/7",
          kind: "pty",
          foreground_pgid: CALLER.pgid,
          session_id: 4100,
          leader: node(4100, rootFile("/usr/bin/fake-emulator-named-leader")),
        },
      },
      3,
      "holder_unlisted",
      "remote_login",
    ],
    ["an editor's integrated terminal", holding(EDITOR), 3, "holder_unlisted", "editor_terminal"],
    ["a tool runner's pseudo-terminal", holding(homeFile("/home/u/.bun/bin/bun")), 3, "holder_unlisted", "unlisted"],
    [
      "a detached launcher with the markers unset that drives the pty",
      holding(homeFile("/home/u/.cache/launcher")),
      3,
      "holder_unlisted",
      "unlisted",
    ],
    [
      "one listed and one unlisted visible holder",
      holding(EMULATOR, homeFile("/home/u/bin/watcher")),
      3,
      "holder_unlisted",
      "unlisted",
    ],
    [
      "a listed emulator's path installed under the user's home",
      holding(homeFile("/usr/bin/fake-listed-emulator")),
      3,
      "holder_unlisted",
      "unlisted",
    ],
    ["Windows", { identityPlatform: null }, 3, "platform_unsupported"],
  ]

  for (const [name, change, step, reason, holderClass] of rows) {
    test(`#given ${name} #then it is refused at step ${step} with ${reason}${holderClass ? ` (${holderClass})` : ""}`, async () => {
      const answer = await classify(change)
      expect(answer).toEqual({
        admitted: false,
        code: "terminal_not_admitted",
        step,
        reason,
        ...(holderClass === undefined ? {} : { holder_class: holderClass }),
      })
    })
  }

  test("#given a macOS emulator whose signature does not verify #then it is refused as unlisted", async () => {
    expect(
      await classify({ identityPlatform: "darwin", ...holding(signed("TEAMFAKE01", "com.example.term", false)) }),
    ).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
      holder_class: "unlisted",
    })
  })

  test("#given the shipped list, which now names Linux hosts #then an unknown Linux emulator is refused as unlisted", async () => {
    expect(await classify({}, TERMINAL_HOSTS)).toEqual({
      admitted: false,
      code: "terminal_not_admitted",
      step: 3,
      reason: "holder_unlisted",
      holder_class: "unlisted",
    })
  })

  test("#given macOS and no macOS host listed #then an unknown terminal is platform_unsupported", async () => {
    expect(
      await classify(
        { identityPlatform: "darwin", ...holding(signed("TEAMOTHER1", "com.example.other")) },
        { ...HOSTS, admitted: HOSTS.admitted.filter((rule) => rule.kind !== "darwin_signature") },
      ),
    ).toMatchObject({ admitted: false, step: 3, reason: "platform_unsupported" })
  })

  test("#given macOS with one signed-off host #then an unknown terminal is refused as unlisted", async () => {
    expect(
      await classify({ identityPlatform: "darwin", ...holding(signed("TEAMOTHER1", "com.example.other")) }),
    ).toMatchObject({ admitted: false, step: 3, reason: "holder_unlisted", holder_class: "unlisted" })
  })

  test("#given no host listed for the platform and one of our own panes holds the terminal #then it is still refused as product_pane", async () => {
    expect(await classify(holding(PANE), { ...HOSTS, admitted: [] })).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
      holder_class: "product_pane",
    })
  })

  test("#given a spoofed marker in an otherwise admitted terminal #then no port past the environment is read", async () => {
    const calls: PortCall[] = []
    const answer = await classifyTerminal(
      terminalPorts({ ...listedEmulatorWorld(), env: { AI_AGENT: "" } }, calls),
      HOSTS,
    )
    expect(answer).toMatchObject({ admitted: false, reason: "agent_marker" })
    expect(calls).not.toContain("holders")
  })
})

describe("step 2's walk ends at the first root-owned ancestor (the security owner's ruling (c) on #15551)", () => {
  const LOGIN = node(4000, null, true)

  test("#given a virtual-console login under a root login process and pid 1, neither readable #then the walk ends at login and the console is admitted", async () => {
    const world = {
      ...virtualConsoleWorld(),
      walk: [
        node(CALLER.pid, rootFile("/usr/bin/omo-fake")),
        node(4100, rootFile("/usr/bin/bash")),
        LOGIN,
        node(1, null, true),
      ],
    }
    expect(await classifyTerminal(terminalPorts(world), TERMINAL_HOSTS)).toMatchObject({
      admitted: true,
      destination: {
        host: { identity: "virtual_console" },
        walk_ended_at: { pid: 4000, started_at: "start-4000", by: "root" },
      },
    })
  })

  test("#given a root sshd ancestor whose executable cannot be read #then the walk ends there and the listed emulator is admitted", async () => {
    expect(
      await classify({
        walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), node(3900, null, true), node(1, null, true)],
      }),
    ).toMatchObject({
      admitted: true,
      destination: { walk_ended_at: { pid: 3900 } },
    })
  })

  test.each([["of the caller's own uid"], ["of another non-root uid (a sudo -u chain)"]])(
    "#given an unreadable ancestor %s below the root boundary #then it refuses with walk_unreadable",
    async () => {
      expect(
        await classify({
          walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), node(3950, null, false), node(1, null, true)],
        }),
      ).toMatchObject({
        admitted: false,
        step: 2,
        reason: "walk_unreadable",
      })
    },
  )

  const MANAGER = node(3800, null, false)
  const underManager = (manager = MANAGER, parent = node(1, null, true)) => [
    node(CALLER.pid, rootFile("/usr/bin/omo-fake")),
    node(3000, EMULATOR),
    manager,
    parent,
  ]

  test("#given the user's own systemd manager, the MainPID of user@<uid>.service and a child of pid 1 #then the walk ends there and the listed emulator is admitted", async () => {
    expect(await classify({ walk: underManager(), userManagerPid: 3800 })).toMatchObject({
      admitted: true,
      destination: { walk_ended_at: { pid: 3800, started_at: "start-3800", by: "user_manager" } },
    })
  })

  test.each([
    [
      "a same-uid unreadable process that is not the MainPID",
      { walk: underManager(node(3801, null, false)), userManagerPid: 3800 },
    ],
    ["a failed MainPID query", { walk: underManager(), userManagerPid: null }],
    [
      "the MainPID whose parent is not pid 1",
      { walk: underManager(MANAGER, node(2, rootFile("/usr/bin/fake-reaper"))), userManagerPid: 3800 },
    ],
  ] as const)("#given %s #then the walk refuses with walk_unreadable", async (_name, change) => {
    expect(await classify(change)).toMatchObject({ admitted: false, step: 2, reason: "walk_unreadable" })
  })

  test("#given an unlisted emulator under the user's manager #then the emulator is judged and refused", async () => {
    const emulator = node(3000, homeFile("/home/u/.local/bin/term"))
    const walk = [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), emulator, MANAGER, node(1, null, true)]
    expect(await classify({ walk, holders: [emulator], userManagerPid: 3800 })).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })

  test("#given a root ancestor above an unlisted same-uid emulator #then the emulator is judged and refused", async () => {
    const emulator = node(3000, homeFile("/home/u/.local/bin/term"))
    expect(
      await classify({
        walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), emulator, node(1, null, true)],
        holders: [emulator],
      }),
    ).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
      holder_class: "unlisted",
    })
  })
})

describe("the shipped macOS hosts (the security owner's sign-off on #15597)", () => {
  const darwinHolder = (identity: ReturnType<typeof signed>) =>
    classify({ identityPlatform: "darwin", ...holding(identity) }, TERMINAL_HOSTS)

  test("#given Terminal.app under the reserved apple identity #then it is admitted", async () => {
    expect(await darwinHolder(signed("apple", "com.apple.Terminal"))).toMatchObject({ admitted: true })
  })

  test("#given Ghostty signed by its recorded team #then it is admitted", async () => {
    const ghostty = TERMINAL_HOSTS.admitted.find(
      (rule) => rule.kind === "darwin_signature" && rule.bundle_id === "com.mitchellh.ghostty",
    )
    if (ghostty === undefined || ghostty.kind !== "darwin_signature") throw new Error("no Ghostty entry")
    expect(await darwinHolder(signed(ghostty.team_id, ghostty.bundle_id))).toMatchObject({ admitted: true })
  })

  test("#given a non-Apple binary that calls itself com.apple.Terminal #then it is refused as unlisted", async () => {
    expect(await darwinHolder(signed("TEAMOTHER1", "com.apple.Terminal"))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })

  test("#given Finder, Apple-anchored but not a listed host #then it is refused as unlisted", async () => {
    expect(await darwinHolder(signed("apple", "com.apple.finder"))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })

  test("#given Ghostty's recorded team and bundle id on code whose signature does not verify #then it is refused", async () => {
    const ghostty = TERMINAL_HOSTS.admitted.find(
      (rule) => rule.kind === "darwin_signature" && rule.bundle_id === "com.mitchellh.ghostty",
    )
    if (ghostty === undefined || ghostty.kind !== "darwin_signature") throw new Error("no Ghostty entry")
    expect(await darwinHolder(signed(ghostty.team_id, ghostty.bundle_id, false))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })

  test("#given Ghostty's bundle id under another team #then it is refused as unlisted", async () => {
    expect(await darwinHolder(signed("TEAMOTHER1", "com.mitchellh.ghostty"))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })
})

describe("the shipped Linux hosts (the security owner's sign-off on #15644)", () => {
  const linuxHolder = (identity: ReturnType<typeof rootFile>) => classify(holding(identity), TERMINAL_HOSTS)

  test.each([
    ["Alacritty", "/usr/bin/alacritty"],
    ["kitty", "/usr/bin/kitty"],
    ["GNOME Terminal", "/usr/libexec/gnome-terminal-server"],
    ["xterm", "/usr/bin/xterm"],
  ])("#given %s, root-owned at %s, holding the pty #then it is admitted", async (_name, path) => {
    expect(await linuxHolder(rootFile(path))).toMatchObject({
      admitted: true,
      destination: { host: { identity: `linux_file:${path}` } },
    })
  })

  test("#given a copy at an admitted path that is not root-owned along its chain #then it is refused", async () => {
    expect(await linuxHolder(homeFile("/usr/bin/kitty"))).toMatchObject({ admitted: false, reason: "holder_unlisted" })
  })

  test("#given an emulator hosted by an interpreter (its executable is python3) #then it is refused", async () => {
    expect(await linuxHolder(rootFile("/usr/bin/python3"))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
    })
  })

  test("#given Konsole, held by the security owner for its same-user D-Bus input path #then it is refused", async () => {
    expect(await linuxHolder(rootFile("/usr/bin/konsole"))).toMatchObject({
      admitted: false,
      reason: "holder_unlisted",
      holder_class: "unlisted",
    })
  })
})

describe("step 4, the confirmation code", () => {
  test("#given input typed before the code was shown #then it is flushed first and the code typed afterwards confirms", async () => {
    const world = confirmWorld({ typedAhead: ["493817"], answers: ["493817"] })
    const answer = await confirmCode(await admitted(), world.ports)
    expect(answer).toMatchObject({ admitted: true, confirmed: true })
    expect(world.events.slice(0, 2)).toEqual(["flush:1", "random:6"])
    expect(world.written()).toContain("493817")
  })

  test("#given a wrong code #then it refuses with code_wrong and writes nothing after the prompt", async () => {
    const world = confirmWorld({ answers: ["000000"] })
    const answer = await confirmCode(await admitted(), world.ports)
    expect(answer).toEqual({ admitted: false, code: "terminal_not_admitted", step: 4, reason: "code_wrong" })
    expect(world.events.at(-1)).toBe("read")
  })

  test.each([
    ["the terminal closed", null],
    ["an empty line", ""],
  ])("#given %s instead of a code #then it refuses with code_missing", async (_name, line) => {
    const world = confirmWorld({ answers: [line] })
    expect(await confirmCode(await admitted(), world.ports)).toMatchObject({ admitted: false, reason: "code_missing" })
  })

  test("#given no code within sixty seconds #then it refuses with code_late", async () => {
    const world = confirmWorld({ answers: [] })
    const pending = confirmCode(await admitted(), world.ports)
    await world.blocked
    world.advance(60_000)
    expect(await pending).toMatchObject({ admitted: false, step: 4, reason: "code_late" })
  })

  test("#given a second attempt on the same admission #then it refuses without reading the terminal again", async () => {
    const first = confirmWorld({ answers: ["000000"] })
    const admission = await admitted()
    await confirmCode(admission, first.ports)
    const second = confirmWorld({ answers: ["493817"] })
    expect(await confirmCode(admission, second.ports)).toMatchObject({ admitted: false, reason: "code_wrong" })
    expect(second.events).toEqual([])
  })
})

describe("step 5, the one display", () => {
  async function confirmed() {
    const world = confirmWorld({ answers: ["493817", ""] })
    const answer = await confirmCode(await admitted(), world.ports)
    if (!answer.admitted) throw new Error("fixture refused")
    return { answer, world }
  }

  test("#given a confirmed terminal #when the person acknowledges #then the value was shown only on the alternate screen, which is wiped and left", async () => {
    const { answer, world } = await confirmed()
    const before = world.events.length
    expect(await showOnce(answer, world.ports, (write) => write("CANARY-ACCESS-TOKEN"))).toBe("acknowledged")
    const shown = world.events.slice(before).join("|")
    expect(shown.indexOf("\u001b[?1049h")).toBeLessThan(shown.indexOf("CANARY-ACCESS-TOKEN"))
    expect(shown.endsWith("write:\u001b[2J\u001b[H\u001b[?1049l")).toBe(true)
  })

  test("#given a confirmed terminal #when nobody acknowledges within the timeout #then the screen is wiped and left anyway", async () => {
    const world = confirmWorld({ answers: ["493817"] })
    const answer = await confirmCode(await admitted(), world.ports)
    if (!answer.admitted) throw new Error("fixture refused")
    const shown = showOnce(answer, world.ports, (write) => write("CANARY-ACCESS-TOKEN"))
    await world.blocked
    world.advance(60_000)
    expect(await shown).toBe("timed_out")
    expect(world.events.at(-1)).toBe("write:\u001b[2J\u001b[H\u001b[?1049l")
  })

  test("#given a confirmation forged from an admission that skipped the code #then nothing can be shown on it", async () => {
    const world = confirmWorld()
    const forged = { ...(await admitted()), confirmed: true as const }
    await expect(showOnce(forged, world.ports, (write) => write("CANARY-ACCESS-TOKEN"))).rejects.toBeInstanceOf(
      NotConfirmedError,
    )
    expect(world.written()).toBe("")
  })

  test("#given a confirmation already used for one display #then a second display is refused", async () => {
    const { answer, world } = await confirmed()
    await showOnce(answer, world.ports, (write) => write("CANARY-ACCESS-TOKEN"))
    await expect(showOnce(answer, world.ports, (write) => write("CANARY-ACCESS-TOKEN"))).rejects.toBeInstanceOf(
      NotConfirmedError,
    )
  })
})
