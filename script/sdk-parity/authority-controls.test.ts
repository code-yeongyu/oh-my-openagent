import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  BEHAVIOUR_CHANGES,
  type BehaviourChange,
  AUTH_CHECK_FREE_FIELDS,
  CUSTODY_RESULTS,
  SESSION_RESULTS,
  GATED,
  type MatrixLine,
  PRINCIPAL_MATRIX,
  REFUSALS,
  SOURCE_CODES,
} from "../../packages/omo-senpi/src/components/omo-sdk/contract"
import {
  behaviourChangeProblems,
  type AwaitingOwnerRow,
  documentRowProblems,
  sectionFourRows,
  matrixProblems,
  overlapProblems,
  refusalScenarioProblems,
  inventoryProblems,
} from "./authority-check"
import { CALL_ALIASES, CUSTODY_FIELDS, HELD } from "./authority-expected"
import {
  calls,
  files,
  isTyped,
  json,
  rows,
  securityDesign,
  sliceInputContract,
  sliceRows,
  contractCalls,
  UNRESOLVED_IDS,
} from "./authority-scope"
import { inputProblems } from "./contract-check"
import { TYPED_AHEAD_INPUTS, typedAheadProblems } from "./typed-ahead"
import { custodyResultProblems, gatedProblems, principalInputProblems } from "./custody-check"
import {
  freeFieldMappingProblems,
  loadSnapshot,
  pinnedEngineExportsContract,
  sessionShapeProblems,
} from "./engine-snapshot-check"
import type { ScenarioTableFile, TableScenario } from "./scenario-table"

// Negative controls of slice P1a-s's checks (#14949): each breaks one thing the real tree holds and expects the check to
// name it, so a check that stopped looking would fail here.
const SPLIT = PRINCIPAL_MATRIX.find((line) => line.split !== undefined)
const SHARED = PRINCIPAL_MATRIX.find((line) => line.split === undefined && line.rows.length > 0)
const withLine = (line: MatrixLine): MatrixLine[] => PRINCIPAL_MATRIX.map((l) => (l === SHARED ? line : l))
const matrix = (lines: readonly MatrixLine[]): string =>
  matrixProblems(lines, rows, securityDesign, SOURCE_CODES).join("\n")
const editScenario = (id: string, edit: (scenario: TableScenario) => TableScenario | undefined): ScenarioTableFile[] =>
  files.map((file) => ({
    ...file,
    scenarios: file.scenarios.flatMap((scenario) => {
      if (scenario.id !== id) return [scenario]
      const next = edit(scenario)
      return next === undefined ? [] : [next]
    }),
  }))
const refusal = REFUSALS.find((entry) => entry.change === undefined)
const b4 = REFUSALS.find((entry) => entry.change === "B4")

describe("negative controls of the principal matrix (#14949)", () => {
  test("#given a second plain line on a row that allows what the first refuses #then the check names the pair", () => {
    const unload = PRINCIPAL_MATRIX.find((line) => line.slug === "unload")
    if (unload === undefined) throw new Error("no unload line")
    const rival = {
      ...unload,
      slug: "unload-rival",
      cells: { ...unload.cells, session: { outcome: "allow" as const } },
    }
    expect(overlapProblems([...PRINCIPAL_MATRIX, rival]).join("\n")).toContain(
      "row threads.unload: lines 4.1 unload and 4.1 unload-rival disagree for session",
    )
  })

  test("#given a shared cell split without the document saying so #then the check names it", () => {
    if (SHARED === undefined) throw new Error("no shared line")
    const split = { ...SHARED, cells: { ...SHARED.cells, script: { outcome: "n/a" as const } } }
    expect(matrix(withLine(split))).toContain("person and script differ without a quote")
  })

  test("#given a split quote the security design does not contain #then the check names it", () => {
    if (SPLIT === undefined) throw new Error("no split line")
    const lines = PRINCIPAL_MATRIX.map((line) => (line === SPLIT ? { ...SPLIT, split: "words nobody wrote" } : line))
    expect(matrix(lines)).toContain("the split quote is not in the security design")
  })

  test("#given a split line merged back into one cell #then the check names it", () => {
    if (SPLIT === undefined) throw new Error("no split line")
    const lines = PRINCIPAL_MATRIX.map((line) =>
      line === SPLIT ? { ...SPLIT, cells: { ...SPLIT.cells, script: SPLIT.cells.person } } : line,
    )
    expect(matrix(lines)).toContain("needs no split")
  })

  test("#given a row of section 4 with no line, or a line whose cell is not the document's #then the check names it", () => {
    const dropped = PRINCIPAL_MATRIX.filter((line) => line.capability !== "Unload")
    expect(documentRowProblems(dropped, securityDesign).join("\n")).toContain(
      'section 4.1 row "Unload": no line of the matrix',
    )
    const flipped = PRINCIPAL_MATRIX.map((line) =>
      line.capability === "Unload"
        ? { ...line, cells: { ...line.cells, session: { outcome: "allow" as const } } }
        : line,
    )
    expect(documentRowProblems(flipped, securityDesign).join("\n")).toContain('"Unload": session is not refuse')
  })

  test("#given a refusal entry deleted, a row added to the document, or an A turned R #then the inventory names it", () => {
    const ids = new Set(rows.filter((row) => row.kind === "capability").map((row) => row.id))
    const inventory = (refusals: typeof REFUSALS, document: string): string =>
      inventoryProblems(PRINCIPAL_MATRIX, refusals, document, ids, CALL_ALIASES).join("\n")
    const missing = REFUSALS.filter((entry) => entry.scenario !== "threads.unload/unload-refuses-session")
    expect(inventory(missing, securityDesign)).toContain(
      'row "Unload": threads.unload for session has 0 refusals, the document says 1',
    )
    const added = securityDesign.replace("| Unload |", "| `engine.tips` | A | R | R | R | n/a |\n| Unload |")
    expect(inventory(REFUSALS, added)).toContain("names engine.tips, which no line covers")
    const flipped = securityDesign.replace(/^\| Unload \| A \|/m, "| Unload | R |")
    expect(flipped).not.toBe(securityDesign)
    expect(documentRowProblems(PRINCIPAL_MATRIX, flipped).join("\n")).toContain(
      '"Unload": person/script is not the document\'s refuse',
    )
  })

  test("#given a refused cell with no scenario, or one that touches a port #then the refusal check names it", () => {
    if (refusal === undefined) throw new Error("no refusal")
    const gone = editScenario(refusal.scenario, () => undefined)
    expect(refusalScenarioProblems(REFUSALS, BEHAVIOUR_CHANGES, gone, PRINCIPAL_MATRIX).join("\n")).toContain(
      "no scenario",
    )
    const effect = editScenario(refusal.scenario, (s) => ({ ...s, expect: s.expect.map((e) => ({ ...e, count: 1 })) }))
    expect(refusalScenarioProblems(REFUSALS, BEHAVIOUR_CHANGES, effect, PRINCIPAL_MATRIX).join("\n")).toContain(
      "before any side effect",
    )
  })

  test("#given a session's own extension effect #when its root is built for a principal the line refuses #then the refusal check names it (T1e #14953)", () => {
    const id = "threads.extensions.sessionCall/stamps-session"
    expect(
      refusalScenarioProblems(
        REFUSALS,
        BEHAVIOUR_CHANGES,
        editScenario(id, (s) => s),
        PRINCIPAL_MATRIX,
      ),
    ).toEqual([])
    const connector = editScenario(id, (s) => ({ ...s, principal: { kind: "connector", binding: "binding-1" } }))
    expect(refusalScenarioProblems(REFUSALS, BEHAVIOUR_CHANGES, connector, PRINCIPAL_MATRIX).join("\n")).toContain(
      `scenario ${id}: builds its root for a principal, but no cell of the matrix refuses or allows it`,
    )
    const elsewhere = editScenario(id, (s) => ({ ...s, row: "threads.extensions.register" }))
    expect(refusalScenarioProblems(REFUSALS, BEHAVIOUR_CHANGES, elsewhere, PRINCIPAL_MATRIX).join("\n")).toContain(
      `scenario ${id}: builds its root for a principal`,
    )
  })
})

describe("negative controls of the approved behaviour changes (#14949)", () => {
  test("#given B4's scenario asserting the refusal while its evidence flag is false #then the check names it", () => {
    if (b4 === undefined) throw new Error("no B4 cell")
    const early = editScenario(b4.scenario, (s) => ({
      ...s,
      kind: "refusal",
      refusal: "sender_not_allowed",
      expect: s.expect.map((e) => ({ ...e, count: 0 })),
    }))
    expect(behaviourChangeProblems(BEHAVIOUR_CHANGES, early).join("\n")).toContain("asserts other than B4's today")
  })

  test("#given an entry that exists today with no today expectation, or a flag set with no evidence #then it is named", () => {
    const broken = BEHAVIOUR_CHANGES.map((change): BehaviourChange =>
      change.id === "B4" && change.exists === "today"
        ? { ...change, today: { ...change.today, says: "" }, evidence_present: true }
        : change,
    )
    const found = behaviourChangeProblems(broken, files).join("\n")
    expect(found).toContain("B4: exists today, so it carries today's expectation")
    expect(found).toContain("B4: no change's evidence exists at this head")
  })
})

describe("negative controls of custody and the held table (#14949)", () => {
  const results = Object.fromEntries(Object.entries(CUSTODY_RESULTS).map(([key, schema]) => [key, json(schema)]))

  test("#given a field added to a custody answer #then the check names it, and a secret-shaped one twice", () => {
    const handOver = results["account.credentials.handOver"] ?? { properties: {}, required: [] }
    const leaky = {
      ...results,
      "account.credentials.handOver": {
        ...handOver,
        properties: { ...handOver.properties, access_token: { type: "string" } },
      },
    }
    const found = custodyResultProblems(leaky, CUSTODY_FIELDS).join("\n")
    expect(found).toContain("account.credentials.handOver.access_token: a field a secret could ride in")
    expect(found).toContain("the non-secret set is")
  })

  test("#given a call that takes a principal #then the check names it", () => {
    const send = calls["threads.send"] ?? { properties: {}, required: [] }
    const taking = { ...calls, "threads.send": { ...send, properties: { ...send.properties, principal: {} } } }
    expect(principalInputProblems(taking).join("\n")).toContain("threads.send.principal: a call takes a principal")
  })

  test("#given an entry left in GATED, or one marked typed that is not #then the check names it", () => {
    const back = [{ row: "threads.attach", s0: ["4.1"], reason: "attach", rowExists: true }]
    expect(gatedProblems(back, HELD, isTyped).join("\n")).toContain("GATED threads.attach")
    expect(GATED).toEqual([])
    const missing = [...HELD, { entry: "threads.send#nobody", typed: true }]
    expect(gatedProblems([], missing, isTyped).join("\n")).toContain("threads.send#nobody: left GATED but is not typed")
  })

  test("#given an engine entry with no omo field, or an omo field with no engine entry #then the mapping names it", () => {
    const snapshot = loadSnapshot()
    const engineExtra = [
      ...snapshot.free_fields,
      { call: "auth.check", field: "value.accounts.[].leaked", origin: "provider" as const, may_embed: true },
    ]
    expect(freeFieldMappingProblems(engineExtra, AUTH_CHECK_FREE_FIELDS).join("\n")).toContain(
      "engine auth.check value.accounts.[].leaked: no omo field maps to it",
    )
    const omoExtra = [
      ...AUTH_CHECK_FREE_FIELDS,
      { field: "accounts[].extra", origin: "provider" as const, may_embed: true },
    ]
    expect(freeFieldMappingProblems(snapshot.free_fields, omoExtra).join("\n")).toContain(
      "omo accounts[].extra: no entry of the engine's table maps to it",
    )
    const relabelled = AUTH_CHECK_FREE_FIELDS.map((entry) =>
      entry.field === "accounts[].email" ? { ...entry, origin: "configuration" as const } : entry,
    )
    expect(freeFieldMappingProblems(snapshot.free_fields, relabelled).join("\n")).toContain(
      "omo accounts[].email is configuration",
    )
  })

  test("#given a required field of the session answer dropped on either side #then the shape check names it", () => {
    const snapshot = loadSnapshot()
    const session = json(SESSION_RESULTS["engine.auth.check"])
    const looser = { ...session, required: (session.required ?? []).filter((field) => field !== "accounts") }
    expect(sessionShapeProblems(snapshot, looser).join("\n")).toContain("session required fields")
    const engineLooser = {
      ...snapshot,
      session_required: snapshot.session_required.filter((field) => field !== "provider"),
    }
    expect(sessionShapeProblems(engineLooser, session).join("\n")).toContain("session required fields")
  })

  test("#given an engine entry with only its command exports, then one that adds a contract export #then only the second counts", () => {
    // senpi 2026.11.27's ./engine entry exports exactly these three names and none of the contract.
    const commandsOnly = { ENGINE_COMMANDS: [], GATED_SLICE: "gated", engine: {} }
    expect(pinnedEngineExportsContract(commandsOnly)).toBe(false)
    expect(pinnedEngineExportsContract({ ...commandsOnly, RESULT_FREE_FIELDS: [] })).toBe(true)
  })

  test("#given a typed-ahead input with no entry, or an entry that is stale or names nothing #then each is named", () => {
    const missing = {
      ...sliceInputContract,
      ahead: TYPED_AHEAD_INPUTS.filter((entry) => entry.row !== "account.adopt"),
    }
    expect(inputProblems(sliceRows, missing).join("\n")).toContain(
      "row account.adopt: the schema of account.adopt takes credential, which the row lacks",
    )
    const check = (entries: typeof TYPED_AHEAD_INPUTS, table = rows, open = UNRESOLVED_IDS): string =>
      typedAheadProblems(entries, table, contractCalls, open).join("\n")
    const carried = rows.map((row) =>
      row.id === "engine.auth.apiKey"
        ? { ...row, input: { ...row.input, properties: { ...row.input.properties, destination: {} } } }
        : row,
    )
    expect(check(TYPED_AHEAD_INPUTS, carried)).toContain(
      "typed-ahead engine.auth.apiKey.destination: stale, the row's descriptor carries destination now",
    )
    const resolved = new Set([...UNRESOLVED_IDS].filter((id) => id !== "account.adopt"))
    expect(check(TYPED_AHEAD_INPUTS, rows, resolved)).toContain(
      "typed-ahead account.adopt.credential: stale, account.adopt has left unresolved.json",
    )
    const extra = { row: "engine.nope", field: "destination", reason: "control", retires_with: "none" }
    expect(check([...TYPED_AHEAD_INPUTS, extra])).toContain(
      "typed-ahead engine.nope.destination: no registry row engine.nope",
    )
    const noField = { row: "engine.auth.check", field: "destination", reason: "control", retires_with: "none" }
    expect(check([...TYPED_AHEAD_INPUTS, noField])).toContain(
      "typed-ahead engine.auth.check.destination: the contract of engine.auth.check has no input destination",
    )
  })

  // The awaiting record against the tree's document, revision 22 (design lane ruling): an entry needs its row and, where the
  // table has an Owner slice column, that exact slice; it goes stale once a line covers the row; a row dropped from the
  // record without a line fails.
  test("#given revision 22 #then an awaiting entry needs its exact slice, fails once lined, and a listed row dropped from the list fails", () => {
    const revision = securityDesign
    const awaiting = (
      JSON.parse(readFileSync(join(import.meta.dir, "awaiting-owner-rows.json"), "utf8")) as {
        rows: AwaitingOwnerRow[]
      }
    ).rows
    const withoutSixth = revision.replace(/^### 4\.6 [\s\S]*?(?=^### |^## )/m, "")
    expect(sectionFourRows(withoutSixth).some((row) => row.section === "4.6")).toBe(false)
    expect(documentRowProblems(PRINCIPAL_MATRIX, revision, awaiting, true)).toEqual([])
    const sdkRoot = sectionFourRows(revision).find((row) => row.capability.startsWith("`install.sdkRoot`"))
    if (sdkRoot === undefined) throw new Error("no install.sdkRoot row")
    const lined = [
      ...PRINCIPAL_MATRIX,
      {
        ...(PRINCIPAL_MATRIX[0] as MatrixLine),
        section: "4.6" as const,
        capability: sdkRoot.capability,
        docRow: undefined,
      },
    ]
    expect(documentRowProblems(lined, revision, awaiting).join("\n")).toContain(
      "awaiting row install.sdkRoot: stale, a line now covers it; delete the entry",
    )
    expect(
      documentRowProblems(
        PRINCIPAL_MATRIX,
        revision,
        awaiting.filter((entry) => entry.row !== "daemon.run"),
      ).join("\n"),
    ).toContain('row "`daemon.run`, `daemon.shardPath`": no line of the matrix')
    expect(
      documentRowProblems(
        PRINCIPAL_MATRIX,
        revision,
        awaiting.map((entry) => (entry.row === "daemon.run" ? { ...entry, slice: "T1a" } : entry)),
      ).join("\n"),
    ).toContain('awaiting row daemon.run: slice "T1a" is not the document\'s "C1a"')
    const typo = [...awaiting, { section: "4.6", row: "threads.teleport", slice: "T1a" }]
    expect(documentRowProblems(PRINCIPAL_MATRIX, revision, typo, true)).toContain(
      "awaiting row 4.6 threads.teleport: not a row of the document",
    )
    expect(documentRowProblems(PRINCIPAL_MATRIX, withoutSixth, typo)).not.toContain(
      "awaiting row 4.6 threads.teleport: not a row of the document",
    )
  })
})
