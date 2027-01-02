import { expect, onTestFinished } from "bun:test"
import { GitMemoryRepo } from "../git"
import { makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
export async function syncStores(afterwards: (dispose: () => Promise<void>) => void = onTestFinished) {
  const server = new FakeSyncServer()
  const open = async (name: string) => {
    const device = await makeDevice(server, name, undefined, { realStore: true })
    afterwards(() => device.dispose())
    const repo = new GitMemoryRepo({ dir: device.repo.root, agentId: name })
    return { device, repo }
  }
  const a = await open("a")
  const b = await open("b")
  const third = async () => {
    const c = await open("c")
    return { repo: c.repo, pull: () => c.device.engine.runCycle() }
  }
  const sync = async () => {
    for (const store of [a, b, a, b])
      expect(await store.device.engine.runCycle()).toMatchObject({ refused: 0, rejectedItems: 0, held: [] })
  }
  return { third, a: a.repo, b: b.repo, sync, write: a.device.write.bind(a.device) }
}
