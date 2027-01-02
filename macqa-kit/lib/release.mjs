// Row 0: the engine of a packaged omo, found, placed and started by the host's own code. Every other row starts the
// binary directly, and so cannot see a fault of this way.

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { connect } from "./engine.mjs"
import { engineEnv, until } from "./exec.mjs"
import { processes } from "./mac.mjs"
import { openScene } from "./scene.mjs"
import { judge, notRun } from "./verdict.mjs"

const COMPONENT = "packages/omo-senpi/src/components/computer-use"
const IDENTIFIER = "ai.sisyphuslabs.omo-computer-engine"
const HELPERS = { capture: "OMO_COMPUTER_CAPTURE_HELPER", overlay: "OMO_COMPUTER_PRESENCE_HELPER" }
/** What a user's shell could hold. The engine must never start it. */
const PLANTED = "/nonexistent/planted-helper"
const COMES_UP_MS = 5_000

/** The system as the launch code sees it. The tests put another in its place. */
const THIS_MAC = { platform: process.platform, arch: process.arch, home: homedir(), start: connect }

export async function releaseStart(ctx) {
  const { source } = ctx.build
  const { start, home, isSigned: trusts, ...system } = { ...THIS_MAC, ...ctx.releaseHost }
  const root = ctx.env.MACQA_PACKAGE
  if (!root) return [notRun("package", "MACQA_PACKAGE is not set: the directory of a packaged omo")]
  if (!existsSync(join(source, "node_modules"))) return [notRun("package", "bun install was not run in the source tree")]
  const { locateComputerEngine } = await import(join(source, "packages/omo-computer-engine/src/index.ts"))
  const { isSignedRelease } = await import(join(source, "packages/senpi-desktop-engine/src/release-signature.ts"))
  const { startEngine } = await import(join(source, COMPONENT, "engine-launch.ts"))
  const { handOverConsent } = await import(join(source, COMPONENT, "consent-file.ts"))
  const { resolveComputerSettings } = await import(join(source, "packages/senpi-desktop-tool/src/settings.ts"))

  const located = locateComputerEngine({ ...system, packageDirs: [root] })
  if (!located.path) return [notRun("package", located.refusal.message)]
  const isSigned = trusts ?? ((path) => isSignedRelease(path, IDENTIFIER))
  const files = ["omo-computer-engine", "omo-computer-capture-helper", "omo-computer-presence-helper"]
  const unsigned = files.find((name) => !isSigned(join(dirname(located.path), name)))
  if (unsigned) return [notRun("package", `${unsigned} has no release signature, and only a signed release starts this way`)]

  const settings = { ...resolveComputerSettings({}), enabled: true }
  const consent = await handOverConsent({ settings, permissions: { read: "allow", exec: "allow" } })
  const planted = Object.fromEntries(Object.values(HELPERS).map((name) => [name, PLANTED]))
  const env = { ...engineEnv(ctx.env), ...planted, ...consent.env, HOME: home, OMO_PACKAGE_DIR: root }
  const scene = await openScene(ctx)
  let given
  let engine
  try {
    const opened = await startEngine(undefined, { ...system, isSigned, env, packageDirs: [root] }, (found) => {
      given = found
      return start(found.command, found.env)
    }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    )
    engine = opened.value
    const fixed = dirname(given?.command ?? "")
    const named = Object.values(HELPERS).map((name) => given?.env[name])
    const isPlaced = fixed.includes(join("engines", "omo-computer-engine")) && named.every((path) => path && dirname(path) === fixed && existsSync(path))
    const cases = [
      judge("placed", isPlaced, `engine=${given?.command} helpers=${named.join(",")}`),
      judge("session-open", engine !== undefined, opened.error?.message ?? "answered, the stop path hears"),
    ]
    if (!engine) return cases
    const isRunning = (name) =>
      until(async () => (await processes(ctx.tools)).some(({ parent, command }) => parent === engine.pid && command.split(" ")[0] === given.env[name]), COMES_UP_MS, 50)
    const attempt = (work) => work().then((value) => ({ value }), (error) => ({ error }))
    // SkyLight takes a window without the helper. The whole screen always needs it.
    const picture = await attempt(() => engine.call("capture", { target: "desktop" }))
    const cameUp = Boolean(await isRunning(HELPERS.capture))
    cases.push(judge("capture", picture.value !== undefined && cameUp, `helper=${cameUp} ${picture.error?.message ?? "picture taken"}`))
    const entered = await attempt(async () => {
      await engine.call("control.grant", { reason: "real-Mac check", confirmationId: "macqa" })
      await engine.call("capture", { target: scene.target.id })
      return engine.call("move", { target: scene.target.id, x: 20, y: 60, delivery: "foreground" })
    })
    const isShown = Boolean(await isRunning(HELPERS.overlay))
    cases.push(judge("overlay", entered.value !== undefined && isShown, `helper=${isShown} ${entered.error?.message ?? "entered the window"}`))
    return cases
  } finally {
    await engine?.close()
    await consent.remove()
    await scene.close()
  }
}
