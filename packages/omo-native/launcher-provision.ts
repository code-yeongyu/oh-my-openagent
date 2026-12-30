import { dirname } from "node:path"
import {
  provisionBundledShell,
  provisionEmbeddedRuntime,
  type EmbeddedFile,
  type EmbeddedManifest,
} from "./compile-runtime"
import { releaseAssetName } from "./compiled-update"
import { releaseVersionOf } from "./compiled-update-install"
import { reconcileInstallReceipts } from "./install-receipt"
import { materializeProvisionedExecutable } from "./provisioned-executable"

/**
 * What a start from an installed launcher leaves on disk before it answers anything, the informational
 * `--version` / `-v` included: the runtime this build embeds, unpacked; the runtime's own copy of the
 * executable; install receipts that state this build; and last the bundled shell. The shell is optional and large, so
 * nothing the start needs may come after it: on a full disk it would take the space (#17729).
 *
 * It runs before the fast path on purpose. The release smoke test asserts the provisioned binary exists after
 * `--version`, and the installers and `omo update` all end with `<launcher> --version`: that one start is what
 * makes the runtime ready and the receipt true before any of them returns. An already-provisioned install pays
 * a few marker and receipt reads, one stat per shell file and, on Windows, a listing of the folders it sweeps.
 */
export async function provisionLauncher(input: {
  readonly manifest: EmbeddedManifest
  readonly embedded: EmbeddedFile[]
  /** The installed binary this process was started as. */
  readonly launcher: string
  /** The runtime's copy of the executable, under `<omo home>/binary-runtime/<version>/`. */
  readonly runtime: string
  readonly omoHome: string
}): Promise<void> {
  await provisionEmbeddedRuntime(input.manifest, input.embedded, dirname(input.runtime))
  materializeProvisionedExecutable(input.launcher, input.runtime)
  reconcileInstallReceipts({
    launcher: input.launcher,
    version: releaseVersionOf(input.manifest.omoAiVersion),
    asset: releaseAssetName(input.manifest.releaseTarget, process.platform, process.arch),
    omoHome: input.omoHome,
  })
  await provisionBundledShell(input.manifest, input.embedded, dirname(input.runtime))
}
