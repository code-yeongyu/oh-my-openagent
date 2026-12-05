import { expect, test } from "bun:test"
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { assembleOmoSdk } from "../assembly"

test("#given non-script roots #when given a foreign address #then no call reaches a native thread runtime", async () => {
  let loads = 0
  for (const principal of [
    { kind: "connector", binding: "fixture" },
    { kind: "session", session_id: "fixture" },
    { kind: "person", uid: 501 },
    { kind: "service" },
  ] as const) {
    const sdk = assembleOmoSdk(
      { principal, env: {} },
      {
        loadThreadsRuntime: async () => {
          loads++
          throw new Error("unexpected native dispatch")
        },
      },
    )
    try {
      const thread = "fap:v1:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
      const created = await sdk.threads.create({ harness: "fixture" })
      expect(created.kind).toBe("error")
      const sent = await sdk.threads.send({ thread, message: "no", delivery: "follow_up" })
      const closed = await sdk.threads.close({ thread })
      expect(sent.kind).toBe("error")
      expect(closed.kind).toBe("error")
      if (principal.kind === "connector") {
        expect(sent).toMatchObject({ error: { code: "unsupported" } })
        expect(closed).toMatchObject({ error: { code: "sender_not_allowed" } })
      }
    } finally {
      await sdk.dispose()
    }
  }
  expect(loads).toBe(0)
})

test.skipIf(process.platform === "win32")(
  "#given two script roots #when one delegates #then only it mutates and only its exact status receipt replays",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "fap-root-"))
    const store = join(dir, "store")
    const cli = join(dir, "cli.ts")
    const config = join(dir, "policy.json")
    const log = join(dir, "calls")
    mkdirSync(store)
    mkdirSync(join(dir, "fixture"))
    writeFileSync(join(dir, "fixture/resource"), "fixture")
    const uuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const secret = "NEVER-SHOW-HOST-OUTPUT"
    writeFileSync(
      cli,
      `
    import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
    import { join } from "node:path"
    const [cmd, op, ...args] = process.argv.slice(2)
    const p = JSON.parse((await Bun.stdin.text()) || "{}")
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({cmd,op,args,p,leaked:process.env.OMO_SERVICE_API_URL})+"\\n")
    const id = ${JSON.stringify(uuid)}, text = ${JSON.stringify(secret)}
    if (cmd !== "call") throw Error("not a mutation")
    {
      function receipt(turn_id) {
        const dir = join(process.env.OMO_HARNESS_STATE,"threads",id,"turns",turn_id)
        mkdirSync(dir,{recursive:true})
        const result_path = join(dir,"result.json")
        writeFileSync(result_path,JSON.stringify({turn_id,status:"success",structured_output:{},response:text,
          ...(turn_id==="t0002"?{structured_error:text}:{})}))
        return {thread:id,turn_id,result_path,watch_command:text}
      }
      const answer = op === "thread_create" ? {thread:{thread:id,harness:"fixture"},prompt:receipt("t0001")} :
        op === "thread_send" ? receipt("t0002") : {thread:id,closed:true,reason:"closed"}
      writeFileSync(join(process.env.OMO_HARNESS_STATE,"threads",id,"thread.json"),JSON.stringify({
        thread:id, ...(op==="thread_close"?{closed_at:"now"}:{})
      }))
      console.log(JSON.stringify({kind:"ok",...answer,private:text}))
    }
  `,
    )
    const policy = {
      bun: process.execPath,
      cli,
      home: dir,
      state_dir: store,
      harnesses: ["fixture"],
      status_key: randomBytes(32).toString("hex"),
      default_harness: "fixture",
      preset_ceiling: "accept-edits",
    }
    writeFileSync(config, JSON.stringify(policy), { mode: 0o600 })
    const script = () =>
      assembleOmoSdk(
        { cwd: dir, env: { HOME: dir, OMO_SERVICE_API_URL: "https://example.invalid" } },
        { markerEnv: { OMO_SDK_FAP_CONFIG: config } },
      )
    const owner = script()
    const other = script()
    const calls = () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    try {
      const input = {
        harness: "fixture",
        permission_preset: "accept-edits",
        writes: ["fixture/resource"],
        json_schema: { type: "object" },
        prompt: "first",
        idempotency_key: "common",
      } as const
      const create = await owner.threads.create({ ...input, writes: [...input.writes] })
      if (create.kind !== "ok") throw new Error(JSON.stringify(create))
      const { thread, delivery_id } = create
      expect(thread).toBe(`fap:v1:${uuid}`)
      if (!delivery_id) throw new Error("Missing receipt for the first turn")
      expect(JSON.stringify(create)).not.toContain(secret)
      const first = calls()[0]
      expect(first.p).toMatchObject({
        harness: "fixture",
        writes: [realpathSync(join(dir, "fixture/resource"))],
        json_schema: { type: "object" },
      })
      expect(first.leaked).toBeUndefined()
      expect(first.p.idempotency_key).not.toBe("common")
      await owner.threads.create({ ...input, writes: [...input.writes] })
      expect(calls()[1].p.idempotency_key).toBe(first.p.idempotency_key)
      const before = calls().length
      symlinkSync(tmpdir(), join(dir, "outside"))
      for (const r of [
        await other.threads.close({ thread }),
        await other.threads.send({ thread, message: "no", delivery: "follow_up" }),
        await owner.threads.close({ thread }, { deadline_ms: 10 }),
        await owner.threads.read({ thread }),
        await other.threads.read({ thread, delivery_id: "t0001" }),
        await owner.threads.create({ ...input, writes: [], worktree: {} }),
        await owner.threads.create({ ...input, writes: [], harness: "not-allowed" }),
        await owner.threads.create({ ...input, writes: [], permission_preset: "full-access" }),
        await owner.threads.create({ ...input, writes: ["fixture/../fixture/resource"] }),
        await owner.threads.create({ ...input, writes: ["outside/missing"] }),
        await owner.threads.create({ ...input, writes: [], json_schema: { contains: { const: 1 } } }),
        await owner.threads.create({ ...input, writes: [], json_schema: { properties: [] } }),
        await owner.threads.create({ ...input, writes: [], json_schema: { description: "x".repeat(65536) } }),
        await owner.threads.create({
          ...input,
          writes: [],
          json_schema: Array.from({ length: 14 }).reduce<Record<string, unknown>>(
            (items) => ({ type: "array", items }),
            { type: "string" },
          ),
        }),
        await owner.threads.create({
          ...input,
          writes: [],
          json_schema: { properties: { nested: { $ref: "https://invalid.test/schema" } } },
        }),
        await owner.threads.interrupt({ thread }),
      ])
        expect(r.kind).toBe("error")
      expect(calls()).toHaveLength(before)
      const send = await owner.threads.send({ thread, message: "second", delivery: "follow_up" })
      expect(send).toMatchObject({ kind: "ok", turn_id: "t0002" })
      expect(JSON.stringify(send)).not.toContain(secret)
      expect(calls().at(-1).p.thread).toBe(`local/${uuid}`)
      if (send.kind !== "ok") throw new Error("Missing send receipt")
      expect(await owner.threads.read({ thread, delivery_id: send.delivery_id })).toEqual({
        kind: "ok",
        thread,
        turn_id: "t0002",
        status: "error",
        reason: "structured_output_invalid",
      })
      const read = await other.threads.read({ thread, delivery_id })
      expect(read).toEqual({ kind: "ok", thread, turn_id: "t0001", status: "success" })
      writeFileSync(config, JSON.stringify({ ...policy, status_key: randomBytes(32).toString("hex") }))
      expect((await other.threads.read({ thread, delivery_id })).kind).toBe("error")
      writeFileSync(config, JSON.stringify(policy))
      expect(await owner.threads.close({ thread })).toEqual({ kind: "ok", thread, closed: true, reason: "closed" })
      await owner.dispose()
      expect((await other.threads.read({ thread, delivery_id })).kind).toBe("error")
      await other.threads.create({
        permission_preset: "accept-edits",
        writes: [...input.writes],
        prompt: input.prompt,
        idempotency_key: "common",
      })
      expect(calls().at(-1).p.harness).toBe("fixture")
      expect(calls().at(-1).p.idempotency_key).not.toBe(first.p.idempotency_key)
      const prior = calls().length
      renameSync(store, store + "-old")
      mkdirSync(store)
      expect((await other.threads.close({ thread })).kind).toBe("error")
      expect((await other.threads.read({ thread, delivery_id })).kind).toBe("error")
      expect(calls()).toHaveLength(prior)
    } finally {
      await Promise.all([owner.dispose(), other.dispose()])
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
