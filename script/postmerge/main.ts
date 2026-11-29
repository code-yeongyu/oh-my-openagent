#!/usr/bin/env bun
// The dev post-merge Linux watcher (#15542), run by a systemd user unit on an always-on fleet host:
//
//   bun script/postmerge/main.ts
//
// Needs a gh login with access to commit statuses and gists, and the unibox SDK (UNIBOX_SDK, default
// ~/.agents/skills/unibox/scripts/sdk.ts). State lives in POSTMERGE_STATE_DIR (default ~/.local/state/omo-postmerge).
// POSTMERGE_CAPACITY=<boxes>x<parts> (default 12x3) is the one throughput knob: at most <boxes> boxes run at once, and
// each head's suite is split into <parts> parts on separate boxes (linux-suite.sh <part>/<parts>).
// To run one more commit (a probe branch head), append its sha to <state dir>/requests.
import { homedir } from "node:os"
import { join } from "node:path"
import { createGitHeads } from "./git-heads.ts"
import { createGithubPorts } from "./github.ts"
import { createInstaboxBoxes, type UniboxClient } from "./instabox-boxes.ts"
import { createStateFile } from "./state-file.ts"
import { createWatcher } from "./watcher.ts"

const env = (name: string, fallback: string) => process.env[name] || fallback
const repo = env("POSTMERGE_REPO", "code-yeongyu/oh-my-openagent")
const stateDir = env("POSTMERGE_STATE_DIR", join(homedir(), ".local/state/omo-postmerge"))
const capacity = /^(\d+)x([1-3])$/.exec(env("POSTMERGE_CAPACITY", "12x3"))
if (capacity === null) throw new Error("POSTMERGE_CAPACITY must look like <boxes>x<parts>, parts 1..3")
const boxCount = Number(capacity[1])
const parts = Number(capacity[2])
const intervalMs = Number(env("POSTMERGE_INTERVAL_SECONDS", "60")) * 1000
const runTimeoutMs = Number(env("POSTMERGE_RUN_TIMEOUT_MINUTES", "150")) * 60_000
if (boxCount < parts || boxCount > 24 || boxCount % parts !== 0)
  throw new Error("POSTMERGE_CAPACITY boxes must be a multiple of parts, at most 24")
if (!(intervalMs >= 60_000)) throw new Error("POSTMERGE_INTERVAL_SECONDS must be at least 60")

const sdk: { connect(options: Record<string, unknown>): UniboxClient } = await import(
  env("UNIBOX_SDK", join(homedir(), ".agents/skills/unibox/scripts/sdk.ts"))
)
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`)
const github = createGithubPorts(repo)

const watcher = createWatcher(
  {
    clock: { now: () => Date.now() },
    heads: createGitHeads({ remote: `https://github.com/${repo}.git`, branch: "dev", stateDir }),
    boxes: createInstaboxBoxes({
      ub: sdk.connect({ prefix: "q-research", holder: "omo-postmerge-watcher" }),
      snapshot: env("POSTMERGE_SNAPSHOT", "omo-postmerge-base"),
      runnerScript: await Bun.file(join(import.meta.dir, "linux-suite.sh")).text(),
      leaseSeconds: 4 * 3600,
      now: () => Date.now(),
    }),
    statuses: github.statuses,
    logs: github.logs,
    store: createStateFile(join(stateDir, "state.json"), parts),
    log,
  },
  { boxNames: Array.from({ length: boxCount }, (_, index) => `omo-postmerge-${index + 1}`), parts, runTimeoutMs },
)

let stopping = false
let wake = () => {}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true
    wake()
  })
}

log(`watching ${repo} dev with ${boxCount} box(es), ${parts} part(s) per head; state in ${stateDir}`)
while (!stopping) {
  await watcher.tick()
  if (stopping) break
  await new Promise<void>((resolve) => {
    wake = resolve
    setTimeout(resolve, intervalMs)
  })
}
log("stopped; box runs continue and are picked up on the next start")
