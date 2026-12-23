import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { compiledUpdate } from "../compiled-update"
import * as receipts from "../install-receipt"
import * as updates from "../compiled-update-channel"

// omo#17678: a beta is published as a plain X.Y.Z and promoted later, so only the channel says what is stable.
const ASSET = "omo-linux-x64"
const release = (version: string) => ({ tag_name: `v${version}`, assets: [{ name: ASSET }] })
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root)
})

async function update(input: { running: string; channel: "latest" | "beta"; stable: string; releases: string[] }) {
  const installed: string[] = []
  const result = await compiledUpdate({
    omoAiVersion: input.running,
    releaseTarget: "linux-x64",
    destination: "/opt/omo/omo",
    platform: "linux",
    arch: "x64",
    channel: input.channel,
    fetchStableVersion: async () => input.stable,
    fetchReleases: async () => input.releases.map(release),
    install: async (request) => {
      installed.push(request.version)
    },
    args: ["update"],
  })
  return { output: result.output, exitCode: result.exitCode, installed }
}

function install(channel: string) {
  const root = mkdtempSync(join(tmpdir(), "omo-update-channel-"))
  roots.push(root)
  const omoHome = join(root, ".omo")
  mkdirSync(omoHome)
  const launcher = join(root, "omo")
  writeFileSync(launcher, "launcher bytes")
  const receipt = { schema: 1, method: "standalone", channel, version: "5.1.164", asset: ASSET, binPath: launcher }
  writeFileSync(join(root, receipts.SIDECAR_RECEIPT_NAME), JSON.stringify(receipt))
  return { launcher, omoHome, sidecar: join(root, receipts.SIDECAR_RECEIPT_NAME) }
}

describe("the release an update moves to (#17678)", () => {
  test("#given a stable install and a newer release that is not promoted #when it updates #then nothing is installed", async () => {
    const result = await update({
      running: "5.1.164",
      channel: "latest",
      stable: "5.1.164",
      releases: ["5.1.181", "5.1.164"],
    })
    expect(result).toEqual({ output: "omo 5.1.164 is the newest stable release", exitCode: 0, installed: [] })
  })

  test("#given a stable install #when that release is promoted #then the update installs it", async () => {
    const result = await update({
      running: "5.1.164",
      channel: "latest",
      stable: "5.1.181",
      releases: ["5.1.182", "5.1.181", "5.1.164"],
    })
    expect(result).toEqual({ output: "omo updated 5.1.164 -> 5.1.181", exitCode: 0, installed: ["5.1.181"] })
  })

  test("#given an install already on an unpromoted release #when it updates #then it is neither moved on nor downgraded", async () => {
    const result = await update({
      running: "5.1.181",
      channel: "latest",
      stable: "5.1.164",
      releases: ["5.1.182", "5.1.181", "5.1.164"],
    })
    expect(result).toEqual({
      output: "omo 5.1.181 is newer than the newest stable release, 5.1.164",
      exitCode: 0,
      installed: [],
    })
  })

  test("#given a beta install #when an unpromoted release is newer #then the update installs it", async () => {
    const result = await update({
      running: "5.1.164",
      channel: "beta",
      stable: "5.1.164",
      releases: ["5.1.181", "5.1.164"],
    })
    expect(result).toEqual({ output: "omo updated 5.1.164 -> 5.1.181", exitCode: 0, installed: ["5.1.181"] })
  })
})

describe("the channel an install follows (#17678)", () => {
  for (const [recorded, follows] of [
    ["beta", "beta"],
    ["latest", "latest"],
    ["pinned", "latest"],
  ] as const) {
    test(`#given a receipt that says ${recorded} #then updates follow ${follows}`, () => {
      const f = install(recorded)
      expect(receipts.installUpdateChannel({ ...f, version: "5.1.164" })).toBe(follows)
    })
  }

  test("#given no receipt #then a prerelease follows beta and any other version follows latest", () => {
    const f = install("beta")
    const launcher = join(f.omoHome, "omo")
    expect(receipts.installUpdateChannel({ launcher, omoHome: f.omoHome, version: "5.2.0-beta.1" })).toBe("beta")
    expect(receipts.installUpdateChannel({ launcher, omoHome: f.omoHome, version: "5.1.181" })).toBe("latest")
  })

  test("#given a beta install moved to a plain X.Y.Z #when the new launcher starts #then its receipt still says beta", () => {
    const f = install("beta")
    receipts.reconcileInstallReceipts({ ...f, version: "5.1.181", asset: ASSET })
    expect(JSON.parse(readFileSync(f.sidecar, "utf8"))).toMatchObject({ version: "5.1.181", channel: "beta" })
  })
})

describe("the promoted version lookup (#17678)", () => {
  async function lookup(answers: Record<string, () => Response>) {
    const asked: string[] = []
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      asked.push(url)
      return answers[url]?.() ?? new Response("unavailable", { status: 503 })
    }) as typeof fetch)
    try {
      return { version: await updates.fetchStableVersion().catch((error: Error) => error.message), asked }
    } finally {
      fetchSpy.mockRestore()
    }
  }
  const mirror = "https://get.omo.dev/channels/latest"
  const npm = "https://registry.npmjs.org/-/package/omo-ai/dist-tags"

  test("#given the installer mirror answers #then its latest channel is used and npm is not asked", async () => {
    expect(await lookup({ [mirror]: () => new Response("5.1.164\n") })).toEqual({ version: "5.1.164", asked: [mirror] })
  })

  test("#given the mirror is down or answers something else #then npm's latest tag is used", async () => {
    const tags = () => Response.json({ beta: "5.1.181", latest: "5.1.164" })
    expect(await lookup({ [npm]: tags })).toEqual({ version: "5.1.164", asked: [mirror, npm] })
    expect(await lookup({ [mirror]: () => new Response("<html>"), [npm]: tags })).toEqual({
      version: "5.1.164",
      asked: [mirror, npm],
    })
  })

  test("#given neither names a version #then the lookup fails instead of guessing", async () => {
    expect((await lookup({})).version).toBe("neither get.omo.dev nor npm names the newest stable release")
  })
})
