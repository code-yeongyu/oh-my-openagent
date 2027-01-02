/**
 * The main module of a made-up senpi, for tests that start the launcher: what the launcher asks the engine for before
 * it starts one (bin/lib/windows-shell.js). FAKE_SHELL=found is an engine whose own shell can be used.
 */
export const FAKE_ENGINE_MODULE = `export const SettingsManager = { create: () => ({ getShellPath: () => undefined }) }
export const locateBundledWindowsShell = async () => ({ kind: process.env.FAKE_SHELL ?? "missing" })
`
