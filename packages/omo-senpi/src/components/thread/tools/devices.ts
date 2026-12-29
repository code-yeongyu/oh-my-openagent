import type { DeviceEntry, DevicesResult } from "../contracts/devices"
import type { RemoteDevice, RemoteThreadSurface } from "../remote/ports"
import { remoteReady } from "../remote/remote-ops"

// The name this device carries when the account does not name it: never the host name, which the answer must not carry.
const UNNAMED_HERE = "local"

const entry = (name: string, online: boolean, local: boolean, platform?: string): DeviceEntry => ({
  name,
  state: online ? "online" : "offline",
  local,
  relay: [{ name, online, ...(platform === undefined ? {} : { platform }) }],
})

const hereOnly = (relayError: string): DevicesResult => ({
  kind: "ok",
  transport: "relay",
  devices: [{ name: UNNAMED_HERE, state: "online", local: true, relay: [] }],
  relay_error: relayError,
})

/**
 * FAP `devices` over the account relay: this device first, then the account's other devices by name. A device service
 * that is not set up or a roster that fails still answers this device, with `relay_error` naming why the rest are missing.
 */
export async function omoDevices(remote: RemoteThreadSurface | undefined): Promise<DevicesResult> {
  if (remote === undefined) return hereOnly("no_remote")
  const ready = await remoteReady(remote)
  if ("kind" in ready) return hereOnly(ready.error.code)
  const [hereName, roster] = await Promise.all([
    remote.sessions.thisDeviceName?.().catch(() => null) ?? Promise.resolve(null),
    remote.sessions.devices().catch(() => undefined),
  ])
  if (roster === undefined) return hereOnly("device_unavailable")
  const own = roster.find((device) => device.device === ready.here)
  const others = roster.filter((device) => device.device !== ready.here)
  const here = entry(own?.label ?? hereName ?? UNNAMED_HERE, true, true, own?.platform)
  return {
    kind: "ok",
    transport: "relay",
    devices: [
      here,
      ...others.map((device: RemoteDevice) => entry(device.label, device.online, false, device.platform)),
    ],
  }
}
