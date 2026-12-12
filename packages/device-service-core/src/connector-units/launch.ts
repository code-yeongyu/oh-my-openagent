import { isAbsolute } from "node:path"

import { systemdQuote } from "../cold-wake/session-host-unit.ts"
import type { ConnectorRecord } from "./record.ts"

// omo#16610 acceptance 1: nothing in the connector's own directory may change how its bundle runs. bun reads a
// bunfig.toml (preloads), a .env file and node_modules/tsconfig paths from the working directory, and installs missing
// packages on its own: the unit turns each of those off, runs from `/`, and passes an allowlisted environment only.

export const connectorSystemdUnit = (id: string): string => `omo-connector-${id}.service`
export const connectorLaunchdLabel = (id: string): string => `ai.omo.connector.${id}`

/** The only variables a connector starts with; anything else in the service manager's environment is not passed. */
export const CONNECTOR_ENV_ALLOWLIST = ["HOME", "PATH", "LANG", "TMPDIR", "OMO_CODING_AGENT_DIR"] as const

export type ConnectorLaunch = {
  readonly id: string
  readonly argv: readonly string[]
  readonly env: readonly (readonly [string, string])[]
}

export class ConnectorUnitError extends Error {}

const plain = (name: string, value: string): string => {
  if (value === "" || /[\u0000-\u001f\u007f]/.test(value))
    throw new ConnectorUnitError(`the ${name} has a control character`)
  return value
}

/** The checked start of one connector: its bundle under bun with every working-dir input off. */
export function connectorLaunch(
  record: ConnectorRecord,
  options: { readonly bun: string; readonly env: Readonly<Record<string, string | undefined>> },
): ConnectorLaunch {
  if (!isAbsolute(options.bun)) throw new ConnectorUnitError("the bun binary is not an absolute path")
  const env: (readonly [string, string])[] = []
  for (const name of CONNECTOR_ENV_ALLOWLIST) {
    const value = options.env[name]
    if (value !== undefined && value !== "") env.push([name, plain(name, value)])
  }
  env.push(["DORI_CONNECTOR_ID", record.id])
  return {
    id: record.id,
    argv: [
      plain("bun binary", options.bun),
      "--config=/dev/null",
      "--no-env-file",
      "--no-install",
      plain("bundle", record.bundle),
    ],
    env,
  }
}

/**
 * Restarted when it fails, not when it exits cleanly (a clean exit is the connector's own decision). The user manager
 * hands every unit its own environment, so the command runs through `env -i` with the allowlisted variables only.
 */
export const connectorSystemdUnitText = (launch: ConnectorLaunch): string =>
  [
    "[Unit]",
    `Description=Dori connector ${launch.id}`,
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=/",
    `ExecStart=/usr/bin/env -i ${launch.env.map(([key, value]) => systemdQuote(`${key}=${value}`, true)).join(" ")} ${launch.argv.map((arg) => systemdQuote(arg, true)).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")

const xml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

/** A LaunchAgent in the user's GUI domain: started at login, started again when it fails, never when it exits 0. */
export const connectorLaunchdPlist = (launch: ConnectorLaunch): string => {
  const argv = ["/usr/bin/env", "-i", ...launch.env.map(([key, value]) => `${key}=${value}`), ...launch.argv]
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(connectorLaunchdLabel(launch.id))}</string>
  <key>ProgramArguments</key>
  <array>
${argv}
  </array>
  <key>WorkingDirectory</key>
  <string>/</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`
}
