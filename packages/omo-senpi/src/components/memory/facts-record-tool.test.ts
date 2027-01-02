import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { proposalId, type FactsPayload, type TranscriptOrigin } from "@oh-my-opencode/memory-core"

import { createFactsRecordTool, payloadExchanges } from "./facts-record-tool"

describe("facts record tool", () => {
  test("#given a one-record budget #when calls race #then the count is reserved before append", async () => {
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const failures: string[] = []
      const tool = createFactsRecordTool({
        exchanges: [],
        extractionPath: path,
        maxRecords: 1,
        onFailure: (reason) => failures.push(reason),
      })
      const record = { scope: "project" as const, text: "fact", date: "2026-08-10" }
      const results = await Promise.all([tool.execute("one", record), tool.execute("two", record)])
      expect(results.filter((result) => result.isError === true)).toHaveLength(1)
      expect(failures).toHaveLength(1)
      expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given an exact JSONL byte budget #when two calls race #then only one reserves space and any rejection invalidates the run", async () => {
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const record = { scope: "project" as const, text: "é🌍", date: "2026-08-10" }
      const line = `${JSON.stringify({ ...record, receipt: { source: "inferred" } })}\n`
      const failures: string[] = []
      const tool = createFactsRecordTool({
        exchanges: [],
        extractionPath: path,
        maxBytes: Buffer.byteLength(line),
        onFailure: (reason) => failures.push(reason),
      })
      const results = await Promise.all([tool.execute("one", record), tool.execute("two", record)])
      expect(results.filter((result) => result.isError === true)).toHaveLength(1)
      expect(failures).toHaveLength(1)
      expect(await readFile(path, "utf8")).toBe(line)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given a bounded extraction append error #when recording fails #then the owner is notified instead of treating a prefix as success", async () => {
    const failures: string[] = []
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const tool = createFactsRecordTool({
        exchanges: [],
        extractionPath: root,
        onFailure: (reason) => failures.push(reason),
      })
      expect((await tool.execute("one", { scope: "project", text: "fact", date: "2026-08-10" })).isError).toBe(true)
      expect(failures).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given the registered record_fact schema #when inspected #then it is a top-level object for provider tool contracts", () => {
    // given
    const tool = createFactsRecordTool({ exchanges: [], extractionPath: "/tmp/facts-record-tool-test.jsonl" })

    // when / then
    expect(tool.parameters.type).toBe("object")
    expect("anyOf" in tool.parameters).toBe(false)
  })

  test("#given malformed records #when the tool is called #then it returns errors and appends nothing", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "seed\n")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })

      // when
      const malformed = JSON.parse(
        '[{"scope":"project","text":"missing"},{"scope":"other","text":"bad","date":"2026-08-10"},{"scope":"person","person":"bad","text":"bad","date":"2026-08-10"}]',
      )
      const results = await Promise.all([
        tool.execute("missing-date", malformed[0]),
        tool.execute("bad-scope", malformed[1]),
        tool.execute("bad-person", malformed[2]),
      ])

      // then
      expect(results.every((result) => result.isError === true)).toBe(true)
      expect(await readFile(path, "utf8")).toBe("seed\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given valid person and project records #when recorded in order #then exact JSONL lines are appended", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })

      // when
      await tool.execute("person", {
        scope: "person",
        person: { name: "Mina", aliases: ["Min"] },
        text: "Mina prefers Bun.",
        date: "2026-08-10",
      })
      await tool.execute("project", { scope: "project", text: "The project uses Bun.", date: "2026-08-10" })

      // then
      expect(await readFile(path, "utf8")).toBe(
        '{"scope":"person","person":{"name":"Mina","aliases":["Min"]},"text":"Mina prefers Bun.","date":"2026-08-10","receipt":{"source":"inferred"}}\n' +
          '{"scope":"project","text":"The project uses Bun.","date":"2026-08-10","receipt":{"source":"inferred"}}\n',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given a project fact whose optional person is an empty placeholder #when recorded #then it is kept without the person (#10918)", async () => {
    // given: GPT-family models fill the optional person field on project facts.
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })

      // when
      const result = await tool.execute("placeholder", {
        scope: "project",
        person: { name: "", aliases: [] },
        text: "The office uses rhwp for HWP files.",
        date: "2026-10-22",
      })

      // then
      expect(result.isError).toBeUndefined()
      expect(await readFile(path, "utf8")).toBe(
        '{"scope":"project","text":"The office uses rhwp for HWP files.","date":"2026-10-22","receipt":{"source":"inferred"}}\n',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given a model that repeats a rejected call verbatim #when it keeps calling #then the run ends after the repeat and keeps the facts already recorded (#10918)", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })
      await tool.execute("kept", { scope: "project", text: "The project uses Bun.", date: "2026-10-22" })
      const rejected = {
        scope: "project" as const,
        person: { name: "Mina", aliases: [] },
        text: "Mina reviews releases.",
        date: "2026-10-22",
      }

      // when: a model that never changes its arguments, stopped by the runner only at terminate.
      const results = []
      for (let call = 0; call < 50; call += 1) {
        const result = await tool.execute(`retry-${call}`, rejected)
        results.push(result)
        if (result.terminate === true) break
      }

      // then
      expect(results).toHaveLength(2)
      expect(results[0]?.isError).toBe(true)
      expect(results[0]?.terminate).toBeUndefined()
      expect(results[1]?.isError).toBe(true)
      expect(results[1]?.terminate).toBe(true)
      expect((await tool.execute("late", { scope: "project", text: "late", date: "2026-10-22" })).terminate).toBe(true)
      expect(await readFile(path, "utf8")).toBe(
        '{"scope":"project","text":"The project uses Bun.","date":"2026-10-22","receipt":{"source":"inferred"}}\n',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given a rejected call #when the model resends it with its keys reordered #then it counts as the same call and the run ends (#10929)", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })
      const first = await tool.execute("first", {
        scope: "project",
        person: { name: "Mina", aliases: [] },
        text: "Mina reviews releases.",
        date: "2026-10-22",
      })

      // when: the same arguments, every object's keys in another order
      const resend = await tool.execute("resend", {
        date: "2026-10-22",
        text: "Mina reviews releases.",
        person: { aliases: [], name: "Mina" },
        scope: "project",
      })

      // then
      expect(first.isError).toBe(true)
      expect(first.terminate).toBeUndefined()
      expect(resend.isError).toBe(true)
      expect(resend.terminate).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // #18238: on the oversized path the first correctable refusal must not fail the run; one source-preserving
  // correction clears it, and anything else stays fail-closed.
  test("#given a correction handler #when a project fact carries a person and is resent as a person fact #then it records without a failure", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const failures: string[] = []
      const events: string[] = []
      const tool = createFactsRecordTool({
        exchanges: [],
        extractionPath: path,
        onFailure: (reason) => failures.push(reason),
        correction: {
          onRefused: () => events.push("refused"),
          onCorrected: () => events.push("corrected"),
        },
      })
      const refusedCall = {
        scope: "project" as const,
        person: { name: "Ada", aliases: [] },
        text: "Ada prefers plain text.",
        date: "2026-12-01",
        source: "agent" as const,
      }

      // when
      const refused = await tool.execute("refused", refusedCall)
      const corrected = await tool.execute("corrected", { ...refusedCall, scope: "person" as const })

      // then
      expect(refused.isError).toBe(true)
      expect(refused.terminate).toBeUndefined()
      expect(corrected.isError).toBeUndefined()
      expect(failures).toEqual([])
      expect(events).toEqual(["refused", "corrected"])
      expect(await readFile(path, "utf8")).toBe(
        '{"scope":"person","person":{"name":"Ada","aliases":[]},"text":"Ada prefers plain text.","date":"2026-12-01","receipt":{"source":"agent"}}\n',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given a refused fact tied to Ada #when the correction changes, removes or extends the person #then nothing is saved and the run fails closed", async () => {
    // given: the same text, date and source, so only the person identity differs from the refused call.
    type Params = Parameters<ReturnType<typeof createFactsRecordTool>["execute"]>[1]
    const refusedCall: Params = {
      scope: "project",
      person: { name: "Ada", aliases: [] },
      text: "Ada prefers plain text.",
      date: "2026-12-01",
      source: "agent",
    }
    const attempts: readonly (readonly [string, Params, Params])[] = [
      ["person changed to Bo", refusedCall, { ...refusedCall, scope: "person", person: { name: "Bo", aliases: [] } }],
      [
        "person removed",
        refusedCall,
        { scope: "project", text: refusedCall.text, date: refusedCall.date, source: "agent" },
      ],
      ["alias added", refusedCall, { ...refusedCall, scope: "person", person: { name: "Ada", aliases: ["Addie"] } }],
      [
        "person changed to Bo with a new date and source",
        refusedCall,
        {
          ...refusedCall,
          scope: "person",
          person: { name: "Bo", aliases: [] },
          date: "2026-12-02",
          source: "inferred",
        },
      ],
      [
        "person added to a person-less refusal",
        { scope: "person", text: refusedCall.text, date: refusedCall.date, source: "agent" },
        { ...refusedCall, scope: "person" },
      ],
    ]

    for (const [_label, refused, attempt] of attempts) {
      const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
      try {
        const path = join(root, "extraction.jsonl")
        await Bun.write(path, "")
        const failures: string[] = []
        const events: string[] = []
        const tool = createFactsRecordTool({
          exchanges: [],
          extractionPath: path,
          onFailure: (reason) => failures.push(reason),
          correction: {
            onRefused: () => events.push("refused"),
            onCorrected: () => events.push("corrected"),
          },
        })

        // when
        const refusal = await tool.execute("refused", refused)
        const correction = await tool.execute("correction", attempt)

        // then: no save in the wrong place, the pending correction never clears, and the run ends.
        expect(refusal.isError).toBe(true)
        expect(correction.isError).toBe(true)
        expect(correction.terminate).toBe(true)
        expect(failures).toHaveLength(1)
        expect(events).toEqual(["refused"])
        expect(await readFile(path, "utf8")).toBe("")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  test("#given a correction handler #when a second distinct call is refused #then the run fails closed", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const failures: string[] = []
      const tool = createFactsRecordTool({
        exchanges: [],
        extractionPath: path,
        onFailure: (reason) => failures.push(reason),
        correction: { onRefused: () => undefined, onCorrected: () => undefined },
      })

      // when
      await tool.execute("refused", {
        scope: "project",
        person: { name: "Ada", aliases: [] },
        text: "Ada prefers plain text.",
        date: "2026-12-01",
        source: "agent",
      })
      const second = await tool.execute("second", {
        scope: "project",
        person: { name: "Bo", aliases: [] },
        text: "Bo prefers plain text.",
        date: "2026-12-01",
        source: "agent",
      })

      // then
      expect(second.isError).toBe(true)
      expect(second.terminate).toBe(true)
      expect(failures).toHaveLength(1)
      expect(await readFile(path, "utf8")).toBe("")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given an inactive facts run #when a late call arrives #then it returns an error without appending", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({ exchanges: [], extractionPath: path })
      tool.deactivate()

      // when
      const result = await tool.execute("late", { scope: "project", text: "late", date: "2026-08-10" })

      // then
      expect(result.isError).toBe(true)
      expect(await readFile(path, "utf8")).toBe("")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given the #10488 flip: a 'user decided' fact quoting the agent's suggestion #when recorded #then it is stored as an agent suggestion", async () => {
    const root = await mkdtemp(join(tmpdir(), "facts-record-tool-"))
    try {
      const path = join(root, "extraction.jsonl")
      await Bun.write(path, "")
      const tool = createFactsRecordTool({
        exchanges: [
          { proposal: "I suggest removing plugins X and Y.", reply: "yes delete it" },
          { proposal: "Anything else?", reply: "Review the plugins and tell me which look unused." },
        ],
        extractionPath: path,
      })

      await tool.execute("flip", {
        scope: "project",
        text: "User agreed to remove plugins X and Y.",
        date: "2026-10-18",
        source: "user",
        user_quote: "remove plugins X and Y",
      })
      await tool.execute("real", {
        scope: "project",
        text: "User wants an unused-plugin review.",
        date: "2026-10-18",
        source: "user",
        user_quote: "yes delete it",
      })
      await tool.execute("whole-not-consent", {
        scope: "project",
        text: "User wants an unused-plugin review.",
        date: "2026-10-18",
        source: "user",
        user_quote: "Review the plugins and tell me which look unused.",
      })
      await tool.execute("partial", {
        scope: "project",
        text: "User asked which plugins look unused.",
        date: "2026-10-18",
        source: "user",
        user_quote: "tell me which look unused",
      })

      const [flip, real, wholeNotConsent, partial] = (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(wholeNotConsent.receipt).toEqual({ source: "agent", downgraded: true })
      expect(flip.receipt).toEqual({ source: "agent", downgraded: true })
      expect(partial.receipt).toEqual({ source: "agent", downgraded: true })
      expect(real.receipt).toEqual({
        source: "user",
        userQuote: "yes delete it",
        approves: proposalId("I suggest removing plugins X and Y."),
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("payload consent exchanges", () => {
  const line = (kind: "user" | "assistant" | "reasoning", text: string, id: string, previous?: string) => ({
    kind,
    ...(previous === undefined ? {} : { previous_message_id: previous }),
    text,
    ...(kind === "user" ? { origin: "person" as TranscriptOrigin } : {}),
    captured_at: "2026-10-19T00:00:00.000Z",
    source_line_id: id,
    source_message_id: id,
  })
  const payload = (items: readonly ReturnType<typeof line>[]): FactsPayload => ({
    version: 1,
    identity: "i",
    today: "2026-10-19",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    entries: [
      {
        version: 1,
        identity: "i",
        sessionId: "s",
        conversationId: "s",
        enqueuedAt: "2026-10-19T00:00:00.000Z",
        range: { start_message_id: "a", end_message_id: "z", start_line: 0, end_snapshot_line: items.length },
        entries: items,
      },
    ],
  })

  test("#given a user reply right after an assistant proposal #when exchanges are read #then that pair is the only consent candidate", () => {
    expect(
      payloadExchanges(
        payload([
          line("user", "ok", "1"),
          line("assistant", "Shall I delete plugin X?", "2"),
          line("reasoning", "thinking", "3"),
          line("user", "yes delete it", "4", "2"),
          line("user", "ok", "5"),
        ]),
      ),
    ).toEqual([{ proposal: "Shall I delete plugin X?", reply: "yes delete it" }])
  })

  test("two answers to a proposal in one batch leave consent unproven", () => {
    // given
    const rows = [
      line("assistant", "Save A?", "a"),
      line("user", "no", "u", "a"),
      line("assistant", "Save B?", "b"),
      line("user", "ok", "v", "a"),
    ]

    // when
    const exchanges = payloadExchanges(payload(rows))

    // then
    expect(exchanges).toEqual([])
  })

  test("two answers in different entries leave consent unproven in either order", () => {
    // given
    const first = payload([line("assistant", "Save?", "a"), line("user", "ok", "u", "a")])
    const [original] = first.entries
    if (!original) throw new Error("missing entry")
    const later = {
      ...original,
      range: { start_message_id: "v", end_message_id: "v", start_line: 2, end_snapshot_line: 3 },
      entries: [line("user", "no", "v", "a")],
    }

    // when
    const exchanges = payloadExchanges({ ...first, entries: [later, original] })

    // then
    expect(exchanges).toEqual([])
    expect(payloadExchanges({ ...first, entries: [original, later] })).toEqual([])
    const empty = { ...later, entries: [line("user", "", "v", "a")] }
    expect(payloadExchanges({ ...first, entries: [original, empty] })).toEqual([])
    const fork = { ...original, conversationId: "fork" }
    expect(payloadExchanges({ ...first, entries: [original, empty, fork] })).toEqual([
      { proposal: "Save?", reply: "ok" },
    ])
  })

  test("a later reply finds its predecessor across selected queue entries of only its conversation", () => {
    // given
    const proposal = payload([line("assistant", "Save A?", "a")])
    const replies = payload([line("assistant", "Save B?", "b"), line("user", "ok", "v", "a")])
    const other = payload([line("assistant", "Other?", "a")]).entries.map((entry) => ({
      ...entry,
      conversationId: "other",
    }))

    // when
    const exchanges = payloadExchanges({ ...proposal, entries: [...replies.entries, ...proposal.entries, ...other] })

    // then
    expect(exchanges).toEqual([{ proposal: "Save A?", reply: "ok" }])
    expect(payloadExchanges({ ...replies, entries: [...replies.entries, ...other] })).toEqual([])
  })

  test("a future, abandoned or unknown proposal cannot grant consent in one batch", () => {
    // given
    const proposal = line("assistant", "Save this?", "old")

    // when
    const mismatched = payloadExchanges(payload([proposal, line("user", "ok", "u", "active")]))
    const missing = payloadExchanges(payload([proposal, line("user", "ok", "u")]))
    const future = payloadExchanges(payload([line("user", "ok", "u", "old"), proposal]))

    // then
    expect(mismatched).toEqual([])
    expect(missing).toEqual([])
    expect(future).toEqual([])
  })

  test("unknown and legacy replies cannot approve a facts proposal", () => {
    // given
    const proposal = line("assistant", "Save this?", "1")
    const { origin: _origin, ...legacy } = line("user", "ok", "2", "1")

    // when
    const exchanges = payloadExchanges(payload([proposal, legacy, proposal, { ...legacy, origin: "unknown" }]))

    // then
    expect(exchanges).toEqual([])
  })

  test.each([
    ["an agent", { origin: "agent" }],
    ["an outside sender", { origin: "person", sender: { id: "external-1" } }],
  ] as const)("%s cannot grant consent or leave the proposal open for a later reply", (_, attribution) => {
    // given
    const reply = { ...line("user", "ok", "2", "1"), ...attribution }
    const person = { ...line("user", "yes", "3", "1"), origin: "person" as const }
    const proposal = line("assistant", "Save this?", "1")

    // when
    const exchanges = payloadExchanges(
      payload([proposal, reply, { ...person, previous_message_id: reply.source_message_id }]),
    )

    // then
    expect(exchanges).toEqual([])
    expect(payloadExchanges(payload([proposal, person]))).toEqual([{ proposal: "Save this?", reply: "yes" }])
  })

  test("#given a queue entry that starts with the user's reply #when its lead is the assistant proposal #then the reply pairs with it", () => {
    const withLead = (
      lead: ReturnType<typeof line> | undefined,
      items: readonly ReturnType<typeof line>[],
    ): FactsPayload => {
      const base = payload(items)
      const [only] = base.entries
      if (only === undefined) throw new Error("no entry")
      return { ...base, entries: [lead === undefined ? only : { ...only, lead }] }
    }
    expect(
      payloadExchanges(withLead(line("assistant", "Shall I delete plugin X?", "0"), [line("user", "ok", "1", "0")])),
    ).toEqual([{ proposal: "Shall I delete plugin X?", reply: "ok" }])
    expect(payloadExchanges(withLead(line("user", "", "0"), [line("user", "ok", "1", "0")]))).toEqual([])
    expect(payloadExchanges(withLead(line("assistant", "Save?", "old"), [line("user", "ok", "1", "0")]))).toEqual([])
    expect(payloadExchanges(withLead(line("assistant", "Save?", "0"), [line("user", "ok", "1")]))).toEqual([])
    expect(payloadExchanges(withLead(undefined, [line("user", "ok", "1", "0")]))).toEqual([])
    expect(
      payloadExchanges(payload([line("assistant", "Shall I?", "1"), line("user", "", "2"), line("user", "ok", "3")])),
    ).toEqual([])
  })
})
