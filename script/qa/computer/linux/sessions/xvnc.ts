// The `xvnc` session: TigerVNC's X server with xfwm4 and its compositor, on a private D-Bus with
// the AT-SPI launcher. Unlike Xvfb it has a keyboard and a pointer that are not XTEST devices, so
// a scenario can be the user: type, click and press the stop chord (lib/rfb-user.ts). The VNC
// side listens on a socket file inside the run directory and on no network port.
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { until, type Processes } from "../lib/procs.ts"
import { privateDirs } from "../lib/runtime-dirs.ts"
import { missingTools, wmOwnsRoot } from "../lib/session-checks.ts"
import { resolveTool } from "../lib/tools.ts"
import type { Stage } from "../lib/scenario.ts"

const NUMBER = 138
const DISPLAY = `:${NUMBER}`
const TOOLS = ["Xvnc", "xdpyinfo", "xprop", "xfwm4", "dbus-daemon", "dbus-send", "at-spi-bus-launcher"]

/** Where the session's VNC server listens. */
export function rfbSocket(stage: Stage): string {
  return join(stage.runDir, "rfb")
}

export async function start(procs: Processes, runDir: string): Promise<Stage> {
  const missing = missingTools(TOOLS, (tool) => resolveTool(tool) !== null)
  if (missing.length > 0) throw new Error(`this host lacks ${missing.join(", ")}`)
  if (existsSync(`/tmp/.X11-unix/X${NUMBER}`)) throw new Error(`display ${DISPLAY} is taken`)
  const bin = (tool: string): string => resolveTool(tool) ?? tool
  const home = join(runDir, "home")
  mkdirSync(home, { mode: 0o700 })
  const env: Record<string, string | undefined> = {
    DISPLAY,
    HOME: home,
    WAYLAND_DISPLAY: undefined,
    XAUTHORITY: undefined,
    XDG_SESSION_TYPE: "x11",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    ...privateDirs(runDir),
  }
  const address = `unix:path=${join(runDir, "bus")}`
  procs.start("dbus-daemon", [bin("dbus-daemon"), "--session", `--address=${address}`, "--nofork"], env)
  env.DBUS_SESSION_BUS_ADDRESS = address
  const names = ["/org/freedesktop/DBus", "org.freedesktop.DBus.ListNames"]
  await until(
    () =>
      procs
        .run([bin("dbus-send"), "--session", "--dest=org.freedesktop.DBus", "--print-reply", ...names], env)
        .then((ran) => ran.code === 0),
    "the private bus to answer",
  )
  const rfb = join(runDir, "rfb")
  const server = ["-geometry", "1280x800", "-depth", "24", "-SecurityTypes", "None", "-nolisten", "tcp"]
  procs.start("Xvnc", [bin("Xvnc"), DISPLAY, ...server, "-rfbunixpath", rfb, "-rfbport", "-1"], env)
  await until(
    () => procs.run([bin("xdpyinfo"), "-display", DISPLAY], env).then((ran) => ran.code === 0),
    "Xvnc to answer xdpyinfo",
  )
  procs.start("at-spi", [bin("at-spi-bus-launcher"), "--launch-immediately"], env)
  procs.start("xfwm4", [bin("xfwm4"), "--display", DISPLAY, "--compositor=on", "--vblank=off"], env)
  await until(
    () =>
      procs
        .run([bin("xprop"), "-root", "_NET_SUPPORTING_WM_CHECK"], env)
        .then((ran) => ran.code === 0 && wmOwnsRoot(ran.stdout)),
    "xfwm4 to own the root window",
  )
  return { session: "xvnc", display: DISPLAY, env, runDir }
}
