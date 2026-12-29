import { scenarioRuns } from "../fakes/setup"

// desktop-launch states no `given`; the desktop launch is the fixture fact its refusal is about.
export const runs = scenarioRuns(
  [
    "devices.list",
    "devices.rename",
    "devices.resolve",
    "devices.enroll",
    "devices.revoke",
    "account.devices",
    "account.signInCheck",
    "deviceService.endpoints",
    "deviceService.unregisterEndpoint",
  ],
  {
    "devices.list/desktop-launch": { desktopLaunch: true },
  },
)
