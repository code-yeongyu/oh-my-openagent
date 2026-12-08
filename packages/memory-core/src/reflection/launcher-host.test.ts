import { describe, expect, test } from "bun:test"

import { createLauncherMachineIdReader, launcherHostOwnership, launcherMachineHash } from "./launcher-host"

const HARDWARE_ID = "0123456789abcdef0123456789abcdef"
const MACHINE = launcherMachineHash(HARDWARE_ID)

function probe(hostname: string, machineId: string | null | "fails-if-read") {
  return {
    hostname: () => hostname,
    machineId: async () => {
      if (machineId === "fails-if-read") throw new Error("the launcher machine id was looked up")
      return machineId
    },
  }
}

describe("reflection launcher host ownership (#11818, #11822)", () => {
  test.each([
    [
      "the same machine under a new hostname",
      { hostname: "Mac-765", machineId: MACHINE },
      probe("Mac-424", MACHINE),
      "local",
    ],
    [
      "another machine sharing the hostname",
      { hostname: "MacBook-Pro", machineId: launcherMachineHash("fedcba9876543210fedcba9876543210") },
      probe("MacBook-Pro", MACHINE),
      "other-host",
    ],
    [
      "a legacy record with the same hostname",
      { hostname: "host-a", machineId: undefined },
      probe("host-a", "fails-if-read"),
      "local",
    ],
    [
      "a legacy record with another hostname",
      { hostname: "host-a", machineId: undefined },
      probe("host-b", "fails-if-read"),
      "other-host",
    ],
    [
      "a recorded id on a platform with no id",
      { hostname: "host-a", machineId: MACHINE },
      probe("host-a", null),
      "machine-unknown",
    ],
  ] as const)("#given %s #when ownership is decided #then it is %s", async (_name, record, current, expected) => {
    expect(await launcherHostOwnership(record, current)).toBe(expected)
  })

  test("#given a hardware id #when it is hashed #then the record never carries the raw id", () => {
    expect(MACHINE).toMatch(/^[0-9a-f]{64}$/)
    expect(MACHINE).not.toContain(HARDWARE_ID)
    expect(launcherMachineHash(HARDWARE_ID)).toBe(MACHINE)
  })

  // Known answer: sha256("omo-reflection-launcher-machine:" + id). Recorded hashes on disk must keep matching,
  // so a changed domain prefix or hash input is a breaking change, not a refactor.
  test("#given a fixed hardware id #when it is hashed #then it is the domain-separated sha256 known answer", () => {
    expect(launcherMachineHash(HARDWARE_ID)).toBe("394cf10acf3e1cf79594ac509b92b226f3d5eac8be2b0064e9d26656a88768a6")
  })

  test("#given a lookup that finds no id once #when asked again #then it retries and memoizes only the found id", async () => {
    const answers: (string | null)[] = [null, HARDWARE_ID]
    let reads = 0
    const read = createLauncherMachineIdReader(async () => {
      reads += 1
      return answers.shift() ?? null
    })

    expect(await read()).toBeNull()
    expect(await read()).toBe(MACHINE)
    expect(await read()).toBe(MACHINE)
    expect(reads).toBe(2)
  })
})
