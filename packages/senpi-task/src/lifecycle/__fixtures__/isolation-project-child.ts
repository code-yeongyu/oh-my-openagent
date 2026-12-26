// One session of one project, as a process of its own: isolation-two-projects.test.ts <phase> <home> <project> <repo> <id>
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { createIsolationRuntime } from "../../isolation"
import { prepareIsolation } from "../../isolation/prepare"
import { createTaskRecordStore } from "../../store"
import { ownedTaskState } from "../../store/__fixtures__/owned-task-state"
import { createTaskLifecycle } from "../create"
import { NO_HOST_ENDPOINT } from "../host-session"
import { FakeRegistry, seedRecord, settings } from "./lifecycle-fakes"

const [phase, homeDir = "", projectDir = "", repoRoot = "", taskId = ""] = process.argv.slice(2)
const store = createTaskRecordStore(ownedTaskState(projectDir))
const isolation = createIsolationRuntime({ homeDir })

if (phase === "die-at-work") {
  const prepared = await prepareIsolation({
    runtime: isolation,
    cwd: repoRoot,
    taskId,
    stateDir: store.stateDir,
    backend: "auto",
    mode: "patch",
    apply: true,
    hostPid: process.pid,
  })
  if (!prepared.ok) throw new Error(prepared.reason)
  const seeded = seedRecord(store, { task_id: taskId, status: "running", host_pid: process.pid })
  store.replace({ ...seeded, isolation: prepared.spec })
  writeFileSync(join(prepared.spec.merged_dir, "work.txt"), "the only copy\n")
  // No settling and no cleanup: this is a process that was killed.
  process.exit(0)
}

const lifecycle = createTaskLifecycle({
  hostEndpoint: NO_HOST_ENDPOINT,
  store,
  registry: new FakeRegistry(),
  config: settings(),
  hostPid: process.pid,
  isolation,
  respawn: async () => ({ ok: false, disposition: "unrecoverable", code: "spawn_spec_unavailable", reason: "never" }),
  reattach: async () => ({ ok: true }),
})
await lifecycle.reconcileOnSessionStart("a new session")
process.exit(0)
