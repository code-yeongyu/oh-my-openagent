import { expect, test } from "bun:test"
import {
  admitAgreement,
  DEFAULT_AGREEMENTS_POLICY as policy,
  decideCommand,
  decode,
  factsRecordsHash,
  line,
  parseAgreementProposalsJsonl,
  parseLog,
  proposedId,
  previewAgreementRecords,
  projectAgreements,
  type FactsPayload,
  type Op,
} from "@oh-my-opencode/memory-core"
import { checkAgreements } from "./facts-agreement-check"

const date = "2026-12-01"
const source = { sessionId: "s", messageId: "m" }
type Rule = [string, string, ("project" | "global")?, string?]
type Change = {
  action: string
  target?: number | string
  conflict?: number
  text?: string
  about?: string
  applies?: string
  except?: string[]
  until?: string
  once?: boolean
}
type Example = [string, Rule[], Change[], Rule[], number, string?]
const examples: Example[] = [
  [
    "Always sign and tag releases.",
    [],
    [
      { action: "new", text: "Sign", about: "releases", applies: "global" },
      { action: "new", text: "Tag", about: "releases", applies: "global" },
    ],
    [
      ["Sign", "releases", "global"],
      ["Tag", "releases", "global"],
    ],
    2,
  ],
  [
    "Sign and tag releases in this project only.",
    [
      ["Sign", "releases", "global"],
      ["Tag", "releases", "global"],
    ],
    [
      { target: 0, action: "new", text: "Sign", about: "releases", applies: "project" },
      { target: 1, action: "new", text: "Tag", about: "releases", applies: "project" },
    ],
    [
      ["Sign", "releases", "project"],
      ["Tag", "releases", "project"],
    ],
    2,
  ],
  [
    "Label reports and drafts everywhere.",
    [
      ["Label", "reports", "project"],
      ["Label", "drafts", "project"],
    ],
    [
      { target: 0, action: "new", text: "Label", about: "reports", applies: "global" },
      { target: 1, action: "new", text: "Label", about: "drafts", applies: "global" },
    ],
    [
      ["Label", "reports", "global"],
      ["Label", "drafts", "global"],
    ],
    2,
  ],
  [
    "Please label both reports and drafts from now on.",
    [],
    [
      { action: "new", text: "Label", about: "reports", applies: "global" },
      { action: "new", text: "Label", about: "drafts", applies: "global" },
    ],
    [
      ["Label", "reports", "global"],
      ["Label", "drafts", "global"],
    ],
    2,
  ],
  [
    "Always archive reports.· Archive the reports every time.",
    [],
    [
      { action: "new", text: "Archive", about: "reports", applies: "global" },
      { action: "new", text: "Archive", about: "reports", applies: "global" },
    ],
    [["Archive", "reports", "global"]],
    2,
  ],
  [
    "Keep signing releases.· Yes, always sign them.",
    [["Sign", "releases", "global"]],
    [
      { target: 0, action: "restate" },
      { target: 0, action: "restate" },
    ],
    [["Sign", "releases", "global"]],
    2,
  ],
  [
    "Label drafts too.· And invoices.",
    [["Label", "reports", "global"]],
    [
      { target: 0, action: "extend", about: "drafts" },
      { target: 0, action: "extend", about: "invoices" },
    ],
    [["Label", "reports, drafts, invoices", "global"]],
    2,
  ],
  [
    "Keep labeling reports.· Also label drafts.",
    [["Label", "reports", "global"]],
    [
      { target: 0, action: "extend", about: "reports" },
      { target: 0, action: "extend", about: "drafts" },
    ],
    [["Label", "reports, drafts", "global"]],
    1,
  ],
  [
    "Apply that to mail and tickets as well.",
    [["Sort", "reports", "global"]],
    [
      { target: 0, action: "extend", about: "mail" },
      { target: 0, action: "extend", about: "tickets" },
    ],
    [["Sort", "reports, mail, tickets", "global"]],
    1,
  ],
  [
    "From now on sign releases except previews.",
    [],
    [{ action: "new", text: "Sign", about: "releases", applies: "global", except: ["previews"] }],
    [["Sign", "releases", "global", "previews"]],
    1,
  ],
  [
    "Sort mail instead of labeling it from now on.",
    [["Label", "mail", "global"]],
    [{ target: 0, action: "new", text: "Sort", about: "mail", applies: "global" }],
    [["Sort", "mail", "global"]],
    1,
  ],
  [
    "No longer archive reports.",
    [["Archive", "reports", "global"]],
    [{ target: 0, action: "propose-retire" }],
    [["Archive", "reports", "global"]],
    1,
    "propose",
  ],
  [
    "Sign releases in every project.· Actually, keep that here only.",
    [["Sign", "releases", "project"]],
    [
      { target: 0, action: "new", text: "Sign", about: "releases", applies: "global" },
      { target: 0, action: "restate" },
    ],
    [["Sign", "releases", "project"]],
    0,
    "contradiction",
  ],
  [
    "Always file reports.· Sorry, sort reports instead.",
    [["Archive", "reports", "global"]],
    [
      { target: 0, action: "new", text: "File", about: "reports", applies: "global" },
      { target: 0, action: "new", text: "Sort", about: "reports", applies: "global" },
    ],
    [["Archive", "reports", "global"]],
    0,
    "contradiction",
  ],
  [
    "Always sign releases.· Tag this one too, just today.",
    [],
    [
      { action: "new", text: "Sign", about: "releases", applies: "global" },
      { action: "new", text: "Tag", about: "releases", applies: "global", once: true },
    ],
    [["Sign", "releases", "global"]],
    1,
  ],
  [
    "Always archive reports and label mail.",
    [],
    [
      { action: "new", text: "Archive", about: "reports", applies: "global" },
      { action: "new", text: "Label", about: "mail", applies: "global" },
    ],
    [
      ["Archive", "reports", "global"],
      ["Label", "mail", "global"],
    ],
    2,
  ],
  [
    "Always file reports, except drafts.· Do keep sorting mail.",
    [
      ["Archive", "reports", "global"],
      ["Sort", "mail", "global"],
    ],
    [
      { target: 0, action: "new", text: "File", about: "reports", applies: "global", except: ["drafts"] },
      { target: 1, action: "restate" },
    ],
    [
      ["File", "reports", "global", "drafts"],
      ["Sort", "mail", "global"],
    ],
    2,
  ],
  [
    "Continue to label reports.· Sort mail only here.",
    [
      ["Label", "reports", "global"],
      ["Sort", "mail", "global"],
    ],
    [
      { target: 0, action: "restate" },
      { target: 1, action: "new", text: "Sort", about: "mail", applies: "project" },
    ],
    [
      ["Label", "reports", "global"],
      ["Sort", "mail", "project"],
    ],
    2,
  ],
  [
    "Please sign releases in this project only.· Same for tags.",
    [
      ["Sign", "releases", "global"],
      ["Sign", "tags", "global"],
    ],
    [
      { target: 0, action: "new", text: "Sign", about: "releases", applies: "project" },
      { target: 1, action: "new", text: "Sign", about: "tags", applies: "project" },
    ],
    [
      ["Sign", "releases", "project"],
      ["Sign", "tags", "project"],
    ],
    2,
  ],
  [
    "Label drafts too.· And mail.· And tickets, please.",
    [["Label", "reports", "global"]],
    [
      { target: 0, action: "extend", about: "drafts" },
      { target: 0, action: "extend", about: "mail" },
      { target: 0, action: "extend", about: "tickets" },
    ],
    [["Label", "reports, drafts, mail, tickets", "global"]],
    3,
  ],
  [
    "앞으로 릴리스에는 항상 서명하고 태그도 달아 줘.",
    [],
    [
      { action: "new", text: "서명", about: "릴리스", applies: "global" },
      { action: "new", text: "태그", about: "릴리스", applies: "global" },
    ],
    [
      ["서명", "릴리스", "global"],
      ["태그", "릴리스", "global"],
    ],
    2,
  ],
  [
    "릴리스 서명이랑 태그는 이 프로젝트에서만 해 줘.",
    [
      ["서명", "릴리스", "global"],
      ["태그", "릴리스", "global"],
    ],
    [
      { target: 0, action: "new", text: "서명", about: "릴리스", applies: "project" },
      { target: 1, action: "new", text: "태그", about: "릴리스", applies: "project" },
    ],
    [
      ["서명", "릴리스", "project"],
      ["태그", "릴리스", "project"],
    ],
    2,
  ],
  [
    "보고서와 초안에 라벨 붙이는 건 모든 프로젝트에서 해 줘.",
    [
      ["라벨", "보고서", "project"],
      ["라벨", "초안", "project"],
    ],
    [
      { target: 0, action: "new", text: "라벨", about: "보고서", applies: "global" },
      { target: 1, action: "new", text: "라벨", about: "초안", applies: "global" },
    ],
    [
      ["라벨", "보고서", "global"],
      ["라벨", "초안", "global"],
    ],
    2,
  ],
  [
    "이제부터 보고서랑 초안 둘 다 분류해 줘.",
    [],
    [
      { action: "new", text: "분류", about: "보고서", applies: "global" },
      { action: "new", text: "분류", about: "초안", applies: "global" },
    ],
    [
      ["분류", "보고서", "global"],
      ["분류", "초안", "global"],
    ],
    2,
  ],
  [
    "보고서는 꼭 보관해.· 매번 보관해 달라는 얘기야.",
    [],
    [
      { action: "new", text: "보관", about: "보고서", applies: "global" },
      { action: "new", text: "보관", about: "보고서", applies: "global" },
    ],
    [["보관", "보고서", "global"]],
    2,
  ],
  [
    "커밋에 계속 서명해 줘.· 응, 매번 서명해.",
    [["서명", "커밋", "global"]],
    [
      { target: 0, action: "restate" },
      { target: 0, action: "restate" },
    ],
    [["서명", "커밋", "global"]],
    2,
  ],
  [
    "초안에도 똑같이 해 줘.· 영수증에도 부탁해.",
    [["라벨", "보고서", "global"]],
    [
      { target: 0, action: "extend", about: "초안" },
      { target: 0, action: "extend", about: "영수증" },
    ],
    [["라벨", "보고서, 초안, 영수증", "global"]],
    2,
  ],
  [
    "보고서는 계속 분류해.· 메일도 분류하고.",
    [["분류", "보고서", "global"]],
    [
      { target: 0, action: "extend", about: "보고서" },
      { target: 0, action: "extend", about: "메일" },
    ],
    [["분류", "보고서, 메일", "global"]],
    1,
  ],
  [
    "앞으로 메일이랑 알림에도 적용해 줘.",
    [["분류", "보고서", "global"]],
    [
      { target: 0, action: "extend", about: "메일" },
      { target: 0, action: "extend", about: "알림" },
    ],
    [["분류", "보고서, 메일, 알림", "global"]],
    1,
  ],
  [
    "임시본만 빼고 보고서는 항상 보관해 줘.",
    [],
    [{ action: "new", text: "보관", about: "보고서", applies: "global", except: ["임시본"] }],
    [["보관", "보고서", "global", "임시본"]],
    1,
  ],
  [
    "메일은 앞으로 보관 대신 분류해 줘.",
    [["보관", "메일", "global"]],
    [{ target: 0, action: "new", text: "분류", about: "메일", applies: "global" }],
    [["분류", "메일", "global"]],
    1,
  ],
  [
    "이제 초안에 라벨 안 붙여도 돼.",
    [["라벨", "초안", "global"]],
    [{ target: 0, action: "propose-retire" }],
    [["라벨", "초안", "global"]],
    1,
    "propose",
  ],
  [
    "모든 프로젝트에서 커밋에 서명해.· 아니, 여기서만 해.",
    [["서명", "커밋", "project"]],
    [
      { target: 0, action: "new", text: "서명", about: "커밋", applies: "global" },
      { target: 0, action: "restate" },
    ],
    [["서명", "커밋", "project"]],
    0,
    "contradiction",
  ],
  [
    "보고서는 이제 분류해.· 아, 그게 아니라 압축해 줘.",
    [["보관", "보고서", "global"]],
    [
      { target: 0, action: "new", text: "분류", about: "보고서", applies: "global" },
      { target: 0, action: "new", text: "압축", about: "보고서", applies: "global" },
    ],
    [["보관", "보고서", "global"]],
    0,
    "contradiction",
  ],
  [
    "메일은 늘 분류해 줘.· 오늘만 메일을 보관해 줘.",
    [],
    [
      { action: "new", text: "분류", about: "메일", applies: "global" },
      { action: "new", text: "보관", about: "메일", applies: "global", once: true },
    ],
    [["분류", "메일", "global"]],
    1,
  ],
  [
    "매번 보고서는 보관하고 메일은 분류해 줘.",
    [],
    [
      { action: "new", text: "보관", about: "보고서", applies: "global" },
      { action: "new", text: "분류", about: "메일", applies: "global" },
    ],
    [
      ["보관", "보고서", "global"],
      ["분류", "메일", "global"],
    ],
    2,
  ],
  [
    "앞으로 초안 외에는 보고서를 분류해.· 메일은 계속 보관해 줘.",
    [
      ["보관", "보고서", "global"],
      ["보관", "메일", "global"],
    ],
    [
      { target: 0, action: "new", text: "분류", about: "보고서", applies: "global", except: ["초안"] },
      { target: 1, action: "restate" },
    ],
    [
      ["분류", "보고서", "global", "초안"],
      ["보관", "메일", "global"],
    ],
    2,
  ],
  [
    "초안 라벨은 계속 붙여 줘.· 메일 분류는 여기서만 해.",
    [
      ["라벨", "초안", "global"],
      ["분류", "메일", "global"],
    ],
    [
      { target: 0, action: "restate" },
      { target: 1, action: "new", text: "분류", about: "메일", applies: "project" },
    ],
    [
      ["라벨", "초안", "global"],
      ["분류", "메일", "project"],
    ],
    2,
  ],
  [
    "릴리스 서명은 이 프로젝트에서만 부탁해.· 커밋 서명도 여기서만.",
    [
      ["서명", "릴리스", "global"],
      ["서명", "커밋", "global"],
    ],
    [
      { target: 0, action: "new", text: "서명", about: "릴리스", applies: "project" },
      { target: 1, action: "new", text: "서명", about: "커밋", applies: "project" },
    ],
    [
      ["서명", "릴리스", "project"],
      ["서명", "커밋", "project"],
    ],
    2,
  ],
  [
    "초안에도 적용해 줘.· 메일에도.· 참, 알림도 포함해 줘.",
    [["라벨", "보고서", "global"]],
    [
      { target: 0, action: "extend", about: "초안" },
      { target: 0, action: "extend", about: "메일" },
      { target: 0, action: "extend", about: "알림" },
    ],
    [["라벨", "보고서, 초안, 메일, 알림", "global"]],
    3,
  ],
]
function permutations<T>(items: T[]): T[][] {
  return items.length < 2
    ? [items]
    : items.flatMap((x, i) => permutations(items.filter((_, j) => j !== i)).map((t) => [x, ...t]))
}

function prepare(
  message: string,
  prior: Rule[],
  options: {
    unknown?: boolean
    later?: string
    unchecked?: boolean
    inactive?: "retired" | "evicted" | "replaced"
    atWrite?: boolean
    copy?: boolean
  } = {},
) {
  const ops: Op[] = []
  const ids = prior.map(([text, about, applies], i) => {
    const quote = text + " " + about
    const a = admitAgreement(
      { action: "new", text, about, applies, quote, date, source: { ...source, messageId: String(i) } },
      { ops, policy, evidence: () => ({ origin: "person", sentAt: date + "T08:00:00Z", text: quote }) },
    )
    if (!a.id) throw Error("Missing rule")
    ops.push(...a.ops)
    return a.id
  })
  const sent = date + "T09:00:00Z"
  let payload: FactsPayload = {
    version: 1,
    identity: "demo",
    today: date,
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    entries: [
      {
        version: 1,
        identity: "demo",
        sessionId: "s",
        conversationId: "s",
        enqueuedAt: sent,
        range: { start_message_id: "m", end_message_id: "m", start_line: 0, end_snapshot_line: 1 },
        entries: [
          {
            kind: "user",
            origin: options.unknown ? "unknown" : "person",
            source_message_id: "m",
            source_line_id: "m",
            text: message,
            sent_at: sent,
            captured_at: sent,
          },
        ],
      },
    ],
  }
  const entry = payload.entries[0]
  const row = entry?.entries[0]
  if (options.later && entry && row?.kind === "user")
    payload = {
      ...payload,
      entries: [
        entry,
        {
          ...entry,
          sessionId: "other",
          conversationId: "other",
          entries: [{ ...row, text: options.later, sent_at: date + "T09:00:05Z" }],
        },
      ],
    }
  const saved = [...ops]
  if (options.inactive) {
    const creation = ops.find((o) => o.op === "new")
    if (creation?.op !== "new") throw Error("Missing original rule")
    const { id } = creation,
      t = Date.parse(sent) - 5000
    const retire = decideCommand(saved, { op: "retire", id }, t).ops
    if (options.inactive === "evicted") saved.push({ op: "evict", id, t, keys: [] })
    else if (options.inactive === "replaced") {
      const to = "aaaa000002"
      saved.push(
        { ...creation, id: to, text: 'Tag [about "releases"]', t, key: JSON.stringify(["tag", t]) },
        ...retire.map((o) => ({ ...o, to })),
      )
    } else saved.push(...retire)
    if (options.copy) saved.push({ ...creation, id: "bbbb000003", key: JSON.stringify(["other", creation.t]) })
  }
  const before = { picture: "", log: saved.map((o) => line(o) + "\n").join("") }
  return async (calls: (Change & { quote: string })[], answer = "yes") => {
    const raw = calls
      .map(({ target, conflict, once: _once, ...p }) => {
        const id = typeof target === "number" ? ids[target] : target
        return JSON.stringify({
          ...p,
          date,
          source: options.later?.includes(p.quote) ? { ...source, sessionId: "other" } : source,
          ...(p.action === "new" ? { replaces: id } : { id }),
          conflicts_with: conflict === undefined ? undefined : ids[conflict],
          reason: p.action === "propose-retire" ? p.quote : undefined,
        })
      })
      .join("\n")
    let asked = 0
    const { checks } = options.unchecked
      ? { checks: undefined }
      : await checkAgreements(
          raw,
          payload,
          { ops: options.atWrite ? ops : saved, policy, picture: undefined },
          async (prompt) => {
            asked++
            const { proposal: p } = JSON.parse(prompt)
            const once = calls.some((c) => c.once && c.quote === p.quote && c.text === p.text)
            return JSON.stringify({
              holds_again: once
                ? "no"
                : (p.quotes ?? [p.quote]).some((quote: string) => message.startsWith(quote))
                  ? answer
                  : "yes",
              words: p.quote,
              matter: p.quote,
              changes_scope: "yes",
            })
          },
        )
    const records = parseAgreementProposalsJsonl(raw, payload, () => {
      throw Error("Bad input")
    }).flatMap((r) => {
      if (!checks) return [r]
      const check = checks[factsRecordsHash([], [r])]
      return check ? [{ ...r, check }] : []
    })
    const result = previewAgreementRecords(before, records, policy)
    const log = result.images?.log ?? before.log
    const { rows } = projectAgreements(parseLog(log).ops, { threshold: 3 })
    const changes = parseLog(log.slice(before.log.length)).ops
    return {
      rules: rows
        .map((r) => {
          const { text, about, except } = decode(r.text)
          return [text, about, r.scope, ...(except ?? [])]
        })
        .sort(),
      changes,
      asked,
      events: result.events,
    }
  }
}

// A dot between excerpts marks the quote boundary. Without it both calls cite the whole sentence.
test.each(examples)("%s", async (message, prior, changes, expected, count, event) => {
  const quotes = message.split("·")
  const run = prepare(quotes.join(""), prior)
  const calls = changes.map((c, i) => ({ ...c, quote: (quotes[i] ?? message).trim() }))
  for (const order of permutations(calls)) {
    const out = await run(order)
    expect(out.rules).toEqual([...expected].sort())
    expect(out.events.map((e) => e.kind)).toEqual(event === "contradiction" ? [event] : [])
    expect(out.changes.filter((o) => o.op === "source")).toHaveLength(count)
    if (event === "propose") expect(out.changes.some((o) => o.op === "propose")).toBe(true)
    if (event === "contradiction") expect(out.changes).toEqual([])
  }
})

// The generated pairs start with Archive for reports. A statement can only add mail,
// change the verb or restate the original. Compare their requested rules directly.
function commonRule(pair: (Change & { quote: string })[], scope: string) {
  const wanted = pair.map((c) => ({
    text: c.text ?? "Archive",
    areas: c.action === "extend" ? ["reports", c.about] : (c.about ?? "reports").split(", "),
  }))
  const rule = wanted.find((r) =>
    wanted.every((w) => w.text === r.text && w.areas.every((name) => r.areas.includes(name))),
  )
  if (rule) return [rule.text, [...new Set(rule.areas)].join(", "), scope]
}

test.each(
  (["project", "global"] as const).flatMap((scope) =>
    ["yes", "no", "unsure"].map((answer) => [scope, answer] as const),
  ),
)("all pairs of two verbs, subjects and places with a %s rule and %s at the first place", async (scope, answer) => {
  const places = ["Always archive reports.", "Always sort mail."]
  const run = prepare(places.join(" "), [["Archive", "reports", scope]])
  const choices = places.flatMap((quote) => [
    ...["Archive", "Sort", "Never archive"].flatMap((text) =>
      ["reports", "reports, mail"].map((about) => ({ action: "new", text, about, quote, applies: scope })),
    ),
    { action: "extend", target: 0, about: "reports", quote },
    { action: "extend", target: 0, about: "mail", quote },
    { action: "restate", target: 0, quote },
  ])
  const solo = await Promise.all(choices.map((c) => run([c], answer)))
  for (const [i, a] of choices.entries())
    for (const [j, b] of choices.entries()) {
      if (j <= i) continue
      const forward = await run([a, b], answer)
      expect(await run([b, a], answer)).toEqual(forward)
      expect(forward.rules.every(([, , applies]) => applies === scope)).toBe(true)
      if (answer === "yes" && a.quote !== b.quote) {
        const expected = commonRule([a, b], scope)
        if (expected) {
          expect(forward.events).toEqual([])
          expect(forward.rules).toContainEqual(expected)
        }
      }
      for (const op of forward.changes)
        if (op.op === "source") {
          expect(
            [i, j].some((k) =>
              solo[k]?.changes.some((o) => o.op === "source" && o.quote === op.quote && o.id === op.id),
            ),
          ).toBe(true)
        }
    }
})

test("a renewal of the destination cannot stand in for retiring the previous rule", async () => {
  const rule = { action: "new", text: "Archive", about: "reports", applies: "project" }
  const calls = [
    { ...rule, conflict: 1, quote: "Always archive reports." },
    { ...rule, target: 1, quote: "Archive reports instead of sorting them." },
  ]
  const prior: Rule[] = [
    ["Archive", "reports", "project"],
    ["Sort", "reports", "project"],
  ]
  const run = prepare(calls.map((c) => c.quote).join(" "), prior)
  for (const pair of permutations(calls)) {
    const result = await run(pair)
    expect(result.events).toEqual([])
    expect(result.rules).toEqual([prior[0]])
    expect(result.asked).toBe(1)
  }
})

test("covering the same areas cannot substitute for changing a different rule", async () => {
  const calls = [
    { action: "extend", target: 0, about: "archives", quote: "Always label archives too." },
    {
      action: "new",
      target: 1,
      text: "Label",
      about: "mail",
      applies: "project",
      quote: "Label mail instead of sorting it.",
    },
  ] as const
  const prior: Rule[] = [
    ["Label", "mail", "project"],
    ["Sort", "mail", "project"],
  ]
  const run = prepare(calls.map((c) => c.quote).join(" "), prior)
  for (const pair of permutations([...calls])) {
    const result = await run(pair)
    expect(result.events.map((e) => e.kind)).toEqual(["contradiction"])
    expect(result.changes).toEqual([])
    expect(result.rules).toEqual(prior)
  }
})

test("two equal extensions keep the spelling and both sources of a single extension", async () => {
  const quotes = ["Also archive reports and mail.", "Yes, include reports and mail."]
  const run = prepare(quotes.join(" "), [["Archive", "reports", "global"]])
  const calls = quotes.map((quote) => ({ action: "extend", target: 0, about: "reports and mail", quote }))
  const alone = await run(calls.slice(0, 1))
  for (const order of permutations(calls)) {
    const together = await run(order)
    expect(together.rules).toEqual(alone.rules)
    expect(together.changes.flatMap((o) => (o.op === "source" ? [o.quote] : []))).toEqual(quotes)
  }
})

test.each(["project", "global"] as const)(
  "a joined %s extension and a third proposal for its successor",
  async (scope) => {
    const quotes = ["Also archive drafts.", "Also archive mail.", "Archive reports, drafts, mail."] as const
    const run = prepare(quotes.join(" "), [["Archive", "reports", scope]])
    for (const applies of ["project", "global"] as const)
      for (const target of [undefined, 0]) {
        const calls = [
          { action: "extend", target: 0, about: "drafts", quote: quotes[0] },
          { action: "extend", target: 0, about: "mail", quote: quotes[1] },
          { action: "new", target, text: "Archive", about: "reports, drafts, mail", applies, quote: quotes[2] },
        ]
        for (const order of permutations(calls)) {
          const out = await run(order)
          if (applies === scope) {
            expect(out.events).toEqual([])
            expect(out.rules).toEqual([["Archive", "reports, drafts, mail", scope]])
            expect(out.changes.flatMap((o) => (o.op === "source" ? [o.quote] : []))).toEqual([...quotes])
          } else {
            expect(out.events.map((e) => e.kind)).toEqual(["contradiction"])
            expect(out.changes).toEqual([])
          }
        }
      }
  },
)

test("one statement that also restates the joined rule produces no contradiction", async () => {
  const quote = "Always label reports, drafts and mail."
  const prior: Rule[] = [
    ["Label", "reports", "project"],
    ["Label", "reports, drafts, mail", "project"],
  ]
  const run = prepare(quote, prior)
  for (const order of permutations([
    { action: "extend", target: 0, about: "drafts", quote },
    { action: "extend", target: 0, about: "mail", quote },
    { action: "restate", target: 1, quote },
  ])) {
    const out = await run(order)
    expect(out.events).toEqual([])
    expect(out.rules).toEqual([...prior].sort())
    expect(out.changes.filter((o) => o.op === "again")).toHaveLength(1)
  }
})

test("different send times for the same raw id require separate confirmations", async () => {
  const quote = "Always label drafts."
  const run = prepare(quote, [["Label", "reports", "project"]], { later: "One job for today only. Label mail." })
  for (const order of permutations([
    { action: "extend", target: 0, about: "drafts", quote },
    { action: "extend", target: 0, about: "mail", quote: "Label mail.", once: true },
  ])) {
    const out = await run(order)
    expect(out.rules).toEqual([["Label", "reports, drafts", "project"]])
    expect(out.changes.flatMap((o) => (o.op === "source" ? [o.quote] : []))).toEqual([quote])
  }
})

test("unknown authors leave questions without a notice addressed to the person", async () => {
  const run = prepare("Always sort reports. Instead, file reports.", [["Label", "reports", "project"]], {
    unknown: true,
  })
  for (const order of permutations(
    ["Sort", "File"].map((text, i) => ({
      action: "new",
      target: 0,
      text,
      about: "reports",
      applies: "project",
      quote: i ? "Instead, file reports." : "Always sort reports.",
    })),
  )) {
    const out = await run(order)
    expect(out.events).toEqual([])
    expect(out.changes.filter((o) => o.op === "refuse" && o.why === "unknown_speaker")).toHaveLength(2)
  }
})

test.each(["project", "global"] as const)("a saved proposal without confirmation keeps the %s scope", async (scope) => {
  const quote = "Always label reports."
  const run = prepare(quote, [["Label", "reports", scope]], { unchecked: true })
  const out = await run([
    {
      action: "new",
      target: 0,
      text: "Label",
      about: "reports",
      applies: scope === "global" ? "project" : "global",
      quote,
    },
  ])
  expect(out.rules).toEqual([["Label", "reports", scope]])
})

test.each(["retired", "evicted"] as const)("a %s rule needs confirmation before it returns", async (inactive) => {
  const quote = "Always sign releases."
  const rule: Rule = ["Sign", "releases", "project"]
  const run = prepare(quote, [rule], { inactive })
  const call = { action: "new", text: "Sign", about: "releases", applies: "project", quote }
  for (const proposal of [call, { action: "restate", target: 0, quote }]) {
    expect((await run([proposal], "no")).rules).toEqual([])
    const accepted = await run([proposal])
    expect(accepted.asked).toBe(1)
    expect(accepted.rules).toEqual([rule])
    const late = await prepare(quote, [rule], { inactive, atWrite: true })([proposal])
    expect(late.asked).toBe(0)
    expect(late.changes).toEqual([])
    const unchecked = await prepare(quote, [rule], { inactive, unchecked: true })([proposal])
    expect(unchecked.changes).toEqual([])
  }
})

test.each(["retired", "evicted", "active"] as const)(
  "one task cannot revive or widen a rule in state %s",
  async (inactive) => {
    const quote = "Sign releases just this once."
    const run = prepare(quote, [["Sign", "releases", "project"]], {
      inactive: inactive === "active" ? undefined : inactive,
    })
    const out = await run([
      {
        action: "new",
        text: "Sign",
        about: "releases",
        applies: inactive === "active" ? "global" : "project",
        target: inactive === "active" ? 0 : undefined,
        until: "task",
        quote,
      },
    ])
    expect(out.changes).toEqual([])
  },
)

test("a live copy cannot bring back the id that already has a successor", async () => {
  const quote = "Always sign releases."
  const run = prepare(quote, [["Sign", "releases", "project"]], { inactive: "replaced", copy: true })
  const out = await run([{ action: "new", text: "Sign", about: "releases", applies: "project", quote }])
  expect(out.changes.map((o) => o.op)).toEqual(["refuse"])
})

test.each(["global", "project"] as const)(
  "confirmation in another scope cannot restore a retired %s rule",
  async (scope) => {
    // given
    const applies = scope === "global" ? "project" : "global"
    const quote =
      applies === "project" ? "In this project only, always label reports." : "Always label reports everywhere."
    const run = prepare(quote, [["Label", "reports", scope]], { inactive: "retired" })
    // when
    const out = await run([{ action: "new", text: "Label", about: "reports", applies, quote }])
    // then
    expect(out.rules).toEqual([])
    expect(out.changes.map((op) => op.op)).toEqual(["refuse"])
  },
)

test.each(["new", "replace", "extend"] as const)(
  "a partial list submitted by %s agrees with the whole rule without renewing it",
  async (action) => {
    // given
    const prior: Rule = ["Label", "reports, drafts", "project"]
    const whole = { action: "restate", target: 0, quote: "Keep labeling reports and drafts." }
    const part = {
      ...(action === "extend"
        ? { action, target: 0 }
        : { action: "new", text: "Label", applies: "project", target: action === "replace" ? 0 : undefined }),
      about: "drafts",
      quote: "That includes drafts too.",
    }
    const run = prepare(whole.quote + " " + part.quote, [prior])
    // when
    const alone = await run([part])
    // then
    expect(alone.changes).toEqual([])
    for (const order of permutations([whole, part])) {
      const together = await run(order)
      expect(together.events).toEqual([])
      expect(together.rules).toEqual([prior])
      expect(together.changes.flatMap((op) => (op.op === "source" ? [op.quote] : []))).toEqual([whole.quote])
    }
  },
)

test("a whole list in another order renews the same rule", async () => {
  // given
  const prior: Rule = ["Label", "reports, mail, drafts", "project"]
  const quote = "Keep labeling drafts, reports and mail."
  const run = prepare(quote, [prior])
  // when
  const out = await run([
    { action: "new", target: 0, text: "Label", applies: "project", about: "drafts, reports and mail", quote },
  ])
  // then
  expect(out.rules).toEqual([prior])
  expect(out.changes.filter((op) => op.op === "again")).toHaveLength(1)
})

test.each(["Label", "Label."])(
  "one new instruction repeated as %s in reverse area order gets one check and both citations",
  async (text) => {
    // given
    const first = {
      action: "new",
      text: "Label",
      applies: "project",
      quote: "Always label reports and drafts.",
      about: "reports and drafts",
    }
    const second = { ...first, text, quote: "To repeat, always label drafts and reports.", about: "drafts and reports" }
    const run = prepare(first.quote + " " + second.quote, [])
    // when
    for (const order of permutations([first, second])) {
      const out = await run(order)
      // then
      expect(out.events).toEqual([])
      expect(out.asked).toBe(1)
      expect(out.rules).toEqual([["Label", first.about, "project"]])
      expect(out.changes.flatMap((o) => (o.op === "source" ? [o.quote] : []))).toEqual([first.quote, second.quote])
      expect((await run(order, "no")).changes).toEqual([])
    }
  },
)

test("a later message may extend either name of the same new rule", async () => {
  // given
  const first = {
    action: "new",
    text: "Label",
    applies: "project",
    quote: "Always label reports and drafts.",
    about: "reports and drafts",
  } as const
  const second = { ...first, quote: "To repeat, always label drafts and reports.", about: "drafts and reports" }
  const message = first.quote + " " + second.quote
  const later = "Label mail too."
  const run = prepare(message, [], { later })
  for (const call of [second, first]) {
    const target = proposedId({ ...call, date, source }, () => ({
      origin: "person",
      text: message,
      sentAt: date + "T09:00:00Z",
    }))
    if (!target) throw Error("Expected a provisional id")
    // when
    const out = await run([first, second, { action: "extend", target, about: "mail", quote: later }])
    // then
    expect(out.asked).toBe(2)
    expect(out.rules).toEqual([["Label", "reports, drafts, mail", "project"]])
  }
})

test.each(["project", "global"] as const)(
  "one addition and a recap of the %s rule support one successor",
  async (scope) => {
    // given
    const quotes = ["Always archive drafts too.", "In short, always archive drafts and reports."] as const
    const run = prepare(quotes.join(" "), [["Archive", "reports", scope]])
    for (const about of ["drafts and reports", "reports, drafts", "DRAFTS,  REPORTS."])
      for (const order of permutations([
        { action: "extend", target: 0, about: "drafts", quote: quotes[0] },
        { action: "new", text: "Archive", about, applies: scope, quote: quotes[1] },
      ])) {
        // when
        const out = await run(order)
        // then
        expect(out.events).toEqual([])
        expect(out.asked).toBe(1)
        expect(out.rules).toEqual([["Archive", "reports, drafts", scope]])
        expect(out.changes.flatMap((o) => (o.op === "source" ? [o.quote] : []))).toEqual([...quotes])
        const declined = await run(order, "no")
        expect(declined.changes).toEqual([])
        expect(declined.events).toEqual([])
      }
  },
)
