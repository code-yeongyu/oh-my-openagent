/** The launcher names its files by absolute path; a relative one would be looked up in the folder a process starts in. */
const OWN_RUNTIME_OPTION = /^--(?:no-env-file$|(?:config|tsconfig-override)=(?:\/|\\\\|[A-Za-z]:[\\/]))/

/**
 * The runtime options omo's launcher starts Bun with, so that no runtime configuration is read from the user's folder.
 * A process that starts omo or the engine again with its own runtime passes them on. Empty under Node and in the binary.
 */
export function inheritedRuntimeArgs(execArgv: readonly string[] = process.execArgv): string[] {
  return execArgv.filter((argument) => OWN_RUNTIME_OPTION.test(argument))
}
