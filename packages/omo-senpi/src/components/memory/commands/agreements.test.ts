import { describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  AGREEMENTS_PATH,
  DEFAULT_AGREEMENTS_POLICY,
  agreementId,
  agreementItemsOf,
  applyAgreementRecords,
  explainAgreement,
  readAgreementsAt,
  renderAgreementsFile,
  renderMemoryFile,
  type AgreementSourceEvent,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"

import { MemoryFakeExtensionAPI } from "../memory.test-support"
import { fakeCommandContext, fakeDeps, invoke, seededRepo, tempIdentity } from "./commands.test-support"
import { registerMemoryCommands } from "./register"

async function setup(content?: string) {
  const { identity } = await tempIdentity()
  const repo = await seededRepo(identity, content === undefined ? [] : [{ relativePath: AGREEMENTS_PATH, content }])
  const deps = fakeDeps(identity)
  const pi = new MemoryFakeExtensionAPI()
  registerMemoryCommands(pi, deps)
  const ctx = fakeCommandContext()
  const run = (args: string) => invoke(pi, "agreements", args, ctx)
  const ledger = async () => {
    const head = await repo.head()
    return head === null ? [] : agreementItemsOf(await readAgreementsAt(repo, head))
  }
  return { repo, deps, run, ledger, pi, ctx }
}

async function explainAtHead(repo: GitMemoryRepo, id: string, source?: AgreementSourceEvent) {
  const head = await repo.head()
  if (head === null) throw new Error("memory repository has no HEAD")
  return explainAgreement(await readAgreementsAt(repo, head), id, source)
}

describe("/agreements explain", () => {
  const text = "Private fixture wording"
  const id = agreementId(text)
  const date = "2026-01-02"
  const source = { sessionId: "private-session", messageId: "private-message" }
  const pair = `${source.sessionId} ${source.messageId}`

  test("#given a reminder with a receipt #when explaining the rule #then the count stays zero and the command distinguishes older counts", async () => {
    // given
    const reminder = { ...source, messageId: "reminder" }
    const changed = applyAgreementRecords(
      [],
      [
        { action: "new", applies: "global", text, date, source },
        { action: "new", applies: "global", text, date, source: reminder },
      ],
      DEFAULT_AGREEMENTS_POLICY,
    )
    const { repo, run } = await setup(renderAgreementsFile(undefined, changed.items, changed.receipts))

    // when
    const reply = await run(`explain ${id} ${reminder.sessionId} ${reminder.messageId}`)

    // then
    expect(await explainAtHead(repo, id, reminder)).toMatchObject({ item: { n: 0 }, sourceMatch: true })
    expect(reply).toContain("recorded x0")
    expect(reply).toMatch(/extractor.*interpret.*breach/i)
    expect(reply).toMatch(/receipt.*cannot.*(increase|raise).*count/i)
    expect(reply).toMatch(/older counts/i)
  })

  test("#given a reworded agent item and dirty ledger #when checking source pairs #then only HEAD metadata and exact membership reach the UI", async () => {
    // given
    const changed = applyAgreementRecords(
      [],
      [
        { action: "new", applies: "project", text, date, source },
        {
          action: "reaffirm",
          id,
          text: "Private revision",
          date: "2026-01-03",
          source: { ...source, messageId: "later" },
        },
      ],
      { ...DEFAULT_AGREEMENTS_POLICY, needsHumanThreshold: 1 },
    )
    const base = renderMemoryFile({ description: "Private header", extra: { expires: "2026-02-01" } }, "")
    const { repo, run, deps, pi, ctx } = await setup(renderAgreementsFile(base, changed.items, changed.receipts))
    const before = await repo.head()
    const path = join(repo.dir, AGREEMENTS_PATH)
    await writeFile(path, "uncommitted fixture")

    // when
    const hit = await run(`explain ${id} ${pair}`)
    const wrongSession = await run(`explain ${id} other-session ${source.messageId}`)
    const wrongMessage = await run(`explain ${id} ${source.sessionId} other-message`)

    // then
    expect(await explainAtHead(repo, id, source)).toMatchObject({
      item: { scope: "project", by: "agent", status: "needs-human", n: 1, since: date, last: "2026-01-03" },
      sourceMatch: true,
    })
    expect((await explainAtHead(repo, id, source)).fileExpiresAtMs).toBe(Date.parse("2026-02-01T00:00:00.000Z"))
    expect(
      (await explainAtHead(repo, id, { sessionId: "other-session", messageId: source.messageId })).sourceMatch,
    ).toBe(false)
    expect(
      (await explainAtHead(repo, id, { sessionId: source.sessionId, messageId: "other-message" })).sourceMatch,
    ).toBe(false)
    expect(wrongMessage).toBe(wrongSession)
    expect(ctx.ui.notifications).toEqual(
      [hit, wrongSession, wrongMessage].map((message) => ({ message, level: "info" })),
    )
    for (const reply of [hit, wrongSession, wrongMessage]) {
      expect(reply).not.toMatch(/private|other-|uncommitted|agreement-event|[a-f0-9]{64}/i)
      expect(reply).not.toContain(id)
    }
    expect(await repo.head()).toBe(before)
    expect(await readFile(path, "utf8")).toBe("uncommitted fixture")
    expect(deps.busts).toHaveLength(0)
    expect(pi.userMessages).toHaveLength(0)
    expect(pi.entries).toHaveLength(0)
  })

  test("#given a legacy receipt and a different item with a modern receipt #when checking the same pair #then only the modern item matches, even after ack", async () => {
    // given
    const other = "Other fixture"
    const changed = applyAgreementRecords(
      [],
      [
        { action: "new", applies: "global", text, date },
        { action: "new", applies: "global", text: other, date, source },
        { action: "reaffirm", id: agreementId(other), date, source: { ...source, messageId: "complaint" } },
      ],
      DEFAULT_AGREEMENTS_POLICY,
    )
    const { repo, run } = await setup(renderAgreementsFile(undefined, changed.items, changed.receipts))

    // when
    const legacy = await run(`explain ${id} ${pair}`)
    const beforeAck = await explainAtHead(repo, agreementId(other), source)
    await run(`ack ${agreementId(other)}`)
    const acknowledged = await run(`explain ${agreementId(other)} ${pair}`)

    // then
    expect(await explainAtHead(repo, id, source)).toMatchObject({ item: { n: 0 }, sourceMatch: false })
    expect(beforeAck).toMatchObject({ item: { n: 1 }, sourceMatch: true })
    expect(await explainAtHead(repo, agreementId(other), source)).toMatchObject({
      item: { n: 0, status: "active" },
      sourceMatch: true,
    })
    expect(legacy.length).toBeGreaterThan(0)
    expect(acknowledged.length).toBeGreaterThan(0)
  })

  test("#given a human item #when listing and explaining without a pair #then no source check is implied", async () => {
    // given
    const { repo, run, deps, ledger } = await setup()
    await run(`add ${text}`)

    // when
    const list = await run("")
    const reply = await run(`explain ${id}`)

    // then
    expect(await ledger()).toEqual([
      expect.objectContaining({ id, scope: "global", by: "human", n: 0, status: "active", text }),
    ])
    expect(await explainAtHead(repo, id)).toMatchObject({
      item: { scope: "global", by: "human", status: "active", n: 0 },
      sourceMatch: undefined,
    })
    expect(list).toContain(id)
    expect(reply).not.toContain(text)
    expect(deps.busts).toHaveLength(1)
  })

  test("#given missing, malformed or excess arguments #when explaining #then usage errors do not reflect input or read a different item", async () => {
    // given
    const { run, ctx, deps } = await setup()

    // when
    for (const args of ["", "private-id", `${id} private-session`, `${id} ${pair} extra`]) {
      const reply = await run(`explain ${args}`)
      // then
      expect(ctx.ui.notifications.at(-1)).toEqual({ message: reply, level: "error" })
      expect(reply.length).toBeGreaterThan(0)
      expect(reply).not.toMatch(/private-|extra/)
      expect(reply).not.toContain(id)
    }
    const missing = await run(`explain ${id}`)
    expect(missing).not.toContain(id)
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
    expect(deps.busts).toHaveLength(0)
  })

  test("#given an unreadable committed header #when explaining #then parser diagnostics stay private", async () => {
    const { run, ctx } = await setup("---\ndescription: fixture\naliases: private-header\n---\n")
    const reply = await run(`explain ${id} ${pair}`)
    expect(ctx.ui.notifications).toEqual([{ message: reply, level: "error" }])
    expect(reply).not.toMatch(/private-|usage:/)
    expect(reply).not.toContain(id)
  })
})

describe("/agreements: the person's own write path", () => {
  test("#given an empty ledger #when the person adds an agreement #then a by: human item is committed with the human-command trailer and the prompt cache is busted", async () => {
    // given
    const { repo, deps, run, ledger } = await setup()

    // when
    await run("add --project Never filter the message monitor output")

    // then
    expect(await ledger()).toEqual([
      {
        id: agreementId("Never filter the message monitor output"),
        scope: "project",
        by: "human",
        text: "Never filter the message monitor output",
        n: 0,
        since: expect.any(String),
        at: expect.any(String),
        status: "active",
      },
    ])
    expect((await repo.log())[0]?.trailers["Omo-Writer"]).toBe("human-command")
    expect(deps.busts).toHaveLength(1)
  }, 30_000)

  test("#given an agreement the person wrote #when the person acks it and then drops it #then ack resets the count and drop removes it", async () => {
    // given
    const { run, ledger, repo } = await setup()
    await run("add Ask before force-pushing")
    const original = await repo.show("HEAD", AGREEMENTS_PATH)
    const id = agreementId("Ask before force-pushing")

    // when
    await run(`ack ${id}`)
    const acked = await ledger()
    await run(`drop ${id}`)

    // then
    expect(acked[0]).toMatchObject({ id, n: 0, status: "active", ack: expect.any(String) })
    const dropped = await repo.show("HEAD", AGREEMENTS_PATH)
    const offline = original
      .split("\n")
      .find((line) => line.startsWith("- "))!
      .replace("n: 0", "n: 1; last: 2026-12-31")
    expect(agreementItemsOf(dropped + offline + "\n")).toEqual([])
    expect(await ledger()).toEqual([])
    await run("add Ask before force-pushing")
    expect(await ledger()).toMatchObject([{ id, n: 0, status: "active" }])
  }, 30_000)

  test("#given no such id #when the person acks it #then nothing is committed", async () => {
    // given
    const { repo, run } = await setup()
    const before = await repo.head()

    // when
    const text = await run("ack 0123456789")

    // then
    expect(text).toContain("no agreement has id 0123456789")
    expect(await repo.head()).toBe(before)
  }, 30_000)
})

test("agreement replies and notifications display plain Korean without changing the stored rule", async () => {
  // given
  const text = "배포 전에 \u001b[32m확인\u001b[0m\u0007\u202e"
  const id = agreementId(text)
  const { run, ctx, ledger } = await setup(
    renderAgreementsFile(undefined, [{ id, text, scope: "project", by: "agent", n: 1, status: "active" }]),
  )

  // when
  const replies = [
    await run("list"),
    await run(`ack ${id}`),
    await run("add Other"),
    await run(`drop ${agreementId("Other")}`),
  ]

  // then
  expect(await ledger()).toEqual([expect.objectContaining({ id, text, scope: "project", n: 0 })])
  expect(ctx.ui.notifications.map(({ message }) => message)).toEqual(replies)
  for (const reply of replies) {
    expect(reply).toContain("[project]")
    expect(reply).toContain("배포 전에 확인")
    expect(reply).not.toMatch(/[\u001b\u0007\u202e]|\[0m/)
  }
})

test("#given a counted agent rule #when retired and restored or added again #then the person owns one rule with its history", async () => {
  const text = "Keep release notes"
  const id = agreementId(text)
  const { repo, run, ledger } = await setup(
    "---\ndescription: Agreements\n---\n\n- [project] " + text + " <!-- by: agent; n: 3; status: needs-human -->\n",
  )
  await run("retire " + id)
  expect((await ledger())[0]).toMatchObject({ id, n: 3, status: "retired", by: "agent" })
  expect((await repo.log())[0]?.trailers["Omo-Writer"]).toBe("human-command")
  expect(await run("list")).not.toContain(text)
  expect(await run("list --all")).toContain(text)
  const explanation = await run("explain " + id)
  expect(explanation).toContain("status: retired")
  expect(explanation).toContain("/agreements restore")
  expect(explanation).not.toContain("/agreements ack")
  expect(explanation).not.toContain(text)
  await run("restore " + id)
  expect(await ledger()).toEqual([
    { id, text, n: 3, at: expect.any(String), scope: "project", status: "needs-human", by: "human" },
  ])
  expect((await repo.log())[0]?.trailers["Omo-Writer"]).toBe("human-command")
  await run("retire " + id)
  await run("add " + text)
  expect(await ledger()).toEqual([
    { id, text, n: 3, at: expect.any(String), scope: "global", status: "needs-human", by: "human" },
  ])
})

test("#given a proposed retirement #when the person lists and confirms it #then the reason appears only until confirmation", async () => {
  const id = "123456789a"
  const reason = "이전 완료"
  const stored = "\u001b[32m이전\u001b[0m 완료\u202e"
  const { run, ledger } = await setup(
    "---\ndescription: Agreements\n---\n- [global] Keep the old database <!-- id: " +
      id +
      "; by: human; n: 4; status: needs-human -->\n<!-- agreement-retirement: " +
      id +
      " " +
      stored +
      " -->\n",
  )
  const list = await run("list")
  expect(list).toContain(reason)
  expect(list).not.toMatch(/[\u001b\u202e]/)
  expect((await ledger())[0]?.proposal).toBe(stored)
  expect(list).toContain("/agreements retire " + id)
  await run("retire " + id)
  expect(await run("list --all")).not.toContain(reason)
  await run("restore " + id)
  expect((await ledger())[0]).toMatchObject({ id, n: 4, status: "needs-human" })
  expect(await run("list")).not.toContain(reason)
})

test("restore at the identity limit leaves every rule untouched until the person makes room", async () => {
  // given
  const text = "배포 전에 \u001b[32m확인\u001b[0m\u202e"
  const id = agreementId(text)
  const receipt = `<!-- agreement-event: ${"b".repeat(64)} -->`
  const active = Array.from({ length: 8 }, (_, i) => `- [global] Rule ${i} <!-- by: agent; n: 0; status: active -->`)
  const content = [
    "---",
    "description: Agreements",
    "---",
    "",
    ...active,
    `- [project] ${text} <!-- id: ${id}; by: agent; n: 2; since: 2026-01-01; last: 2026-02-01; status: retired -->`,
    receipt,
    "",
  ].join("\n")
  const { repo, run, ledger, deps } = await setup(content)
  const identity = deps.contextForSession("session-1")?.identity
  if (!identity) throw new Error("missing identity")
  const { settings } = deps.loadSettings()
  deps.loadSettings = () => ({ settings: { ...settings, agents: { [identity]: { agreements: { max_items: 8 } } } } })
  const before = await repo.head()

  // when
  const full = await run("restore " + id)

  // then
  expect(full).toContain("/agreements retire")
  expect(full).toContain("8")
  expect(await repo.head()).toBe(before)
  expect(await repo.show("HEAD", AGREEMENTS_PATH)).toBe(content)
  await run("retire " + agreementId("Rule 0"))
  const restored = await run("restore " + id)
  expect(restored).toContain("배포 전에 확인")
  expect(restored).not.toMatch(/[\u001b\u202e]/)
  expect((await ledger()).find((item) => item.id === id)).toEqual({
    id,
    text,
    scope: "project",
    by: "human",
    status: "active",
    n: 2,
    since: "2026-01-01",
    last: "2026-02-01",
    at: expect.any(String),
  })
  expect(
    (await repo.show("HEAD", AGREEMENTS_PATH)).split("\n").filter((line) => line.startsWith("<!-- agreement-event:")),
  ).toEqual([receipt])
})

test("manual retirement protects a receipt-free ledger from deletion by released guards", async () => {
  // given
  const { repo, run } = await setup()
  await run("add Check artifacts")
  // when
  await run("retire " + agreementId("Check artifacts"))
  // then
  const content = await repo.show("HEAD", AGREEMENTS_PATH)
  expect(agreementItemsOf(content)).toMatchObject([{ by: "human", status: "retired" }])
  expect(content).toMatch(/^<!-- agreement-event: [0-9a-f]{64} -->$/m)
})

test("restore commits one live row after two devices retire the same rule", async () => {
  // given
  const id = agreementId("Check artifacts")
  const rows = ["01", "02"].map(
    (day) =>
      `- [project] Check artifacts <!-- id: ${id}; by: agent; n: 2; status: retired; at: 2026-01-${day}T00:00:00Z -->`,
  )
  const { repo, run, ledger } = await setup(renderMemoryFile({ description: "Rules" }, rows.join("\n")))
  // when
  await run("restore " + id)
  // then
  expect(await ledger()).toMatchObject([{ id, by: "human", n: 2, status: "active" }])
  expect((await repo.show("HEAD", AGREEMENTS_PATH)).match(/^- /gm)).toHaveLength(1)
})
