import type { Op } from "./ops"

export function encode(value: Op): string {
  const { op } = value
  if (op === "used") return JSON.stringify({ op, ev: value.ev })
  if (op === "asked") return JSON.stringify({ op, at: value.at, day: value.day, ids: [...new Set(value.ids)].sort() })
  const { t, id } = value
  switch (op) {
    case "source":
      return JSON.stringify({ op, t, key: value.key, id, speaker: value.speaker, quote: value.quote, span: value.span })
    case "add":
    case "restore":
      return JSON.stringify({ op, t, id, text: value.text, scope: value.scope })
    case "retire":
      return JSON.stringify({ op, t, id, by: value.by, text: value.text, scope: value.scope, to: value.to })
    case "drop":
    case "ack":
      return JSON.stringify({ op, t, id, keys: [...new Set(value.keys)].sort(), shown: value.shown })
    case "new":
    case "again":
      return JSON.stringify({ op, t, key: value.key, id, text: value.text, scope: value.scope })
    case "breach":
      return JSON.stringify({ op, t, key: value.key, id, text: value.text, base: value.base })
    case "refuse":
      return JSON.stringify({
        op,
        t,
        key: value.key,
        id,
        text: value.text,
        why: value.why,
        quote: value.quote,
        target: value.target,
      })
    case "answer":
      return JSON.stringify({
        op,
        t,
        key: value.key,
        id,
        speaker: value.speaker,
        quote: value.quote,
        result: value.result,
      })
    case "propose":
      return JSON.stringify({ op, t, key: value.key, id, reason: value.reason })
    case "evict":
      return JSON.stringify({ op, t, id, keys: [...new Set(value.keys)].sort() })
    case "seen":
      return JSON.stringify({
        op,
        t,
        id,
        by: value.by,
        text: value.text,
        scope: value.scope,
        n: value.n,
        last: value.last,
        over: value.over,
      })
  }
}
