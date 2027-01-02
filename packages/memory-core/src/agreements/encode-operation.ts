import type { Op } from "./ops"

export function encode(value: Op): string {
  const { op } = value
  if (op === "used") return JSON.stringify({ op, ev: value.ev, sent: value.sent })
  if (op === "asked") return JSON.stringify({ op, at: value.at, day: value.day, ids: [...new Set(value.ids)].sort() })
  const { t, id } = value
  switch (op) {
    case "source": {
      const { key, speaker, quote, span, receipts, event } = value
      return JSON.stringify({ op, t, key, id, speaker, quote, span, receipts, event })
    }
    case "add":
    case "restore":
      return JSON.stringify({ op, t, id, text: value.text, scope: value.scope })
    case "retire":
      return JSON.stringify({
        op,
        t,
        id,
        by: value.by,
        text: value.text,
        scope: value.scope,
        to: value.to,
        cause: value.cause,
      })
    case "drop":
    case "ack":
      return JSON.stringify({ op, t, id, keys: [...new Set(value.keys)].sort(), shown: value.shown })
    case "new":
    case "again":
      return JSON.stringify({ op, t, key: value.key, id, text: value.text, scope: value.scope })
    case "breach":
      return JSON.stringify({ op, t, key: value.key, id, text: value.text, base: value.base })
    case "refuse": {
      const { key, text, why, quote, target, span } = value
      return JSON.stringify({ op, t, key, id, text, why, quote, target, span })
    }
    case "answer": {
      const { key, speaker, quote, result, cause } = value
      return JSON.stringify({ op, t, key, id, speaker, quote, result, cause })
    }
    case "propose":
      return JSON.stringify({ op, t, key: value.key, id, reason: value.reason })
    case "evict":
      return JSON.stringify({ op, t, id, keys: [...new Set(value.keys)].sort(), cause: value.cause })
    case "seen": {
      const { by, text, scope, n, last, over } = value
      return JSON.stringify({ op, t, id, by, text, scope, n, last, over })
    }
  }
}
