/**
 * How a caller (the owner's desktop app) hands `omo account sign-in` the access token of a device already signed in to
 * the same account, the device-code mint's starter (account-core device-flow.ts `starter`). It is read once and deleted
 * from this process's environment before the sign-in runs, so no child process inherits it; it never goes into argv,
 * output or a log. A value that is not a compact JWT is dropped, and the sign-in runs without a starter.
 */
export const DEVICE_CODE_STARTER_ENV = "OMO_DEVICE_CODE_STARTER"

const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const MAX_STARTER_LENGTH = 8192

export function takeDeviceCodeStarter(env: NodeJS.ProcessEnv): string | undefined {
  const value = env[DEVICE_CODE_STARTER_ENV]
  delete env[DEVICE_CODE_STARTER_ENV]
  return value !== undefined && value.length <= MAX_STARTER_LENGTH && COMPACT_JWT.test(value) ? value : undefined
}
