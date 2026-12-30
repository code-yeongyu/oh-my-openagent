import { scenarioRuns } from "../fakes/setup"

export const runs = scenarioRuns(["config.edit", "config.revert"], {
  "config.edit/desktop-store-not-editable": { desktopLaunch: true },
})
