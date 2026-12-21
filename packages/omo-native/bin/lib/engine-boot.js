// The npm launcher's engine entry for a launch that claims memory sync at boot (#11997, memory-sync-boot.js):
// argv is `<runtime> engine-boot.js <sidecar> <senpi cli> ...engine args`. It drops its own arguments so the engine sees the argv
// it always has, starts the claim, then runs senpi's CLI in this process. It follows the entry contract in omo-senpi
// desktop-sync/bootClaim.ts with the engine's own modules: cwd guard, filler release, gate, then the capture and claim.
import { pathToFileURL } from "node:url"
import { launchClaimsMemorySyncAtBoot } from "./memory-sync-boot.js"

const [sidecarPath, cliPath] = process.argv.slice(2, 4)
process.argv.splice(1, 2)
const moduleUrl = (path) => pathToFileURL(path).href
try {
  await import("@code-yeongyu/senpi/valid-cwd")
  await import("@code-yeongyu/senpi/private-fd-startup-release")
  const sidecar = await import(moduleUrl(sidecarPath))
  if (launchClaimsMemorySyncAtBoot(process.argv.slice(2), process.env, sidecar.claimsMemorySyncAtBoot)) {
    const { takeInheritedPrivateChannel } = await import("@code-yeongyu/senpi/private-fds")
    sidecar.claimMemorySyncAtBoot(takeInheritedPrivateChannel)
  }
} catch (error) {
  // The memory component's registration still selects once when the first session opens.
  process.stderr.write(
    `omo: memory sync could not start at boot: ${error instanceof Error ? error.message : String(error)}\n`,
  )
}
await import(moduleUrl(cliPath))
