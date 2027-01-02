// The SDK ships beside this module in bin/lib. Keep the relative runtime
// specifier identical in source and in the single-file published bundle.
export async function loadDaemonCore(context) {
  const { daemonCore } = await import("./sdk-daemon.js")
  return daemonCore(context)
}
