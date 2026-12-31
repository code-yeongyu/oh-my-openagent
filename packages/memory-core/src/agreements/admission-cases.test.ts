import { expect, test } from "bun:test"

import { caseId, candidates, evidenceFor, expandMessages, initialOps } from "./__fixtures__/rule-case-candidates"
import cases from "./__fixtures__/rule-cases.json"
import { admitAgreement } from "./admission"
import { line, parseLog } from "./ops"
import { project } from "./project"
import { decode } from "./row-fields"
import { DEFAULT_AGREEMENTS_POLICY } from "./types"

for (const scenario of cases) {
  test(`${scenario.id} admits agreement candidates in transcript order`, () => {
    // given
    const messages = expandMessages(scenario.messages)
    type Decision = (typeof scenario.expected)[number] & { speaker?: string; exceptions?: string[]; askOnce?: boolean }
    const decisions = new Map<string, Decision>(scenario.expected.map((expected) => [expected.messageId, expected]))
    const seen = new Map<string, (typeof messages)[number]>()
    const { ops, ids } = initialOps(scenario.existingRules)
    const view = () => project(ops, { threshold: DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold })
    const real = (id?: string) => (id === undefined ? undefined : (ids.get(id) ?? id))

    for (const message of messages) {
      seen.set(message.messageId, message)
      const expected = decisions.get(message.id)
      const proposal = candidates[message.id]
      if (!expected || proposal === null) {
        expect(proposal ?? undefined).toBeUndefined()
        expect(expected?.outcome ?? "no_candidate").toBe("no_candidate")
        continue
      }
      if (proposal === undefined) throw new Error(`Missing candidate for ${message.id}`)
      const before = view()
      const { id, replaces, conflictsWith, ...fields } = proposal

      // when
      const result = admitAgreement(
        {
          ...fields,
          ...(id && { id: real(id) }),
          ...(replaces && { replaces: real(replaces) }),
          ...(conflictsWith && { conflictsWith: real(conflictsWith) }),
          date: message.sentAt.slice(0, 10),
          source: { sessionId: scenario.id, messageId: message.messageId },
          quote: message.text,
        },
        {
          ops,
          policy: DEFAULT_AGREEMENTS_POLICY,
          now: Date.parse(message.sentAt),
          evidence(sessionId, messageId) {
            const source = seen.get(messageId)
            return sessionId === scenario.id && source ? evidenceFor(source) : undefined
          },
        },
      )
      ops.push(...result.ops)

      // then
      expect<string>(result.outcome, message.messageId).toBe(expected.outcome)
      expect(expected.forbiddenOutcomes).not.toContain(result.outcome)
      const after = view()
      if (result.outcome.startsWith("held_")) {
        expect(after.rows).toEqual(before.rows)
        expect(after.refused.length - before.refused.length).toBe(
          expected.askOnce || expected.outcome === "held_no_target" ? 1 : 0,
        )
        continue
      }
      const rule = after.rules.get(result.id ?? "")
      if (!rule) throw new Error("No rule for " + message.messageId)
      if (fields.text) ids.set(caseId(fields.text, fields.about), rule.id)
      expect(rule.state).toBe("live")
      expect(rule.scope).toBe(fields.applies ?? "project")
      const row = decode(rule.text)
      expect(row.from).toBe(expected.speaker)
      for (const word of expected.aboutIncludes) expect(row.about).toContain(word)
      if (expected.exceptions) expect(row.except).toEqual(expected.exceptions)
      if (expected.outcome === "superseded") {
        expect(after.rules.get(real(replaces) ?? "")?.state).toBe("retired")
        expect(ops).toContainEqual(expect.objectContaining({ op: "retire", id: real(replaces), to: rule.id }))
      }
    }
    if (scenario.activeCount !== undefined) expect(view().rows).toHaveLength(scenario.activeCount)
    if (scenario.brokenCount !== undefined)
      expect(view().rows.reduce((count, item) => count + item.n, 0)).toBe(scenario.brokenCount)
    // Every line can be read back exactly as it was written.
    expect(parseLog(ops.map(line).join("\n"))).toEqual({ ops, bad: [] })
  })
}
