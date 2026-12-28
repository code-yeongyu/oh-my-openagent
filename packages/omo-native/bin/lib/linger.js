import { existsSync } from "node:fs"
import { userInfo } from "node:os"

/** A systemd user manager, and every unit below it, ends with the last login session unless the user lingers. */
export const userLingers = (user = userInfo().username, root = "/var/lib/systemd/linger") =>
  existsSync(`${root}/${user}`)

export const bootedWithSystemd = () => existsSync("/run/systemd/system")
