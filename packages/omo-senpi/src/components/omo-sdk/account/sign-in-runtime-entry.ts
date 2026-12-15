// The entry of the SDK's sign-in runtime file (plugin/scripts/runtime-files.mjs row "signIn"): the launcher's in-process
// sign-in (security design 5.4) for the omo-ai/sdk script bundle, which loads it from the plugin the package ships, so the
// bundle carries the loader and not the sign-in, device-service and remote-setup graph behind it.
export { signInInLauncher } from "../../../../../omo-native/account-cli"
export { RUNTIME_STAMP } from "../runtime-stamp"
