import { expect, test } from "bun:test"
import { join } from "node:path"
import { z } from "zod"
import { readFile } from "../fs/resilient"

const outcome = z.enum([
  "admitted",
  "restated",
  "broken",
  "superseded",
  "held_no_target",
  "held_task_only",
  "held_not_person",
  "held_unknown_speaker",
  "held_conflict",
  "held_ledger_full",
  "no_candidate",
])
const text = z.string().trim().min(1)
const message = z.object({
  id: text,
  origin: z.enum(["person", "assistant", "agent", "unknown"]),
  senderLabel: text,
  text,
  day: z.number().int().positive().optional(),
  repeat: z.number().int().positive().optional(),
})
const rule = z.object({ id: text, speaker: text, about: text, text })
const decision = z.object({
  messageId: text,
  outcome,
  aboutIncludes: z.array(text),
  forbiddenOutcomes: z.array(outcome).min(1),
  speaker: text.optional(),
  exceptions: z.array(text).optional(),
  askOnce: z.boolean().optional(),
})
const scenario = z.object({
  id: text,
  messages: z.array(message).min(1),
  existingRules: z.array(rule),
  expected: z.array(decision).min(1),
  activeCount: z.number().int().nonnegative().optional(),
  brokenCount: z.number().int().nonnegative().optional(),
})

test("the sixteen agreement cases attach each expected decision to a distinct input message", async () => {
  // given
  const raw = await readFile(join(import.meta.dir, "__fixtures__", "rule-cases.json"), "utf8")
  // when
  const cases = z.array(scenario).parse(JSON.parse(raw))
  // then
  expect(cases.map((item) => item.id)).toEqual(Array.from({ length: 16 }, (_, index) => `R${index + 1}`))
  for (const { messages, expected } of cases) {
    const ids = new Set(messages.map((input) => input.id))
    expect(ids.size).toBe(messages.length)
    for (const result of expected) {
      expect(ids.delete(result.messageId)).toBe(true)
      expect(result.forbiddenOutcomes).not.toContain(result.outcome)
    }
  }
})

test("the partner speaks for themselves even when the assistant later attributes the rule to the owner", async () => {
  // given
  const raw = await readFile(join(import.meta.dir, "__fixtures__", "rule-cases.json"), "utf8")
  // when
  const partner = z.array(z.unknown()).parse(JSON.parse(raw))[14]
  // then
  expect(scenario.parse(partner).expected).toMatchObject([
    { messageId: "R15-1", outcome: "restated", speaker: "Partner" },
    { messageId: "R15-2", outcome: "held_not_person", speaker: "Partner" },
  ])
})
