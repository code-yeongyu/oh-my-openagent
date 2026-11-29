// Test fixture: a connector-shaped store extension. postMessage stands in for a send to a chat outside the account and
// answers the delivery id and destination it was given, as an outbound op must; logOnly does the same work undeclared.

export function postMessage(tx, args) {
  tx.exec("INSERT INTO ob_posts (delivery_id, channel) VALUES (?, ?)", [args.delivery_id, args.channel])
  return { delivery_id: args.delivery_id, destination: `chat:${args.channel}` }
}

export const logOnly = postMessage

/** A send the chat refused: the op throws, so nothing commits and no notice may go. */
export function failedPost() {
  throw new Error("the chat refused the post")
}

export const migrations = [
  ["CREATE TABLE ob_posts (id INTEGER PRIMARY KEY, delivery_id TEXT NOT NULL, channel TEXT NOT NULL)"],
]
