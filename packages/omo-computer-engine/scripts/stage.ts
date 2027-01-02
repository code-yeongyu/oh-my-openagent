import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

// Not through src/index.ts, which needs an installed workspace.
import { refuseInstallation } from "../src/installation.ts"
import { type ComputerEngineFile, type ComputerEngineHost, computerEngineFiles } from "../src/layout.ts"

/** Copies one complete build. A file that is missing or was built for another system stops it, by name. */
export function stageComputerEngine(
  host: ComputerEngineHost,
  fromDir: string,
  toDir: string,
): readonly ComputerEngineFile[] {
  const files = computerEngineFiles(host)
  mkdirSync(toDir, { recursive: true })
  for (const file of files) {
    const source = join(fromDir, file)
    if (!existsSync(source)) throw new Error(`${file} is missing from the ${host} build: ${source}`)
    const destination = join(toDir, file)
    copyFileSync(source, destination)
    // A downloaded workflow artifact has lost its mode bits.
    chmodSync(destination, 0o755)
  }
  const refusal = refuseInstallation(toDir, host)
  if (refusal !== undefined) throw new Error(refusal.message)
  return files
}
