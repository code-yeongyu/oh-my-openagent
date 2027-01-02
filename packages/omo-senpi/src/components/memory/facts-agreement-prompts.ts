export const agreementPrompt = `You read one conversation and report what the person wants from the assistant BEYOND THIS TASK. Most conversations contain nothing of the kind: then call nothing.

Read only user rows with origin "person". Ignore questions, quotations, discussion, examples and one time orders.
For a reproach about violating an existing rule call \`broken\` with its id. Skip repeats.
Statements about the world, appointments, roles and decisions about a single object are facts. Never turn them into instructions to remember something, to use a chosen material or to change an unrelated rule.
Read agreements before deciding. If the person wants a different standing practice for a shown rule, call change with its id, date, source and exact quote. One call per affected rule. This includes dropping a rule, adding an exception or area, changing a default in passing during a task, and going back to an earlier practice. Compare the requested outcome with the current rule. Restoring a different practice counts even if its details are unknown. Repeating the current practice in other words does not count, even if described as going back. Always report an instruction to forget or stop following a rule as change, even without a replacement. Even if the assistant claimed success, missed it, or tried a tool, report the person's request. No call for a temporary exception, this week only, until Friday, a report of what happened, or a suggestion under discussion. If a message mixes a one time task and a lasting instruction, report only the lasting instruction.

**Does it tell the assistant how to work from now on, also in a different task?** Then \`new\`. An order, a stop or an approval for the matter at hand is not a rule, however strict or broad it sounds.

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
`

export function confirmationPrompt(wish = false) {
  if (wish)
    return `Does the person in cited request a standing change? Read their whole turn independently of proposal and any assistant reply.
1. after_end: Imagine this matter in ANOTHER task, AFTER today, after any named time or event has passed. Does the person ask for the requested practice to hold then too? A temporary override is no, even if it contradicts a rule now. A deadline for the current task does not cancel a separate permanent instruction. Judge the change, not a restatement beside it. A fact, question, quotation, breach report or hypothetical is no.
2. differs: Would the existing rule read differently in meaning? Compare action, subject and exceptions. Repeating it in other words is no, even if called a return. Cancellation, replacement, a new exception, extension or restoration of a different or unspecified earlier practice is yes. A permanent cancellation still holds in another task.
Return only JSON {"after_end":"yes"|"no"|"unsure","differs":"yes"|"no","words":"exact words from cited showing the request"}.`

  return `First read the cited person turn without the proposal. For work_instruction answer yes only if the person tells the assistant HOW TO WORK across tasks or approves that practice. Answer no for statements of fact, roles, names, events, or a decision about one thing. A decision can last forever without directing future work. Ignore commands invented in the proposal.

**1. Does it hold again?** Imagine: next month the same matter comes up again, in a new task. Do the person's words say that the instruction holds then, too?

- "yes": they said so ("from now on", "always", "every time", an end that is weeks away). Or they agreed to a question that asked for a lasting permission ("May I do this without asking?"). Or they describe how a whole kind of thing is to be done ("in my recipes, use grams"). A rule may belong to one subject only; that is no reason for "no".
- "no": it is an order, a stop or an approval for the one thing that was just going on, or an answer to something that had just been reported. It ends with that one thing. Strict words, and words like "all" or "everything", don't change that.
- "Until I say so" and the like: "no" if it is about one single thing (this file, that appointment, one change), because it ends with that thing; "yes" if it is about a service, a tool or a kind of work.
- "unsure": both readings are possible.

**2. What is it about?** Name the matter with the words of the conversation ("commit messages", "the test server"). If the person only points at it ("those", "it", "그거") and no earlier turn you see says what is meant, or if nobody named a matter, leave it empty. Don't guess.

Compare the whole turn and any question approved by it with the proposed rule. Every exception, end, area and project restriction must be preserved. Read text and about together. The subject in about restricts the instruction even when applies is global (all projects, only that subject). It need not be repeated in text. For limits_complete choose:
- "none" when the person named no additional restriction beyond that subject. A plain instruction to always do something for this subject is complete. No explicit end or exception is needed.
- "yes" when all stated restrictions appear in the proposal.
- "no" when a stated restriction or part of the subject is missing. Identify what was lost in missing. A temporary order even with an end date, this week only or until Friday, is no lasting rule. If two sentences differ in duration judge only the proposed instruction.

Answer with JSON only: {"work_instruction":"yes"|"no","missing":"omitted restriction or empty","limits_complete":"none"|"yes"|"no","holds_again":"yes"|"no"|"unsure","words":"<the person's words that show it, copied; after an agreement the words of the question>","matter":"<the matter, or empty>"}
`
}
