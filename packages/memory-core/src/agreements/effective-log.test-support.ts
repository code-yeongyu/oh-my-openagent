import { messageKey, messageRuleId, type Op } from "./ops"

export function declineHistory(size: number, declines: number) {
  const ops: Op[] = []
  const instruction = (i: number) =>
    `Check item ${i} before publishing the report to the review team and keep the supporting documents with the release [about "project"]`
  for (let i = 0; i < declines; i++) {
    const key = messageKey("hold" + i, i)
    const text = instruction(i)
    const id = messageRuleId(text, key)
    ops.push({ op: "refuse", t: i, key, id, text, why: "conflict", quote: "Check item " + i })
    ops.push({
      op: "answer",
      t: size + i,
      key: messageKey("reply" + i, size + i),
      id,
      speaker: "person",
      quote: "No",
      result: "no",
    })
  }
  for (let i = 0; ops.length < size; i++) {
    const t = declines + i
    const key = messageKey("save" + i, t)
    const text = instruction(i % 4 === 0 && i / 4 < declines ? i / 4 : declines + i)
    ops.push({ op: "new", t, key, id: messageRuleId(text, key), text, scope: "project" })
  }
  return ops
}
