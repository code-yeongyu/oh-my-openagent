// One process that installs the engine of the npm install under argv[2], with argv[3] in place of the release.
import { join } from "node:path"

import { engineCommand } from "./engine-command"

const [, , root = "", release = ""] = process.argv
process.stdout.write(
  await engineCommand(undefined, {
    platform: "darwin",
    arch: "arm64",
    release: "23.0.0",
    packageDirs: [join(root, "no-package")],
    cacheDir: join(root, "cache"),
    env: { OMO_BIN: join(root, "npm/bin/omo.js") },
    fetch: Object.assign(() => globalThis.fetch(release), { preconnect: () => {} }),
  }),
)
