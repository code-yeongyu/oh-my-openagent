// Holds one engine open until something kills this process.
import { launchEngine } from "../../src/index.ts"

const engine = await launchEngine({ command: process.execPath, args: [process.argv[2]] })
process.stdout.write(String(engine.pid))
