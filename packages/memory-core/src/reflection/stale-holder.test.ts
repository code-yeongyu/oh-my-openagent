import { describe, expect, test } from "bun:test"
import { join } from "node:path"

import { classifyReflectionLockHolder, getStableLocalHostId, isReflectionHostLocal } from "./stale-holder"
import {
  deadHolder,
  LAUNCHER,
  lock,
  LOCK,
  REFLECTION_DIR,
  RUN,
  SCENARIOS,
  probeFor,
} from "./stale-holder.scenarios.test-support"

function sameHost(
  recorded: { readonly hostname: string; readonly hostId?: string },
  current: { readonly hostname: string; readonly hostId?: string | null },
): Promise<boolean> {
  return isReflectionHostLocal(recorded.hostname, recorded.hostId, {
    hostname: () => current.hostname,
    hostId: () => current.hostId ?? null,
  })
}

describe("reflection lock holder decision (#10377)", () => {
  // Each fail-closed rule has its own scenario that changes exactly one fact of a provably dead
  // holder, so removing that rule changes this scenario's verdict.
  test.each(
    SCENARIOS.map(
      (scenario) =>
        [scenario.rule === undefined ? scenario.name : `${scenario.name} [rule:${scenario.rule}]`, scenario] as const,
    ),
  )("#given %s #when the holder is classified #then the verdict is exact", async (_name, scenario) => {
    expect(await classifyReflectionLockHolder(REFLECTION_DIR, probeFor(scenario.facts))).toEqual(scenario.expected)
  })

  test("#given a start-identity reader that throws #when the launcher is alive #then it stays live instead of failing", async () => {
    const scenario = SCENARIOS.find((entry) => entry.rule === "pid-reused")
    if (scenario === undefined) throw new Error("missing scenario")
    const probe = {
      ...probeFor(scenario.facts),
      getProcessStartIdentity: async () => {
        throw new Error("ps failed")
      },
    }
    expect(await classifyReflectionLockHolder(REFLECTION_DIR, probe)).toEqual({
      state: "live",
      runId: "reflection-run-64",
    })
  })

  describe("stable host identity across roaming and multi-device sync (#11818)", () => {
    test("#given a legacy lock without a host id #when checked #then no machine probe is needed", async () => {
      let probes = 0
      const local = await isReflectionHostLocal("my-workstation", undefined, {
        hostname: () => "my-workstation",
        hostId: () => {
          probes += 1
          return "unused"
        },
      })
      expect(local).toBe(true)
      expect(probes).toBe(0)
    })

    test("#given matching hostnames with different machine ids #when checked #then they stay foreign", async () => {
      expect(await sameHost({ hostname: "Mac-765", hostId: "mac-a" }, { hostname: "Mac-765", hostId: "mac-b" })).toBe(
        false,
      )
    })

    test("#given another machine's record whose pid is alive there #when classified #then it stays stuck and is never cleared", async () => {
      const baseScenario = SCENARIOS.find((s) => s.rule === undefined)
      if (!baseScenario) throw new Error("missing base scenario")
      const facts = {
        ...baseScenario.facts,
        files: {
          ...baseScenario.facts.files,
          [join(REFLECTION_DIR, "active.lock")]: JSON.stringify({
            runId: "reflection-run-64",
            launcherPid: 11096,
            launcherHostname: "remote-mac",
            launcherHostId: "host-remote-123",
          }),
        },
        pids: {
          11096: "alive" as const,
        },
      }
      const probe = {
        ...probeFor(facts),
        hostname: () => "Mac-424",
        hostId: () => "host-local-456",
      }
      expect(await classifyReflectionLockHolder(REFLECTION_DIR, probe)).toEqual({
        state: "stuck",
        runId: "reflection-run-64",
        reason: "it is owned by host remote-mac, which cannot be checked from here",
      })
    })

    test("#given a legacy record with only the old hostname field #when checked #then it matches only the same hostname", async () => {
      expect(await sameHost({ hostname: "my-workstation" }, { hostname: "my-workstation", hostId: "host-123" })).toBe(
        true,
      )
      expect(await sameHost({ hostname: "old-hostname" }, { hostname: "new-hostname", hostId: "host-123" })).toBe(false)
    })

    test("#given the DHCP-rename case from #11818 with same hostId and different hostname #when classified #then it is reclaimed as dead", async () => {
      const baseScenario = SCENARIOS.find((s) => s.rule === undefined)
      if (!baseScenario) throw new Error("missing base scenario")
      const facts = {
        ...baseScenario.facts,
        files: {
          ...baseScenario.facts.files,
          [join(REFLECTION_DIR, "active.lock")]: JSON.stringify({
            runId: "reflection-run-64",
            launcherPid: 11096,
            launcherHostname: "Mac-765",
            launcherHostId: "MacBook-Pro",
          }),
        },
      }
      const probe = {
        ...probeFor(facts),
        hostname: () => "Mac-424",
        hostId: () => "MacBook-Pro",
      }
      expect(await classifyReflectionLockHolder(REFLECTION_DIR, probe)).toEqual({
        state: "dead",
        runId: "reflection-run-64",
      })
    })

    // The production hostname read and comparison run with only the machine-id probe injected.
    test("#given the production comparison and a foreign machine id #when the lock is classified #then it stays stuck", async () => {
      const facts = {
        files: {
          [join(REFLECTION_DIR, "active.lock")]: JSON.stringify({
            runId: "reflection-run-64",
            launcherPid: 11096,
            launcherHostname: "their-mac",
            launcherHostId: "their-machine",
          }),
          [join(REFLECTION_DIR, "runs", "reflection-run-64", "outcome.json")]: JSON.stringify({
            version: 1,
            runId: "reflection-run-64",
            attempt: 1,
            finishedAt: "2026-10-17T00:00:00.000Z",
            childExit: { code: 0, signal: null },
            timedOut: false,
          }),
        },
        pids: { 11096: "alive" as const },
        starts: {},
      }
      const fixtures = probeFor(facts)
      const probe = {
        readText: fixtures.readText,
        getPidLiveness: fixtures.getPidLiveness,
        getProcessStartIdentity: fixtures.getProcessStartIdentity,
        hostId: () => "our-machine",
      }
      expect(await classifyReflectionLockHolder(REFLECTION_DIR, probe)).toEqual({
        state: "stuck",
        runId: "reflection-run-64",
        reason: "it is owned by host their-mac, which cannot be checked from here",
      })
    })

    // An id lookup that fails or times out answers `null`. Treating that as "another host" would
    // leave the machine unable to reclaim its own lock, so the hostname rule has to decide.
    test("#given a recorded id and an unknown current id #when the hostnames match #then it is still this host", async () => {
      expect(
        await sameHost({ hostname: "MacBook-Pro", hostId: "our-machine" }, { hostname: "MacBook-Pro", hostId: null }),
      ).toBe(true)
    })

    test("#given a recorded id and an unknown current id #when the hostnames differ #then it stays foreign", async () => {
      expect(
        await sameHost({ hostname: "Mac-765", hostId: "our-machine" }, { hostname: "Mac-424", hostId: null }),
      ).toBe(false)
    })

    test("#given a recorded id and an unknown current id #when classified #then the lock is reclaimed here", async () => {
      const baseScenario = SCENARIOS.find((s) => s.rule === undefined)
      if (!baseScenario) throw new Error("missing base scenario")
      const facts = {
        ...baseScenario.facts,
        files: {
          ...baseScenario.facts.files,
          [join(REFLECTION_DIR, "active.lock")]: JSON.stringify({
            runId: "reflection-run-64",
            launcherPid: 11096,
            launcherHostname: "MacBook-Pro",
            launcherHostId: "our-machine",
          }),
        },
      }
      const probe = { ...probeFor(facts), hostname: () => "MacBook-Pro", hostId: () => null }
      expect(await classifyReflectionLockHolder(REFLECTION_DIR, probe)).toEqual({
        state: "dead",
        runId: "reflection-run-64",
      })
    })

    test("#given this platform #when the machine id is resolved #then it is hashed or absent", async () => {
      const id = await getStableLocalHostId()
      if (process.platform !== "darwin") {
        expect(id).toBeNull()
        return
      }
      if (id !== null) expect(id).toMatch(/^[0-9a-f]{64}$/)
    })
  })

  // #15362: an older reader recorded the launcher start as local wall time (`ps-lstart:`); the zone bound (any POSIX offset,
  // up to 24:59:59 either way, #15383), not the scheme, decides whether the live process started then.
  test.each([
    [
      "no zone offset maps onto",
      "dead",
      "ps-lstart:Tue Sep 15 14:59:03 2026",
      "ps-lstart-utc:Thu Sep 17 14:59:03 2026",
    ],
    [
      "a real zone offset maps onto",
      "live",
      "ps-lstart:Tue Sep 15 23:59:03 2026",
      "ps-lstart-utc:Tue Sep 15 14:59:03 2026",
    ],
    [
      "names, in another scheme (#8304), the same instant as",
      "live",
      "ps-lstart:Tue Sep 15 15:00:00 2026",
      "proc-start-epoch:1789452000",
    ],
  ] as const)(
    "#given a live launcher whose legacy ps-lstart start %s its live start #when the holder is classified #then it is %s",
    async (_name, state, recorded, actual) => {
      // given
      const facts = deadHolder({
        files: { [LOCK]: lock({ launcherProcessStart: recorded }) },
        pids: { [LAUNCHER]: "alive" },
        starts: { [LAUNCHER]: actual },
      })

      // when
      const verdict = await classifyReflectionLockHolder(REFLECTION_DIR, probeFor(facts))

      // then
      expect(verdict).toEqual({ state, runId: RUN })
    },
  )
})
