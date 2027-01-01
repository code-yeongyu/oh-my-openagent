import { describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  AGREEMENTS_PATH,
  changeLedger,
  readLedger,
  ended,
  decode,
  AGREEMENTS_LOG_PATH,
  agreementId,
  parseAgreementsLedger,
  parseMemoryFile,
  sourceEventKey,
  explainAgreement,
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
    return head === null
      ? []
      : parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items
  }
  return { repo, deps, run, ledger, pi, ctx }
}

async function explainAtHead(repo: GitMemoryRepo, id: string, source?: AgreementSourceEvent) {
  const head = await repo.head()
  if (head === null) throw new Error("memory repository has no HEAD")
  return explainAgreement(await repo.show(head, AGREEMENTS_PATH), id, source)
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
    const picture = renderMemoryFile(
      { description: "Agreements" },
      "- [global] " +
        text +
        " <!-- id: " +
        id +
        "; n: 0 -->\n" +
        [source, reminder].map((event) => "<!-- agreement-event: " + sourceEventKey(id, event) + " -->\n").join(""),
    )
    const { repo, run } = await setup(picture)

    // when
    const reply = await run(`explain ${id} ${reminder.sessionId} ${reminder.messageId}`)

    // then
    expect(await explainAtHead(repo, id, reminder)).toMatchObject({ item: { n: 0 }, sourceMatch: true })
    expect(reply).toContain("recorded x0")
    expect(reply).toMatch(/reported breaches/i)
    expect(reply).toMatch(/older counts/i)
  })

  test("#given a reworded agent item and dirty ledger #when checking source pairs #then only HEAD metadata and exact membership reach the UI", async () => {
    // given
    const picture = renderMemoryFile(
      { description: "Private header", extra: { expires: "2026-02-01" } },
      "- [project] Private revision <!-- id: " +
        id +
        "; n: 1; since: " +
        date +
        "; last: 2026-01-03; status: needs-human -->\n" +
        "<!-- agreement-event: " +
        sourceEventKey(id, source) +
        " -->\n",
    )
    const { repo, run, deps, pi, ctx } = await setup(picture)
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
      expect(reply).toContain(id)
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
    const picture = renderMemoryFile(
      { description: "Agreements" },
      "- [global] " +
        text +
        "\n- [global] " +
        other +
        " <!-- n: 1 -->\n" +
        "<!-- agreement-event: " +
        "a".repeat(64) +
        " -->\n" +
        "<!-- agreement-event: " +
        sourceEventKey(agreementId(other), source) +
        " -->\n",
    )
    const { repo, run } = await setup(picture)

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
    const id = (await ledger())[0]?.id ?? ""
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
        id: expect.stringMatching(/^[a-f0-9]{10}$/),
        log: "s",
        scope: "project",
        by: "human",
        text: "Never filter the message monitor output",
        n: 0,
        since: expect.any(String),
        status: "active",
      },
    ])
    expect((await repo.log())[0]?.trailers).toMatchObject({
      "Omo-Writer": "human-command",
      "Omo-Session": "session-1",
      "Omo-Turn": "0",
    })
    expect(deps.busts).toHaveLength(1)
  })

  test("#given an agreement the person wrote #when the person acks it and then drops it #then ack resets the count and drop removes it", async () => {
    // given
    const { run, ledger } = await setup()
    await run("add Ask before force-pushing")
    const id = (await ledger())[0]?.id ?? ""

    // when
    await run(`ack ${id}`)
    const acked = await ledger()
    await run(`drop ${id}`)

    // then
    expect(acked[0]).toMatchObject({ id, n: 0, status: "active" })
    expect(await ledger()).toEqual([])
  })

  test("#given no such id #when the person acks it #then nothing is committed", async () => {
    // given
    const { repo, run } = await setup()
    const before = await repo.head()

    // when
    const text = await run("ack 0123456789")

    // then
    expect(text).toContain("no agreement has id 0123456789")
    expect(await repo.head()).toBe(before)
  })
})

test("agreement replies and notifications display plain Korean without changing the stored rule", async () => {
  // given
  const text = "배포 전에 \u001b[32m확인\u001b[0m\u0007\u202e"
  const id = agreementId(text)
  const { run, ctx, ledger } = await setup(
    renderMemoryFile({ description: "Agreements" }, "- [project] " + text + " <!-- id: " + id + "; n: 1 -->\n"),
  )

  // when
  const replies = [
    await run("list"),
    await run(`ack ${id}`),
    await run("add Other"),
    await run("drop " + (await ledger()).find((item) => item.text === "Other")?.id),
  ]

  // then
  expect(await ledger()).toEqual([expect.objectContaining({ id, text, scope: "project", n: 0 })])
  expect(ctx.ui.notifications.map(({ message }) => message)).toEqual(replies)
  expect(replies.at(-1)).toMatch(/^Dropped .*\.$/)
  for (const reply of replies.slice(0, -1)) {
    expect(reply).toContain("[project]")
    expect(reply).toContain("배포 전에 확인")
    expect(reply).not.toMatch(/[\u001b\u0007\u202e]|\[0m/)
  }
})

test("commands target every id behind a row and report each count", async () => {
  // given
  const { repo, run } = await setup()
  const ids = ["1234567890", "abcdef0000"]
  const log =
    ids
      .map((id, n) =>
        JSON.stringify({
          op: "seen",
          t: 1,
          id,
          by: "agent",
          text: "Confirm before release",
          scope: "global",
          n: n + 1,
        }),
      )
      .join("\n") + "\n"
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), log)
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { agentId: "fixture", authorName: "Fixture" })
  // when
  const explanation = await run("explain abcdef0000")
  const retired = await run("retire abcdef0000")
  // then
  expect(explanation).toMatch(/1234567890.*x1/)
  expect(explanation).toMatch(/abcdef0000.*x2/)
  expect(retired).toMatch(/^Retired .*\.$/)
  expect((await readLedger(repo)).retired[0]?.ids).toEqual(ids)
  expect(await run("list")).toContain("Retired")
  await run("restore 1234567890")
  expect((await readLedger(repo)).rows[0]).toMatchObject({ by: "human", ids })
  await run("ack abcdef0000")
  expect((await readLedger(repo)).rows[0]?.n).toBe(0)
  await run("drop 1234567890")
  expect((await readLedger(repo)).rows).toHaveLength(0)
})

test("ended rules remain inspectable but cannot be restored or added with an elapsed end", async () => {
  // given
  const id = "1234567890"
  const text = "Check links [until 2020-01-01]"
  const { repo, run, ctx } = await setup()
  await writeFile(
    join(repo.dir, AGREEMENTS_LOG_PATH),
    JSON.stringify({ op: "add", t: 0, id, text, scope: "global" }) + "\n",
  )
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { agentId: "fixture", authorName: "Fixture" })
  const before = await repo.head()
  // when
  const list = await run("list")
  const explanation = await run("explain " + id)
  await run("restore " + id)
  await run("add " + text)
  // then
  expect(await repo.head()).toBe(before)
  expect(ctx.ui.notifications.slice(-2).map((n) => n.level)).toEqual(["error", "error"])
  expect(list).toContain("Ended")
  expect(list).toContain(id)
  expect(explanation).toContain("ended")
  expect(explanation).toContain("2020-01-01")
})

test("adding literal suffix-like text and a canonical target preserves their spaces", async () => {
  // given
  const { repo, run } = await setup()
  const words = ["Check [until  2020-01-01]", 'Check [about "local  files"]']
  // when
  for (const text of words) await run("add --project " + text)
  // then
  expect((await readLedger(repo)).rows.map((row) => row.text).sort()).toEqual(words.sort())
})

test.each(["\u200c", "\u200b", "\ufe0f"])(
  "copying a listed target with %j keeps its exception and end",
  async (char) => {
    // given
    const { run, repo } = await setup()
    const about = "می" + char + "روم"
    await run(`add Check [about "${about}"] [except "draft"] [until 2099-01-02]`)
    const shown = (await run("list"))
      .split("\n")
      .find((value) => value.includes("Check"))
      ?.trim()
    if (!shown) throw Error("missing target")
    // when
    await run("add " + shown)
    const { rows } = await readLedger(repo)
    // then
    expect(rows.map((row) => row.text)).toEqual([shown])
    expect(decode(shown)).toEqual({ text: "Check", about, except: ["draft"], until: "2099-01-02" })
    expect(rows.filter((row) => !ended(row, Date.parse("2100-01-01")))).toHaveLength(0)
  },
)

test.each(["\u200b", "\u2060", "\u00ad"])("copying a cleaned base with %j keeps the end", async (char) => {
  // given
  const { run, repo } = await setup()
  const suffix = '[about "docs"] [except "draft"] [until 2099-01-02]'
  await run(`add Check ${char} ${suffix}`)
  const shown = (await run("list"))
    .split("\n")
    .find((l) => l.includes("Check"))
    ?.trim()
  // when
  await run("add " + shown)
  const { rows } = await readLedger(repo)
  // then
  expect(rows.map((r) => r.text)).toEqual(["Check " + suffix])
  expect(rows.filter((r) => !ended(r, Date.parse("2100-01-01")))).toEqual([])
})

test("pasting a released literal adds a separate finite rule and identifies the standing one", async () => {
  // given
  const words = 'Check [about "docs"] [until 2099-01-02]'
  const { run, repo } = await setup("---\ndescription: Rules\n---\n- [global] " + words + " <!-- id: 1234567890 -->\n")
  // when
  const reply = await run("add " + words)
  const { rows } = await readLedger(repo)
  // then
  expect(rows.map((row) => row.text)).toEqual([words, words])
  expect(rows.filter((row) => !ended(row, Date.parse("2100-01-01"))).map((row) => row.id)).toEqual(["1234567890"])
  expect(reply).toContain("/agreements retire 1234567890")
  await run("retire 1234567890")
  expect((await readLedger(repo)).rows.filter((row) => !ended(row, Date.parse("2100-01-01")))).toEqual([])
})

test("an old unquoted question and one asked on two days remain listed", async () => {
  // given
  const { run, repo, deps } = await setup()
  const t = deps.now?.() ?? 0
  const ids = ["abc1234567", "abc1234568"]
  const day = (ago: number) => new Date(t - ago * 86400000).toISOString().slice(0, 10)
  await changeLedger(repo, { agentId: "test", authorName: "test" }, () => ({
    outcome: "ignored",
    ops: [
      ...ids.map((id, i) => ({
        op: "refuse" as const,
        t: t - 3 * 86400000,
        id,
        key: JSON.stringify([id, t - 3 * 86400000]),
        text: "Draft " + i,
        why: "no_target" as const,
        ...(i && { quote: "Draft" }),
      })),
      ...[1, 2].map((ago) => ({ op: "asked" as const, day: day(ago), ids: ids.slice(1) })),
    ],
  }))
  // when
  const list = await run("list")
  // then
  for (const id of ids) expect(list).toContain(id)
})

test.each(["drop question", "answer"])(
  "only an open question shown before /agreements %s can be answered",
  async (verb) => {
    // given
    const { repo, run, deps } = await setup()
    const now = deps.now?.() ?? 0
    const id = "abcd123456"
    const text = "Check the labels on boxes"
    const cmd = verb + " " + id + (verb === "answer" ? " " + text : "")
    const author = { agentId: "test", authorName: "test" }
    await changeLedger(repo, author, () => ({
      outcome: "ignored",
      ops: [
        {
          op: "refuse",
          t: now - 20,
          key: JSON.stringify(["m", now - 20]),
          id,
          text: "Check",
          quote: "Always check it",
          why: "no_target",
        },
      ],
    }))
    // when
    await run(cmd)
    expect((await readLedger(repo)).ops).toHaveLength(1)
    await changeLedger(repo, author, () => ({
      outcome: "ignored",
      ops: [{ op: "asked", day: new Date(now).toISOString().slice(0, 10), at: now, ids: [id] }],
    }))
    await run(cmd)
    expect((await readLedger(repo)).ops).toHaveLength(2)
    deps.now = () => now + 1
    expect(await run("list")).toContain("Always check it")
    if (verb === "answer") {
      const open = await repo.head()
      for (const template of ["<complete new project rule>", "<새 프로젝트 규칙 전체>", "<anything>", "<>"]) {
        const result = await run("answer " + id + " " + template)
        expect(await repo.head()).toBe(open)
        expect(result).toMatch(/rule|규칙/u)
        expect((await readLedger(repo)).refused).toHaveLength(1)
      }
    }
    await run(cmd)
    const head = await repo.head()
    await run("answer " + id + " A different rule")
    // then
    expect(await repo.head()).toBe(head)
    const view = await readLedger(repo)
    expect(view.refused).toHaveLength(0)
    expect(view.rows.map((row) => row.text)).toEqual(verb === "answer" ? [text] : [])
    expect(view.ops.filter((o) => o.op === "answer")).toMatchObject([{ id, result: verb === "answer" ? "rule" : "no" }])
  },
)

test("a stranger, a later retirement and expiry each block an answer", async () => {
  // given
  const { repo, run, pi, ctx, deps } = await setup()
  const now = deps.now?.() ?? 0
  await run("add Check labels")
  const target = (await readLedger(repo)).rows[0]?.id
  if (!target) throw Error("Missing target")
  const id = "aa11112222"
  const other = "bb11112222"
  const quote = "Check the front"
  await changeLedger(repo, { agentId: "test", authorName: "test" }, () => ({
    outcome: "ignored",
    ops: [
      {
        op: "refuse",
        id,
        t: now + 1,
        key: JSON.stringify(["c", now + 1]),
        quote,
        text: "Check fronts",
        why: "conflict",
        target,
      },
      {
        op: "refuse",
        id: other,
        t: now + 2,
        key: JSON.stringify(["limit", now + 2]),
        quote: "Mark it",
        text: "Mark",
        why: "missing_limit",
      },
      { op: "asked", at: now + 3, ids: [id, other], day: new Date(now).toISOString().slice(0, 10) },
    ],
  }))
  deps.now = () => now + 4
  // when
  const foreign = { ...ctx, inputSender: { id: "elsewhere" } }
  expect(await invoke(pi, "agreements", "list", foreign)).not.toContain(quote)
  await invoke(pi, "agreements", "drop question " + id, foreign)
  expect(await run("list")).toContain(quote)
  await run("retire " + target)
  const head = await repo.head()
  await run("answer " + id + " Change the labels")
  await run("answer " + other + " Check labels")
  deps.now = () => now + 15 * 86400000
  await run("answer " + other + " Label the sample")
  // then
  expect(await repo.head()).toBe(head)
  expect((await readLedger(repo)).retired.map((r) => r.id)).toEqual([target])
})

test.each(["Check first", "Check labels"])(
  "numbered commands leave another message open when shipping proposes %s",
  async (text) => {
    // given
    const { repo, run, deps } = await setup()
    const now = deps.now?.() ?? 0
    const shipping = "248bdc37bd"
    const publishing = "09f07956a9"
    const held = (id: string, subject: string, proposal: string) => ({
      op: "refuse" as const,
      why: "no_target" as const,
      id,
      t: now - 20,
      key: JSON.stringify([subject, now - 20]),
      text: proposal,
      quote: "Check labels before " + subject,
    })
    await changeLedger(repo, { agentId: "test", authorName: "test" }, () => ({
      outcome: "ignored",
      ops: [
        held(shipping, "shipping", text),
        held("bb00000001", "shipping", "Verify labels"),
        held(publishing, "publishing", "Check labels"),
        held("cc00000001", "printing", "Check labels"),
        {
          op: "asked",
          day: new Date(now).toISOString().slice(0, 10),
          at: now,
          ids: [shipping, publishing, "cc00000001"],
        },
      ],
    }))
    deps.now = () => now + 1
    // when
    await run("answer " + shipping + ' Check labels [about "shipping"]')
    const open = async () => (await readLedger(repo)).refused.map((q) => q.id).sort()
    // then
    expect((await readLedger(repo)).rows).toHaveLength(1)
    expect(await open()).toEqual([publishing, "cc00000001"])
    await run("drop question " + publishing)
    expect(await open()).toEqual(["cc00000001"])
    await run('add Check labels [about "printing"]')
    expect(await open()).toEqual([])
  },
)
