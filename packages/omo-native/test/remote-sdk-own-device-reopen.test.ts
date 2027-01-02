import {
  rmSync,
  statSync,
  linkSync,
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "bun:test"
import { withContractHost } from "../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { freshStateDir } from "../../device-service-core/test/local-api/support.ts"
import { clientOn, closeClients, local, openClient, valueOf } from "./remote-sdk-own-device.test-support"

afterEach(closeClients)

const ID = "dur-selected"
const header = (cwd: string, extra: Readonly<Record<string, unknown>> = {}) =>
  `${JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-31T00:00:00.000Z", cwd, ...extra })}\n`
function transcriptIn(root: string, extra?: Readonly<Record<string, unknown>>, folder = "--work--"): string {
  const dir = join(root, "sessions", folder)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `2026-12-31T00-00-00-000Z_${ID}.jsonl`)
  writeFileSync(path, header(root, extra))
  return path
}

test("#given a parked session #when it is addressed #then every member says parked and none says absent", () =>
  withContractHost({ durableId: "other" }, async (host) => {
    transcriptIn(host.root)
    const remote = clientOn(host)
    const { sessions } = remote
    const parked = { code: "not_resumable", details: { reason: "parked" } }
    expect(
      await Promise.all([
        remote.attach(local),
        sessions.get(local),
        sessions.read(local),
        sessions.send(local, { text: "again" }),
        sessions.wait(local),
        Array.fromAsync(sessions.follow(local)),
      ]),
    ).toMatchObject([parked, parked, parked, parked, parked, [{ kind: "failed", failure: parked }]])
  }))

test.each(["own file", "linked file"])(
  "#given a parked session in its %s #when opened by id #then the engine opens that file",
  (place) =>
    withContractHost({ durableId: "other" }, async (host) => {
      let file = transcriptIn(host.root)
      if (place === "linked file") {
        const linkedRoot = freshStateDir()
        file = join(linkedRoot, "lane.jsonl")
        writeFileSync(file, header(host.root))
        const link = join(host.root, "sessions", "--linked--")
        mkdirSync(link)
        // An empty file under the engine's name, left by a crash long ago. A fresh one may be a transcript being written.
        const crashed = transcriptIn(host.root)
        writeFileSync(crashed, "")
        utimesSync(crashed, new Date(0), new Date(0))
        const linked = join(link, `product_${ID}.jsonl`)
        // Windows lets an ordinary user make a hard link only, which is the file under a second name.
        if (process.platform === "win32") linkSync(file, linked)
        else symlinkSync(file, linked)
        file = process.platform === "win32" ? linked : realpathSync(file)
      }
      await clientOn(host).sessions.open({ device: "local", session: ID })
      const opened = host.frames.find(({ frame }) => frame.type === "open_session")?.frame
      expect(opened).toMatchObject({ sessionPath: file, cwd: host.root })
    }),
)

test("#given a session that runs #when opened by id #then its handle is answered and nothing is opened", () =>
  withContractHost({}, async (host) => {
    transcriptIn(host.root)
    expect((await valueOf(clientOn(host).sessions.open({ device: "local", session: ID }))).thread).toBe(local)
    expect(host.frames.map(({ frame }) => frame.type)).not.toContain("open_session")
  }))

test.each([
  ["no transcript", undefined, { code: "not_found" }],
  ["a worker's transcript", { kind: "worker" }, { code: "not_resumable", details: { reason: "not_interactive" } }],
  [
    "a task child's transcript",
    { spawnedBy: { id: "p" } },
    { code: "not_resumable", details: { reason: "not_interactive" } },
  ],
])("#given %s #when opened by id #then it is refused and nothing is opened", (_name, extra, refusal) =>
  withContractHost({ durableId: "other" }, async (host) => {
    if (extra !== undefined) transcriptIn(host.root, extra)
    expect(await clientOn(host).sessions.open({ device: "local", session: ID })).toMatchObject(refusal)
    expect(host.frames.map(({ frame }) => frame.type)).not.toContain("open_session")
  }),
)

test("#given a stopped engine #when a parked session is opened #then the engine is named unavailable, not the session absent", async () => {
  const agentDir = freshStateDir()
  transcriptIn(agentDir)
  expect(await openClient({ agentDir }).sessions.open({ device: "local", session: ID })).toMatchObject({
    code: "device_unavailable",
  })
})

test("#given a parked session whose folder is gone #when opened with a workspace #then it goes on there", () =>
  withContractHost({ durableId: "other" }, async (host) => {
    transcriptIn(host.root, { cwd: join(host.root, "gone") })
    const { sessions } = clientOn(host)
    expect((await sessions.open({ device: "local", session: ID })).kind).toBe("error")
    expect(host.frames.map(({ frame }) => frame.type)).not.toContain("open_session")
    await sessions.open({ device: "local", session: ID, workspace: host.root })
    expect(host.frames.find(({ frame }) => frame.type === "open_session")?.frame).toMatchObject({ cwd: host.root })
  }))

test("#given a session that runs #when opened with the folder it runs in, by any path to it #then its handle is answered", () =>
  withContractHost({}, async (host) => {
    const link = join(host.root, "link")
    symlinkSync(host.root, link, "junction")
    for (const workspace of [host.root, join(host.root, "sessions", ".."), link]) {
      mkdirSync(join(host.root, "sessions"), { recursive: true })
      expect((await valueOf(clientOn(host).sessions.open({ device: "local", session: ID, workspace }))).thread).toBe(
        local,
      )
    }
    expect(host.frames.map(({ frame }) => frame.type)).not.toContain("open_session")
  }))

test("#given a session that runs #when opened with another folder and a first message #then it is refused with the folder it runs in, and nothing is sent", () =>
  withContractHost({}, async (host) => {
    const other = join(host.root, "other")
    mkdirSync(other)
    writeFileSync(join(host.root, "file"), "")
    const open = (workspace: string) =>
      clientOn(host).sessions.open({ device: "local", session: ID, workspace, first: { text: "private" } })
    expect(await open(other)).toMatchObject({
      code: "invalid_arguments",
      details: { reason: "session_running_elsewhere", cwd: host.root },
    })
    expect(await open(join(host.root, "gone"))).toMatchObject({ details: { reason: "folder_missing" } })
    expect(await open(join(host.root, "file"))).toMatchObject({ details: { reason: "not_a_directory" } })
    // A link in the middle: the way back up starts where it leads, not where it lies.
    mkdirSync(join(other, "child"))
    symlinkSync(join(other, "child"), join(host.root, "into-other"), "junction")
    if (process.platform !== "win32")
      expect(await open(`${host.root}/into-other/..`)).toMatchObject({
        details: { reason: "session_running_elsewhere" },
      })
    const sent = host.frames.map(({ frame }) => frame.type)
    expect(sent).not.toContain("open_session")
    expect(sent).not.toContain("prompt")
  }))

test("#given an open that names a session #when it also carries a new session's settings #then it is refused by field", () =>
  withContractHost({}, async (host) => {
    expect(
      await clientOn(host).sessions.open({ device: "local", session: ID, workspace: host.root, model: "p/m" }),
    ).toMatchObject({ code: "invalid_arguments", details: { fields: ["model"] } })
    expect(host.frames).toHaveLength(0)
  }))

// Everything here is a conversation that exists, or may exist. Only a full look that finds none may say not_found.
test.each([
  [
    "renamed",
    (root: string) => renameSync(transcriptIn(root), join(root, "sessions", "--work--", "renamed.jsonl")),
    "parked",
  ],
  [
    "with a byte order mark and a long first line under another name",
    (root: string) => {
      rmSync(transcriptIn(root))
      const path = join(root, "sessions", "--work--", "renamed.jsonl")
      writeFileSync(path, `\uFEFF${header(root, { note: "x".repeat(70_000) })}`)
    },
    "parked",
  ],
  [
    "directly under sessions",
    (root: string) => renameSync(transcriptIn(root), join(root, "sessions", `2026-12-31T00-00-00-000Z_${ID}.jsonl`)),
    "parked",
  ],
  [
    "with an unfinished header",
    (root: string) => writeFileSync(transcriptIn(root), '{"type":"session","id":'),
    "transcripts_unreadable",
  ],
  [
    "that is a folder",
    (root: string) =>
      mkdirSync(join(root, "sessions", "--work--", `2026-12-31T00-00-00-000Z_${ID}.jsonl`), { recursive: true }),
    "transcripts_unreadable",
  ],
])("#given a transcript %s #when its session is addressed #then it is not called absent", (_name, place, reason) =>
  withContractHost({ durableId: "other" }, async (host) => {
    place(host.root)
    const remote = clientOn(host)
    for (const answer of [await remote.attach(local), await remote.sessions.get(local)])
      expect(answer).toMatchObject({ kind: "error", details: { reason } })
    if (reason === "transcripts_unreadable")
      expect(await remote.sessions.open({ device: "local", session: ID })).toMatchObject({ code: "device_unavailable" })
  }),
)

test("#given files that are no transcript of it #when an unknown id is addressed #then it is still not found", () =>
  withContractHost({ durableId: "other" }, async (host) => {
    const dir = join(host.root, "sessions", "--work--")
    mkdirSync(join(dir, "2026-12-31T00-00-00-000Z_01a2cb2a-5250-7875-9d1a-c5e3abe98484.jsonl"), { recursive: true })
    writeFileSync(join(dir, "note.jsonl"), "{}\n")
    writeFileSync(join(dir, "empty.jsonl"), "")
    const hourAgo = Date.now() / 1000 - 3600
    utimesSync(join(dir, "empty.jsonl"), hourAgo, hourAgo)
    // A folder that changed a moment ago proves nothing yet, and its change mark cannot be set back.
    const last = Math.max(...[dir, join(host.root, "sessions")].map((path) => statSync(path).ctimeMs))
    while (Date.now() < last + 25) Bun.sleepSync(1)
    expect(await clientOn(host).attach(local)).toMatchObject({ code: "not_found" })
  }))

test("#given a transcript replaced while it opens #when opened with a first message #then neither the other session nor the message goes out", () =>
  withContractHost({ durableId: "other" }, async (host) => {
    transcriptIn(host.root)
    expect(
      await clientOn(host).sessions.open({ device: "local", session: ID, first: { text: "private" } }),
    ).toMatchObject({ code: "device_unavailable", details: { reason: "transcript_changed" } })
    expect(host.frames.map(({ frame }) => frame.type)).toContain("open_session")
    expect(JSON.stringify(host.frames)).not.toContain("private")
  }))

test("#given a session unloaded after it was listed #when its first message is refused #then it is parked and the same key tries again", () =>
  withContractHost({ attachRefusal: "unknown_session" }, async (host) => {
    transcriptIn(host.root)
    const { sessions } = clientOn(host)
    const request = { device: "local", session: ID, first: { text: "hello" }, idempotency_key: "once" }
    const attaches = () => host.frames.filter(({ frame }) => frame.type === "attach_session").length
    expect(await sessions.open(request)).toMatchObject({ code: "not_resumable", details: { reason: "parked" } })
    const asked = attaches()
    expect(asked).toBeGreaterThan(0)
    await sessions.open(request)
    expect(attaches()).toBeGreaterThan(asked)
  }))

test("#given a listed session with no transcript yet #when the engine refuses it #then it is not called absent, and the same key tries again", () =>
  withContractHost({ attachRefusal: "unknown_session" }, async (host) => {
    const remote = clientOn(host)
    const changing = { code: "device_unavailable", details: { reason: "session_changing" } }
    const attaches = () => host.frames.filter(({ frame }) => frame.type === "attach_session").length
    const request = { device: "local", session: ID, first: { text: "hello" }, idempotency_key: "once" }
    for (const answer of [
      await remote.attach(local),
      await remote.sessions.send(local, { text: "x" }),
      await remote.sessions.open(request),
    ])
      expect(answer).toMatchObject(changing)
    const asked = attaches()
    await remote.sessions.open(request)
    expect(attaches()).toBeGreaterThan(asked)
  }))
