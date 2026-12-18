import type { EnrollTarget } from "../../../packages/omo-senpi/src/components/omo-sdk/enroll"
import { SIGN_IN_EXITED } from "../../../packages/omo-senpi/src/components/omo-sdk/enroll/remote"
import { TargetError } from "../../../packages/omo-senpi/src/components/omo-sdk/enroll/target"
import type { Recorder } from "./recorder"

// The machine devices.enroll acts on (port `target`, the box dialect core's exec and spawn), standing in for the `"$target"`
// marker of a scenario's input. It answers each of enroll's programs as omo installed on that machine would, from the
// scenario's given state; every call is recorded with the program it ran, the options file with the options written.
//
// given target: `reach` (`unreachable`, `auth`, `host_unverified`: every call throws the dialect's error), `os`, `arch`,
// `omo` (`present` | `absent`), `install` (`ok` | `fails`), `account` (`signed_out` | `locked` | `unavailable` |
// `{ device }`, signed in), `sign_in` (`signed_in` | `pending`, never answering | `{ refused: code }` |
// `{ device_service }` | `machine_exists`, refused unless the options replace), `device` (the new device's id),
// `routes` (what `--check` advertises; both by default) and `invite` (`redeemed` | `{ refused: code }`, the redeem's
// answer), `service` (`install_failed`: read_back's probe finds no service and no background enable; otherwise it
// reports a connected service). An invite step is recorded by its step alone (`keys`, `redeem`): the invite on its stdin is never recorded.

type SignIn =
  "signed_in" | "pending" | "machine_exists" | { readonly refused: string } | { readonly device_service: string }

const WORK_DIR = "/tmp/omo-enroll.Parity01"
const json = (value: unknown): string => JSON.stringify(value)

function programOf(command: string): string {
  if (command.includes("remote status --json")) return "service_status"
  if (command.startsWith("uname -s")) return "preflight"
  if (command.includes("account sign-in --check")) return "sign_in_check"
  if (command.includes("account sign-in --stdin")) return "sign_in"
  if (command.includes("account show")) return "account_show"
  if (command.includes("mktemp -d")) return "work_dir"
  if (command.startsWith("umask 077 && cat >")) return "options"
  if (command.includes(SIGN_IN_EXITED)) return "sign_in_poll"
  if (command.includes("rm -rf --")) return "clean_up"
  return "install"
}

export function targetPort(recorder: Recorder): EnrollTarget {
  const given = recorder.given("target")
  const signIn = (given["sign_in"] ?? "signed_in") as SignIn
  const account = given["account"] ?? "signed_out"
  let options: { readonly deviceName?: string; readonly replace?: boolean } = {}
  let installed = given["omo"] !== "absent"
  const invite = given["invite"] ?? "redeemed"
  const routes = given["routes"] ?? ["code", "invite"]
  const reachable = (): void => {
    const reach = given["reach"]
    if (reach === "host_unverified") throw new TargetError("unreachable", "host_unverified")
    if (reach === "auth" || reach === "unreachable") throw new TargetError(reach, "refused")
  }
  const answer = (lines: readonly string[], exitCode = 0) => ({ exitCode, stdout: lines.join("\n"), timedOut: false })
  const signInLines = (): readonly string[] => {
    const code = json({
      event: "code",
      verificationUri: "https://accounts.example.test/device",
      userCode: "BCDF-GHJK",
      matchingCode: "482 913",
      expiresAt: "2099-01-01T00:05:00.000Z",
    })
    if (signIn === "pending") return [code]
    const device = { id: String(given["device"] ?? "dev-peer-1"), name: options.deviceName ?? "target-host" }
    const refusedWith = typeof signIn === "object" && "refused" in signIn ? signIn.refused : undefined
    const refused =
      refusedWith ?? (signIn === "machine_exists" && options.replace !== true ? "machine_exists" : undefined)
    const deviceService = typeof signIn === "object" && "device_service" in signIn ? signIn.device_service : "on"
    const outcome =
      refused === undefined
        ? json({ event: "signed_in", device, deviceService })
        : json({ event: "refused", code: refused })
    return [code, outcome, SIGN_IN_EXITED]
  }
  return {
    name: "target.example.test",
    exec: async (command, execOptions) => {
      const program = programOf(command)
      if (program === "options") options = JSON.parse(execOptions?.stdin ?? "{}") as typeof options
      if (program === "sign_in") {
        const asked = JSON.parse(execOptions?.stdin ?? "{}") as { readonly step?: string; readonly deviceName?: string }
        const step = asked.step === "keys" ? "keys" : "redeem"
        recorder.record("target", "exec", { program: "invite", step })
        reachable()
        if (step === "keys")
          return answer([
            json({
              event: "invite_keys",
              signingKey: "K".repeat(43),
              platform: "linux",
              name: asked.deviceName ?? "target-host",
            }),
          ])
        const refusedWith = typeof invite === "object" && invite !== null ? Reflect.get(invite, "refused") : undefined
        if (typeof refusedWith === "string") return answer([json({ event: "refused", code: refusedWith })], 1)
        const device = { id: String(given["device"] ?? "dev-peer-1"), name: "target-host" }
        return answer([json({ event: "signed_in", device, deviceService: "on" })])
      }
      recorder.record("target", "exec", program === "options" ? { program, options } : { program })
      reachable()
      switch (program) {
        case "preflight":
          return answer([
            String(given["os"] ?? "Linux"),
            String(given["arch"] ?? "x86_64"),
            installed ? "omo:present" : "omo:absent",
            "Linger=yes",
          ])
        case "install":
          installed = given["install"] !== "fails"
          return answer([], installed ? 0 : 1)
        case "sign_in_check":
          return answer(installed ? [json({ event: "ready", via: routes })] : [], installed ? 0 : 127)
        case "account_show":
          if (account === "locked") return answer([], 7)
          if (account === "unavailable") return answer([], 8)
          if (account === "signed_out") return answer([json({ signedIn: false })], 4)
          return answer([json({ signedIn: true, ...(account as object) })])
        case "work_dir":
          return answer([WORK_DIR])
        case "service_status":
          return given["service"] === "install_failed"
            ? answer([
                json({ kind: "error", code: "device_unavailable", details: { reason: "service_not_installed" } }),
                "omo-enroll:enable-idle",
              ])
            : answer([json({ state: "connected" }), "omo-enroll:enable-idle"])
        case "sign_in_poll":
          return answer(signInLines())
        default:
          return answer([])
      }
    },
    spawn: async (command) => {
      recorder.record("target", "spawn", { program: programOf(command) })
      reachable()
      return {}
    },
  }
}
