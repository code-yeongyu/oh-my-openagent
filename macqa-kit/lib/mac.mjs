// What the kit reads from the machine. Every program goes through `tools`, so the tests can put others in their place.

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { hostname, userInfo } from "node:os"
import { join } from "node:path"
import { run } from "./exec.mjs"

const OURS = [
  "omo-computer-engine",
  "omo-computer-presence-helper",
  "omo-computer-capture-helper",
  "input_guard_live",
  "input_guard_listen_only",
  "live_session",
  "guard-fixture",
  "qa-windows",
  "qa-open",
  "qa-presence",
]
export const HELPER = "omo-computer-presence-helper"

export const TOOLS = {
  ps: "/bin/ps",
  sw_vers: "/usr/bin/sw_vers",
  sysctl: "/usr/sbin/sysctl",
  scutil: "/usr/sbin/scutil",
  getconf: "/usr/bin/getconf",
  open: "/usr/bin/open",
  pkill: "/usr/bin/pkill",
  defaults: "/usr/bin/defaults",
}

const text = async (command, args) => (await run(command, args, { limitMs: 15_000 })).out.trim()

export async function names(tools = TOOLS) {
  const own = hostname()
  const known = [own, own.replace(/\.local$/, "")]
  if (process.platform === "darwin")
    for (const key of ["ComputerName", "LocalHostName"]) known.push(await text(tools.scutil, ["--get", key]))
  return [...new Set(known.filter(Boolean))]
}

export const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")

export async function desktop(bin) {
  const seen = await text(join(bin, "desk"), ["json"])
  return seen.startsWith("{") ? JSON.parse(seen) : undefined
}

export async function machine(bin, tools = TOOLS) {
  const seen = await desktop(bin)
  const vmm = await text(tools.sysctl, ["-n", "kern.hv_vmm_present"])
  return {
    host: hostname(),
    macos: `${await text(tools.sw_vers, ["-productVersion"])} (${await text(tools.sw_vers, ["-buildVersion"])})`,
    model: await text(tools.sysctl, ["-n", "hw.model"]),
    vm: vmm === "1" ? "yes" : vmm === "0" ? "no" : "unknown",
    displays: seen?.displays ?? "unread",
  }
}

/** Every process of ours: engines, helpers, examples and windows. */
export async function processes(tools = TOOLS) {
  // Without -a only this user's processes: nobody else's are read.
  const list = await text(tools.ps, ["-xo", "pid=,ppid=,command="])
  return list.split("\n").flatMap((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []
    const name = command?.split(" ").slice(0, 2).map((word) => word.split("/").at(-1).replace(/-[0-9a-f]{16}$/, "")).find((word) => OURS.includes(word))
    return name ? [{ pid: Number(pid), parent: Number(parent), name, command }] : []
  })
}

/** Where the engine keeps the foreground slot and the locks of its sessions. */
export async function leases(tools = TOOLS) {
  return join(await text(tools.getconf, ["DARWIN_USER_TEMP_DIR"]), "omo-computer", String(userInfo().uid), "leases")
}

/** `file` says whether the slot's file is there; `live` how many sessions still hold their lock. Only a live one keeps it. */
export async function slot(bin, tools = TOOLS) {
  const dir = await leases(tools)
  const live = Number(await text(join(bin, "desk"), ["locks", join(dir, "sessions")]))
  return { file: existsSync(join(dir, "control-slot.json")), live: Number.isNaN(live) ? "unread" : live }
}
