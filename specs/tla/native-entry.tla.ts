// #17363. One npm entry, after private FD handling. A runtime handoff
// transfers ownership, including when this process waits for a child.
// Assume runtime selection and imports settle. Stop at command dispatch.
type Route = "help" | "setup" | "attach" | "launch" | "other"
let stage = "entry"
let route = ""
let cleanupAttempted = false
let local = false
let launcher = false
let attach = false
let setup = false
let dispatched = ""

/** @fair */
export function selectHome(command: Route, valid: boolean) {
  if (stage !== "entry") return
  route = command
  stage = valid ? "home" : "refused"
}

/** @fair */
export function checkHelp() {
  if (stage !== "home") return
  cleanupAttempted = true
  stage = route === "help" ? "answered" : "runtime"
}

/** @fair */
export function runtimeSelected(handoff: boolean) {
  if (stage !== "runtime") return
  if (handoff) {
    stage = "delegated"
    return
  }
  local = true
  stage = "loading"
  if (route === "attach") {
    attach = true
    launcher = true
  } else if (route === "setup") setup = true
  else if (route === "launch") launcher = true
}

/** @fair */
export function importsSettled(ok: boolean) {
  if (stage !== "loading") return
  if (ok) dispatched = route
  stage = ok ? "called" : "failed"
}

export const noEarlyCommandLoads = () => local || (!launcher && !attach && !setup)
export const invalidHomeStopsBeforeCleanup = () => stage !== "refused" || !cleanupAttempted
export const cleanupBeforeHelpOrRuntime = () =>
  stage === "entry" || stage === "home" || stage === "refused" || cleanupAttempted
export const noRuntimeForHelp = () => route !== "help" || (!local && stage !== "runtime" && stage !== "delegated")
export const launcherOnlyForConsumers = () => !launcher || route === "attach" || route === "launch"
export const noOtherCommand = () => (!setup || route === "setup") && (!attach || route === "attach")
export const dispatchNeedsOwner = () => dispatched === "" || (stage === "called" && local && dispatched === route)
export const attachNeedsTui = () => dispatched !== "attach" || (attach && launcher)
export const setupNeedsImporter = () => dispatched !== "setup" || setup
export const launchNeedsLauncher = () => dispatched !== "launch" || launcher

/** @eventually */
export const settled = () =>
  stage === "refused" || stage === "answered" || stage === "delegated" || stage === "failed" || dispatched !== ""
