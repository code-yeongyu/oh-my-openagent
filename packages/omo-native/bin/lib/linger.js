import { execFileSync } from "node:child_process"

/**
 * A systemd user manager, and every unit below it, ends with the last login session unless the user lingers. Asked by
 * uid, because `$USER` can be unset or name another user. No answer (no logind, a container) counts as lingering:
 * nothing there ends a process at a logout.
 */
export function userLingers(uid = process.getuid?.(), loginctl = "loginctl") {
  try {
    const answer = execFileSync(loginctl, ["show-user", String(uid), "-p", "Linger", "--value"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_000,
    })
    return answer.trim() !== "no"
  } catch {
    return true
  }
}
