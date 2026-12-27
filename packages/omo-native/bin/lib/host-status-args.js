/** Set on the engine call the compiled binary makes by re-running itself, so that call is not enriched again. */
export const HOST_STATUS_RAW_ENV = "OMO_HOST_STATUS_RAW"

export function isHostStatusAll(args, env) {
  return args[0] === "host" && args[1] === "status" && args.includes("--all") && env[HOST_STATUS_RAW_ENV] !== "1"
}
