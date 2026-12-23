// One process that starts the engine of the package its options name, ten times, and says which files each start found.
import { readFileSync } from "node:fs"

import { type EngineStart, startEngine } from "./engine-launch"

const options = JSON.parse(process.argv[2] ?? "{}")
const seen: string[][] = []
for (let round = 0; round < 10; round += 1) {
  await startEngine(undefined, { ...options, isSigned: () => true }, ({ command, env = {} }: EngineStart) => {
    const paths = [command, env.OMO_COMPUTER_CAPTURE_HELPER ?? "", env.OMO_COMPUTER_PRESENCE_HELPER ?? ""]
    seen.push(paths.map((path) => readFileSync(path).subarray(64).toString()))
  })
}
process.stdout.write(JSON.stringify(seen))
