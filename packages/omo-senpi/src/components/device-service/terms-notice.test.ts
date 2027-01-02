import { expect, test } from "bun:test"
import { grant, privateKeys, refusal } from "@oh-my-opencode/account-core/test-support"

import { accept, accepted, harness, type Keys, terms } from "./terms-notice.test-support"

const path = "/v1/account/terms"

test("Accept sends exactly the displayed version once for the signed-in account", async () => {
  // given
  const h = await harness((req) => Response.json(req.method === "GET" ? terms : accepted))
  // when
  await h.start(accept)
  await h.flush()
  // then
  expect(h.questions).toHaveLength(1)
  expect(h.questions[0]).toContain(terms.currentVersion)
  expect(h.questions[0]).toContain("→ Later\n   Accept")
  expect(h.questions[0]).toContain(terms.accountEmail)
  expect(h.questions[0]).toContain("Terms of Service: https://omo.dev/terms")
  expect(h.questions[0]).toContain("Privacy Policy: https://omo.dev/privacy")
  expect(h.questions[0]).toContain("Stand-in summary line one.\n Stand-in summary line two.")
  const auth = `Bearer ${grant.accessToken}`
  expect(h.calls).toEqual([
    { method: "GET", path, auth, body: "" },
    {
      method: "PUT",
      path,
      auth,
      body: JSON.stringify({ version: terms.currentVersion }),
    },
  ])
  expect(h.notices).toEqual([expect.stringContaining("accepted")])
})

test.each<[string, Keys, string]>([
  ["Later", ["\r"], ""],
  ["Escape", ["\x1b"], ""],
  ["Ctrl+C", ["\x03"], ""],
  ["Down then Up then Enter", ["\x1b[B", "\x1b[A", "\r"], ""],
  ["a line of text", ["some text\r"], "some text\r"],
  ["text that looks like a key release", [":3F"], ":3F"],
  ["a Kitty key code", ["\x1b[97u"], "a"],
  ["Down then a repeated Enter", ["\x1b[B", "\x1b[13;1:2u"], ""],
  ["a repeated Down then Enter", ["\x1b[1;1:2B", "\r"], ""],
  ["number", ["2"], "2"],
  ["space", [" "], " "],
  ["text after Down", ["\x1b[B", "a", "\r"], "a"],
  ["multiline paste", ["\x1b[200~two\nlines\n\x1b[201~"], "two\nlines\n"],
  ["pasted navigation", ["\x1b[200~\x1b[B\r\x1b[201~"], "\x1b[B\r"],
  ["paste after Tab", ["\t", "\x1b[200~\r\x1b[201~"], "\r"],
  ["line feed after Down", ["\x1b[B", "\n"], "\n"],
])("%s dismisses without a PUT or a second question on /new or resume", async (_key, keys, text) => {
  const h = await harness()
  await h.start(keys)
  await h.flush()
  for (const reason of ["new", "resume"]) await h.start(keys, {}, { reason }, h.register())
  await h.flush()
  expect(h.closed).toHaveLength(1)
  expect(h.editor.text).toBe(text)
  expect(h.questions).toHaveLength(1)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  expect(h.notices).toEqual([])
})

test("Tab then Enter accepts once even if another Enter arrives", async () => {
  const h = await harness((req) => Response.json(req.method === "GET" ? terms : accepted))
  await h.start(["\t", "\r", "\r"])
  await h.flush()
  expect(h.calls.map((call) => call.method)).toEqual(["GET", "PUT"])
  expect(h.closed).toHaveLength(1)
})

test.each(["\t", "\x1b[B"])("Enter cannot confirm a choice that was not on screen yet (%j)", async (navigation) => {
  const h = await harness()
  await h.start(async () => {
    const component = await h.mounted
    component.handleInput(navigation)
    component.handleInput("\r")
    return []
  })
  await h.flush()
  expect(h.closed).toHaveLength(1)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
})

// One test per key, so each start has the whole test limit and never shares the process latch with the next key.
test.each(Array.from({ length: 0x7f - 0x20 }, (_, index) => String.fromCharCode(0x20 + index)))(
  "only deliberate keys accept: the printable character %j followed by Enter does not",
  async (key) => {
    // given
    const h = await harness()
    // when the whole start has finished
    await h.start([key, "\r"])
    await h.flush()
    // then
    expect(h.questions).toHaveLength(1)
    expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  },
)

test.each<[string, string]>([
  ["Enter", "\r"],
  ["y", "y"],
  ["a digit", "1"],
  ["Down", "\x1b[B"],
  ["Tab", "\t"],
])("%s pressed just before the question is on screen never becomes its answer", async (_name, key) => {
  const h = await harness(undefined, { early: [key] })
  await h.start(["\r"])
  await h.flush()
  expect(h.questions).toHaveLength(1)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  expect(h.notices).toEqual([])
})

test("closing the component discards a pending selection", async () => {
  const h = await harness()
  await h.start(async () => {
    const component = await h.mounted
    component.handleInput("\x1b[B")
    component.dispose()
    return ["\r"]
  })
  await h.flush()
  expect(h.closed).toHaveLength(1)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
})

test.each(["draft", "streaming"])("waits for an empty, idle editor after %s", async (state) => {
  const h = await harness()
  h.editor.idle = state !== "streaming"
  h.editor.text = state === "draft" ? "draft" : ""
  await h.start()
  const work = h.flush()
  await h.checked
  expect(h.questions).toHaveLength(0)
  h.editor.idle = true
  h.editor.text = ""
  await h.pi.dispatch("agent_settled", {})
  await work
  expect(h.questions).toHaveLength(1)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
})

test("switching while waiting for the editor cancels the question", async () => {
  const h = await harness()
  h.editor.text = "draft"
  await h.start()
  const work = h.flush()
  await h.checked
  await h.pi.dispatch("session_before_switch", {})
  await work
  expect(h.editor.text).toBe("draft")
  expect(h.questions).toHaveLength(0)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
})

test.each([
  ["print", { mode: "print" }, {}, {}],
  ["json", { mode: "json" }, {}, {}],
  ["rpc", { mode: "rpc" }, {}, {}],
  ["no UI", { hasUI: false }, {}, {}],
  ["no custom dialog", { ui: { select() {}, notify() {} } }, {}, {}],
  ["desktop", {}, { env: { OMO_NATIVE_SURFACE: "desktop" } }, {}],
  ["process child", {}, { env: { OMO_SENPI_TASK_RPC_CHILD: "1" } }, {}],
  ["host child", {}, { sessionContext: { role: "child" } }, {}],
  ["warmup", {}, { sessionContext: { host_warmup: "1" } }, {}],
  ["background worker", {}, { worker: true }, {}],
  ["unattended", {}, {}, { attended: false }],
  ["diagnostic start", {}, {}, { sizesOnly: true }],
  ["team member", {}, { env: { SENPI_TASK_MEMBER: "run::sam" } }, {}],
  ["signed out", {}, { signedOut: true }, {}],
] as const)("%s sends no request", async (_name, ctx, options, payload) => {
  const h = await harness(undefined, options)
  await h.start(undefined, ctx, payload)
  await h.flush()
  expect([h.calls, h.questions, h.notices]).toEqual([[], [], []])
})

test.each([
  [{ mustAsk: true, acceptedVersion: null, acceptedAt: null }, 1],
  [{ mustAsk: true, acceptedVersion: terms.currentVersion }, 1],
  [{ mustAsk: false }, 0],
  [{}, 1],
  [{ acceptedVersion: terms.currentVersion }, 0],
  [{ acceptedVersion: null, acceptedAt: null }, 0],
  [{ mustAsk: "true" }, 0],
] as const)("the service decides whether to ask, with a legacy fallback %j", async (fields, count) => {
  const { mustAsk: _, ...legacy } = terms
  const h = await harness(() => Response.json({ ...legacy, ...fields }))
  await h.start()
  await h.flush()
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  expect(h.questions).toHaveLength(count)
  expect(h.notices).toEqual([])
})

test("control characters stay out of the terminal and the PUT, and only secure omo.dev links appear", async () => {
  const h = await harness((req) =>
    Response.json(
      req.method === "PUT"
        ? accepted
        : {
            ...terms,
            accountEmail: "sam\x1b[31m@exam\nple.org\u202e",
            currentVersion: "2026-\x0012-30\x1b[2J",
            termsUrl: "https://omo.dev/legal/terms",
            privacyUrl: "https://omo.dev@other.example/privacy",
          },
    ),
  )
  await h.start(accept)
  await h.flush()
  const title = h.questions[0]
  expect(title).toContain(terms.accountEmail)
  expect(title).toContain(terms.currentVersion)
  expect(title).not.toMatch(/[\p{C}&&[^\n]]/v)
  expect(title).toContain("https://omo.dev/legal/terms")
  expect(title).toContain("https://omo.dev/privacy")
  expect(title).not.toContain("other.example")
  expect(h.calls[1]?.body).toBe(JSON.stringify({ version: terms.currentVersion }))
})

test.each(["Later", "Accept", "moved again"])("a 400 requires a fresh choice, at most once (%s)", async (choice) => {
  const next = "2027-01-01"
  const replies = [
    Response.json(terms),
    refusal("invalid_request"),
    Response.json({ ...terms, currentVersion: next }),
    choice === "moved again"
      ? refusal("invalid_request")
      : Response.json({
          ...accepted,
          currentVersion: next,
          acceptedVersion: next,
        }),
  ]
  const h = await harness(() => replies.shift() ?? Response.json(terms))
  await h.start(async () => (h.questions.length === 2 && choice === "Later" ? ["\r"] : accept))
  await h.flush()
  expect(h.questions).toEqual([expect.stringContaining(terms.currentVersion), expect.stringContaining(next)])
  const sent = h.calls.map((call) => call.body || call.method)
  expect(sent).toEqual([
    "GET",
    JSON.stringify({ version: terms.currentVersion }),
    "GET",
    ...(choice === "Later" ? [] : [JSON.stringify({ version: next })]),
  ])
  expect(h.notices).toHaveLength(choice === "Later" ? 0 : 1)
})

test.each([401, 403, 503, "invalid JSON", "invalid fields"] as const)(
  "%s during the check is silent and preserves the sign-in",
  async (fault) => {
    const h = await harness(() =>
      typeof fault === "number"
        ? refusal("unauthorized", undefined, fault)
        : fault === "invalid JSON"
          ? new Response("{")
          : Response.json({ ...terms, accountEmail: false }),
    )
    await h.start()
    await h.flush()
    expect(h.calls).toHaveLength(1)
    expect([h.questions, h.notices]).toEqual([[], []])
    expect((await h.store.read())?.device).toEqual(grant.device)
  },
)

test("startup returns before a hanging GET, and its end by shutdown is silent", async () => {
  // given a GET that the service never answers
  const pending = Promise.withResolvers<Response>()
  const arrived = Promise.withResolvers<string>()
  const h = await harness((request) => {
    arrived.resolve(request.method)
    return pending.promise
  })
  try {
    // when
    expect(await h.start()).toEqual([undefined])
    const finished = h.flush()
    expect(await arrived.promise).toBe("GET")
    await h.pi.dispatch("session_shutdown", { reason: "quit" })
    await finished
    // then
    expect(h.calls).toHaveLength(1)
    expect([h.questions, h.notices]).toEqual([[], []])
  } finally {
    pending.resolve(Response.json(terms))
  }
})

test("a GET that outlasts its budget ends the check silently, whenever the budget runs out", async () => {
  // given a GET that is never answered and a budget that can run out before or after it is sent
  const h = await harness(() => new Promise<Response>(() => undefined), {
    requestTimeoutMs: 1,
  })
  // when the whole start has finished
  await h.start(accept)
  await h.flush()
  // then nothing was asked, accepted or said
  expect(h.calls.filter((call) => call.method !== "GET")).toEqual([])
  expect([h.questions, h.notices]).toEqual([[], []])
})

test.each(["session_before_switch", "session_shutdown", "session_parked"])(
  "%s dismisses a pending choice even if Accept arrives late",
  async (event) => {
    const h = await harness()
    await h.start(async () => {
      await h.pi.dispatch(event, { reason: "new" })
      return accept
    })
    await h.flush()
    expect(h.closed).toHaveLength(1)
    expect(h.calls.map((call) => call.method)).toEqual(["GET"])
    expect(h.notices).toEqual([])
  },
)

test("a replacement sign-in cannot accept the first account's Terms", async () => {
  const h = await harness()
  await h.start(async () => {
    await h.store.write({
      ...grant,
      ...privateKeys,
      device: { ...grant.device, id: "other" },
    })
    return accept
  })
  await h.flush()
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  expect(h.notices).toEqual([expect.stringContaining("Couldn't confirm")])
})

test.each([401, 403, 503, "invalid JSON", "unconfirmed"] as const)(
  "a failed PUT (%s) reports once and never replays",
  async (fault) => {
    const h = await harness((req) => {
      if (req.method === "GET") return Response.json(terms)
      if (fault === "invalid JSON") return new Response("{")
      if (fault === "unconfirmed") return Response.json(terms)
      return refusal(fault === 503 ? "server_error" : "unauthorized", undefined, fault)
    })
    await h.start(accept)
    await h.flush()
    expect(h.calls.map((call) => call.method)).toEqual(["GET", "PUT"])
    expect(h.notices).toEqual(["Couldn't confirm that the Terms were accepted. OmO will ask again next time."])
    expect((await h.store.read())?.device).toEqual(grant.device)
  },
)

test("a late GET after shutdown cannot open a question in the next session", async () => {
  const h = await harness(async () => {
    await h.pi.dispatch("session_shutdown", { reason: "new" })
    return Response.json(terms)
  })
  await h.start()
  await h.flush()
  await h.start(undefined, {}, { reason: "new" }, h.register())
  await h.flush()
  expect(h.calls).toHaveLength(1)
  expect([h.questions, h.notices]).toEqual([[], []])
})

test("a rejected version already accepted on another device needs no further choice", async () => {
  const replies = [Response.json(terms), refusal("invalid_request"), Response.json(accepted)]
  const h = await harness(() => replies.shift() ?? Response.json(terms))
  await h.start(accept)
  await h.flush()
  expect(h.calls.map((call) => call.method)).toEqual(["GET", "PUT", "GET"])
  expect(h.questions).toHaveLength(1)
  expect(h.notices).toEqual([])
})

test("an insecure URL and a lookalike hostname both fall back to the public links", async () => {
  const h = await harness(() =>
    Response.json({
      ...terms,
      termsUrl: "http://omo.dev/foo",
      privacyUrl: "https://omo.dev.example.org/foo",
    }),
  )
  await h.start()
  await h.flush()
  const title = h.questions[0]
  expect(title).toContain("https://omo.dev/terms")
  expect(title).toContain("https://omo.dev/privacy")
  expect(title).not.toContain("/foo")
})

test.each<[string, number, readonly string[], Keys, number]>([
  ["a Down 0.1 s after the first paint does not move the choice", 100, [], ["\x1b[B", "\r"], 0],
  [
    "a steady Down every 150 ms across the opening, then Enter, sends only the GET",
    150,
    ["\x1b[B", "\x1b[B"],
    ["\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r"],
    0,
  ],
  ["Down, a pause of more than 0.4 s, Down again, then Enter accepts", 150, [], ["\x1b[B", 450, "\x1b[B", "\r"], 1],
  ["an Enter 3 ms after Down does not accept, and the question stays open", 3, [], [450, "\x1b[B", "\r", "\x1b"], 0],
  ["a deliberate Enter still accepts after one that came too fast", 3, [], [450, "\x1b[B", "\r", 200, "\r"], 1],
])("%s", async (_name, gap, early, keys, puts) => {
  // given keys that arrive `gap` ms apart, some of them before the question is painted
  const h = await harness((req) => Response.json(req.method === "GET" ? terms : accepted), { gap, early })
  // when
  await h.start(keys)
  await h.flush()
  // then
  expect(h.calls.filter((call) => call.method === "PUT")).toHaveLength(puts)
  expect(h.closed).toHaveLength(1)
})

test("the question waits while a selector holds the keyboard, and keeps it open", async () => {
  // given a host selector that has the keyboard
  const { Editor } = await import("@earendil-works/pi-tui")
  const composer = Object.create(Editor.prototype) as object
  const selector = {}
  let focused: object = selector
  let asks = 0
  const askedAgain = Promise.withResolvers<undefined>()
  const h = await harness(undefined, {
    focus: () => {
      if (++asks === 2) askedAgain.resolve(undefined)
      return focused
    },
  })
  // when the check returns while the selector is open, and the question looks again
  await h.start(accept)
  const work = h.flush()
  await askedAgain.promise
  // then nothing is shown until the composer has the keyboard again
  expect(h.questions).toHaveLength(0)
  focused = composer
  await work
  expect(h.questions).toHaveLength(1)
})

test("a switch while a selector holds the keyboard keeps the draft typed since", async () => {
  // given the question waiting behind a selector
  const asked = Promise.withResolvers<undefined>()
  const h = await harness(undefined, {
    focus: () => {
      asked.resolve(undefined)
      return {}
    },
  })
  await h.start(accept)
  const work = h.flush()
  await asked.promise
  h.editor.text = "draft"
  // when
  await h.pi.dispatch("session_before_switch", { reason: "resume" })
  await work
  // then
  expect(h.editor.text).toBe("draft")
  expect(h.questions).toHaveLength(0)
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
})

test("Down and Enter in one read through the real terminal input keep Later", async () => {
  // given the real pi-tui TUI and its stdin buffer, with the question focused and painted
  const { StdinBuffer, TUI } = await import("@earendil-works/pi-tui")
  let onInput: ((data: string) => void) | undefined
  const base = {
    start(handler: (data: string) => void) {
      onInput = handler
    },
    write() {},
    columns: 80,
    rows: 24,
    kittyProtocolActive: false,
    async drainInput() {},
  }
  const terminal = new Proxy(base, {
    get: (target, key) => (key in target ? Reflect.get(target, key) : () => undefined),
  })
  const tui = new TUI(terminal as unknown as ConstructorParameters<typeof TUI>[0])
  const h = await harness((req) => Response.json(req.method === "GET" ? terms : accepted), { gap: 0 })
  await h.start(async () => {
    const component = await h.mounted
    const painted = Promise.withResolvers<undefined>()
    const shown = {
      render: (width: number) => {
        painted.resolve(undefined)
        return component.render(width)
      },
      handleInput: component.handleInput,
      invalidate() {},
    }
    tui.addChild(shown)
    tui.setFocus(shown)
    tui.start()
    await painted.promise
    h.clock.now += 1_000
    const buffer = new StdinBuffer({})
    buffer.on("data", (sequence: string) => onInput?.(sequence))
    // when
    buffer.process("\x1b[B\r")
    return []
  })
  await h.flush()
  tui.stop()
  // then
  expect(h.calls.map((call) => call.method)).toEqual(["GET"])
  expect(h.closed).toHaveLength(1)
})

test("an Accept is sent even when the session switches while it is on its way", async () => {
  // given
  const h = await harness(async (req) => {
    if (req.method === "GET") return Response.json(terms)
    await h.pi.dispatch("session_before_switch", { reason: "new" })
    return Response.json(accepted)
  })
  // when
  await h.start(accept)
  await h.flush()
  // then
  expect(h.calls.map((call) => call.body || call.method)).toEqual([
    "GET",
    JSON.stringify({ version: terms.currentVersion }),
  ])
})

test("the summary is shown as the service sends it, cleaned and bounded", async () => {
  // given
  const h = await harness(() =>
    Response.json({
      ...terms,
      summary: `First\x1b[2J line.\n\u202eSecond line. ${"x".repeat(600)}`,
    }),
  )
  // when
  await h.start()
  await h.flush()
  // then
  const shown = h.questions[0] ?? ""
  expect(shown).toContain("First line.")
  expect(shown).toContain("Second line.")
  expect(shown).not.toMatch(/[\p{C}&&[^\n]]/v)
  expect(shown).not.toContain("x".repeat(420))
})

test("a reply without an email names the account generically", async () => {
  const { accountEmail: _, ...anonymous } = terms
  const h = await harness(() => Response.json(anonymous))
  await h.start()
  await h.flush()
  expect(h.questions[0]).toContain("Accept for this account on all devices?")
})
