import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { sightingsOf } from "./default-ports"
import { sshTarget } from "./ssh-target"

describe("sightingsOf", () => {
  test("#given the caller's device service is not running #when read #then unavailable, so read_back refuses at once", () => {
    expect(sightingsOf("not_running")).toBe("unavailable")
  })

  test("#given the caller's device service did not answer in time #when read #then no sighting yet, so the wait goes on", () => {
    expect(sightingsOf("no_answer")).toEqual([])
  })

  test("#given the service's rows #when read #then each row's online state", () => {
    expect(
      sightingsOf([
        { id: "a", online: true },
        { id: "b", online: false },
      ]),
    ).toEqual([
      { id: "a", state: "online" },
      { id: "b", state: "offline" },
    ])
  })
})

describe("sshTarget", () => {
  const knownDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("omo-enroll-known-"))

  test("#given a host or user starting with - #when the target is made #then it throws before any ssh runs", () => {
    expect(() => sshTarget({ host: "-oProxyCommand=x" })).toThrow("invalid_host")
    expect(() => sshTarget({ host: "target.example.test", user: "-x" })).toThrow("invalid_user")
  })

  test("#given a host key and a port nothing listens on #when exec runs #then unreachable and no known-hosts dir is left", async () => {
    const before = knownDirs()
    const target = sshTarget({ host: "127.0.0.1", port: 1, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIfixture" })
    await expect(target.exec("true")).rejects.toMatchObject({ kind: "unreachable" })
    expect(knownDirs().filter((name) => !before.includes(name))).toEqual([])
  })
})
