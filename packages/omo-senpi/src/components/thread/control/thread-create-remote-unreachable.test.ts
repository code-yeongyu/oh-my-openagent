import { afterEach, describe, expect, test } from "bun:test"
import type { RemoteThreadSurface } from "../remote/ports"
import { B_FILE, createRemoteThreadFixture } from "../thread-remote-fixture"
import { gitRepoKit } from "../worktree/git-repo.testkit"
import { answerWorktreeRequest } from "../worktree/worktree-rpc"

// #14394: b is online and its engine takes the open, but b's route never lists the session it made (the Desktop app's
// host). Nothing can address that thread: its name is not applied, its first prompt cannot be delivered, and no tool
// reaches it. The create must not answer ok with an orphan thread: it refuses, typed. #15393: the relay carries no
// record naming a session on the endpoint route (decision H1), so nothing here can end that session: the refusal says
// so and names what is left on b (the thread, and the worktree it runs in), and no such record is ever sent.
const { account, surface, cleanup } = createRemoteThreadFixture()
const kit = gitRepoKit()
afterEach(async () => {
  await cleanup()
  kit.cleanup()
})

// b's engine holds the file of the session it made, as it does every session it opened.
const UNROUTED_FILES = { "dur-on-b": B_FILE, "dur-new-on-b": "/home/b/.omo/agent/sessions/dur-new-on-b.jsonl" }
type Sent = ReturnType<typeof account>["sent"]
const endpointRecordsNamingASession = (sent: Sent) =>
  sent.filter((entry) => entry.via === "endpoint" && entry.rpc !== undefined && "sessionId" in entry.rpc)
const unloads = (sent: Sent) => sent.filter((entry) => entry.rpc?.["type"] === "unload_session")
const LEFT_ON_B = { device: "b", reason: "route_unlisted", created: true, thread: "dur-new-on-b", unload: "no_route" }
const admissions = (sent: Sent) => sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")

describe("thread_create on a device whose route does not reach the session it opened (#14394)", () => {
  test.each([
    ["a name and a first prompt", { name: "remote-lane", prompt: "go" }],
    ["a first prompt only", { prompt: "go" }],
  ] as const)(
    "#given b's engine takes the open but b's route never lists the new session #when thread_create runs on b with %s #then device_unavailable naming the thread left on b, no record naming a session on the endpoint route, and no prompt sent",
    async (_case, args) => {
      const a = account({ openUnrouted: true, unlistedReason: "route_unlisted", sessionFiles: UNROUTED_FILES })
      const { run } = surface(a.remote)
      const result = await run("thread_create", { device: "studio", ...args })
      expect(result).toMatchObject({ kind: "error", error: { code: "device_unavailable", details: LEFT_ON_B } })
      expect(result).not.toMatchObject({ error: { message: expect.stringContaining("Nothing was left behind") } })
      expect(endpointRecordsNamingASession(a.sent)).toEqual([])
      expect(unloads(a.sent)).toEqual([])
      expect(admissions(a.sent)).toEqual([])
    },
  )

  test("#given the same device #when thread_create runs on b again under the same key #then the same refusal and still one open", async () => {
    const a = account({ openUnrouted: true, unlistedReason: "route_unlisted", sessionFiles: UNROUTED_FILES })
    const { run } = surface(a.remote)
    const args = { device: "studio", prompt: "go", idempotency_key: "remote-create-1" }
    const first = await run("thread_create", args)
    expect(first).toMatchObject({ kind: "error", error: { code: "device_unavailable" } })
    expect(await run("thread_create", args)).toEqual(first)
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toHaveLength(1)
  })

  // #14397 review M1, #14623 review M5: a create with a worktree made that worktree on b before the open. The session
  // left on b may still run in it, so the refusal never removes it: it stays on b and the refusal names it.
  const withFarWorktrees = (a: ReturnType<typeof account>, farRoot: string): RemoteThreadSurface => ({
    ...a.remote,
    sessions: {
      ...a.remote.sessions,
      sessionCommand: async (device, session, rpc, options) => {
        if (rpc["type"] !== "extension_request") return a.remote.sessions.sessionCommand(device, session, rpc, options)
        const asked = rpc["data"] as Record<string, unknown>
        return {
          kind: "ok",
          response: { type: "response", success: true, data: await answerWorktreeRequest(asked, farRoot) },
        }
      },
    },
  })

  test("#given b's route never lists the new session #when thread_create runs on b with a worktree #then the worktree stays on b and the refusal names it with the thread left there", async () => {
    const repo = kit.repository()
    const a = account({ openUnrouted: true, unlistedReason: "route_unlisted", sessionFiles: UNROUTED_FILES })
    const result = await surface(withFarWorktrees(a, kit.folder("thread-wt-far-"))).run("thread_create", {
      device: "studio",
      name: "remote-lane",
      cwd: repo,
      worktree: { branch: "far-kept" },
    })

    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "device_unavailable",
        message: expect.stringContaining("worktree"),
        details: { ...LEFT_ON_B, worktree: { branch: "far-kept" } },
      },
    })
    expect(kit.git(repo, "branch", "--list", "far-kept")).not.toBe("")
    expect(endpointRecordsNamingASession(a.sent)).toEqual([])
  })

  // #14397 review L1: a create with an alias only (no name, no prompt) reaches the open too; it is checked the same way.
  test("#given b's route never lists the new session #when thread_create runs on b with an alias only #then device_unavailable naming the thread left on b", async () => {
    const a = account({ openUnrouted: true, unlistedReason: "route_unlisted", sessionFiles: UNROUTED_FILES })
    const result = await surface(a.remote).run("thread_create", { device: "studio", alias: "remote-alias-only" })

    expect(result).toMatchObject({ kind: "error", error: { code: "device_unavailable", details: LEFT_ON_B } })
    expect(endpointRecordsNamingASession(a.sent)).toEqual([])
  })
})

// #14397 review L3: a session b just opened can be refused route_unlisted once before b's route lists it. That one reply
// must not end a healthy session: the create asks b where the session is and tries once more before it ends anything.
describe("thread_create on a device whose route lists a new session a moment late (#14397 review L3)", () => {
  test.each([
    ["a name", { name: "late-lane" }],
    ["a first prompt", { prompt: "go" }],
  ] as const)(
    "#given b's route refuses the new session once, then lists it #when thread_create runs on b with %s #then the thread is created and nothing is ended",
    async (_case, args) => {
      const a = account({ routeLag: 1, unlistedReason: "route_unlisted" })
      const result = await surface(a.remote).run("thread_create", { device: "studio", ...args })

      expect(result).toMatchObject({ kind: "ok", device: "b" })
      expect(unloads(a.sent)).toEqual([])
    },
  )
})
