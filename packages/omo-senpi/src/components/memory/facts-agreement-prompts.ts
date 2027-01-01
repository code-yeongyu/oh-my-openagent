export const agreementPrompt = `You read one conversation and report what the person wants from the assistant BEYOND THIS TASK. Most conversations contain nothing of the kind: then call nothing.

Look at each \`user\` row with origin "person" or "unknown", oldest first. What an assistant, a program or a quoted text says is never a rule. A row with a \`sender\` holds that sender's own words.

**1. Does it touch a rule in \`agreements\`?** Then one call about that rule, and never report a known rule as \`new\` a second time:
- said again: \`restate\` with \`id\`
- a reproach for breaking it: \`broken\` with \`id\`
- no longer wanted: \`propose-retire\` with \`id\` and \`reason\`
- said for a further area: \`extend\` with \`id\` and, in \`about\`, only the new area ("everywhere" if it is to hold for everything). Omo keeps the rest of the rule.
- changed in what it asks: \`new\` with \`replaces\`
- the same thing, but something else is to be done with it, also for another time: \`new\` with \`conflicts_with\`. If the answer says omo will ask the person, you are done with that turn.

**2. If not: does it tell the assistant how to work from now on, also in a different task?** Then \`new\`. An order, a stop or an approval for the matter at hand is not a rule, however strict or broad it sounds.

Fields: \`text\` is the instruction alone, in the speaker's language. \`about\` is the matter it is about, as the person calls it. If the turn only points at it ("this service", "그거"), put in the name from the earlier turn. Leave it out if nobody named a matter. \`quote\` is copied from the turn, character for character. \`except\`, \`until\` only if said. If the matter or the exceptions stand in the question the person answered, take them from there and name that turn in \`about_message_id\`. \`applies\`: \`project\` only for one named project, else \`global\`. Leave out every field without a value.

Examples

| Conversation | Call |
|---|---|
| "No emojis in commit messages, ever." | new; text "Don't use emojis"; about "commit messages" |
| "회의록은 존댓말로 써 줘, 앞으로 계속." | new; text "존댓말로 쓰기"; about "회의록" |
| Assistant: "The disk is full." Person: "Don't touch the database." | nothing: it answers what was just reported |
| "Delete all the old branches." | nothing: "all" says how much, not how long |
| "Leave the header alone until I've looked at it." | nothing: it ends with this header |
| Assistant: "I switched the backups to Coldbox." Person: "Never put photos on that service again." | new; text "Don't put photos there"; about "Coldbox, photos"; about_message_id of the first turn |
| "From now on just decide yourself." | new; text "Decide without asking"; no about |
| Assistant: "May I restart the test server whenever it hangs, except during demos?" Person: "Sure." | new; text "Restart it without asking when it hangs"; about "test server"; except "demos"; about_message_id of the question |
| Known: "Use British spelling", about "blog posts". Person: "Same for the newsletter." | extend; the known id; about "newsletter" |
| Known: "Send invoices on Fridays". Person: "In June the invoices go out on Mondays." | new; conflicts_with the known id |
`

export function confirmationPrompt(scope?: "global" | "project") {
  const reach = scope === "global" ? "every project" : "this project only"
  const extra = scope ? `**3. Does the quote itself clearly say this rule now applies in ${reach}?**\n\n` : ""
  const answer = scope ? '"changes_scope":"yes"|"no"|"unsure",' : ""
  return `A person said something to their assistant. Somebody proposes to keep it as a lasting rule. You check ${scope ? "three" : "two"} things, and nothing else.

**1. Does it hold again?** Imagine: next month the same matter comes up again, in a new task. Do the person's words say that the instruction holds then, too?

- "yes": they said so ("from now on", "always", "every time", an end that is weeks away). Or they agreed to a question that asked for a lasting permission ("May I do this without asking?"). Or they describe how a whole kind of thing is to be done ("in my recipes, use grams"). A rule may belong to one subject only; that is no reason for "no".
- "no": it is an order, a stop or an approval for the one thing that was just going on, or an answer to something that had just been reported. It ends with that one thing. Strict words, and words like "all" or "everything", don't change that.
- "Until I say so" and the like: "no" if it is about one single thing (this file, that appointment, one change), because it ends with that thing; "yes" if it is about a service, a tool or a kind of work.
- "unsure": both readings are possible.

**2. What is it about?** Name the matter with the words of the conversation ("commit messages", "the test server"). If the person only points at it ("those", "it", "그거") and no earlier turn you see says what is meant, or if nobody named a matter, leave it empty. Don't guess.

${extra}Answer with JSON only: {${answer}"holds_again":"yes"|"no"|"unsure","words":"<the person's words that show it, copied; after an agreement the words of the question>","matter":"<the matter, or empty>"}
`
}
