# Engineering grilling

Adapted from the `grilling` and `grill-with-docs` skills (see ATTRIBUTION.md). The point is a shared understanding before a line of plan is written, reached by asking the decisions that matter and only those.

## Rules

- **Facts are your job, decisions are theirs.** Anything the repository, its docs, its tests or outside research can answer is looked up, never asked. ulw-plan's "explore before asking" rule is the gate; this reference shapes what survives it.
- **One consequential question at a time.** Ask the question whose answer unblocks the most, wait, then recompute. Batch a round only when the user asks for several at once ("ask me everything", "batch the questions"). Word each question so "yes" accepts the recommended decision.
- **Every question carries five parts.**

```
Q<n> - <title>
Question: <one precise question, in the domain's terms>
Why it matters: <what goes wrong in the plan or the system if this is guessed>
Alternatives: <A> | <B> | <C, when there are three>
Recommended decision: <one of them, and the reason>
Trade-offs: <what each alternative costs>
Owner: agent-owned | human-owned | policy-owned
```

- **Ownership decides who answers.** Agent-owned: the planner decides and records the rationale (announced default). Human-owned: product, business, risk appetite, money, user-facing behaviour, anything the repository cannot settle - asked, and if unresolved and correctness-relevant it blocks approval. Policy-owned: an existing rule (AGENTS.md, ADR, security policy, repo convention) already decides; cite it and move on.
- **No invented business requirements.** A requirement the user did not state and the repository does not imply is a question or an explicit Assumption, never a line in the spec.
- **Autonomy only when requested.** "Just decide" / "니가 정해" / ulw-plan's UNCLEAR route turn human-owned forks into announced defaults; without that, they are asked.
- **The frontier shrinks.** A resolved answer settles children of that decision; a question whose answer depends on another still open one waits. The session is done when the frontier is empty and nothing is silently assumed.

## Coverage list (walk it; ask only what survives exploration)

| Area | The question behind it |
| --- | --- |
| Problem | What is actually wrong today, for whom, with what evidence? |
| Who | Which users, operators, systems or agents touch this? |
| Why now | What changes if this is not done? |
| Desired behaviour | What does the user observe when it works? |
| Non-goals | What will this deliberately not do? |
| Assumptions | What is being taken for granted, and is it checked? |
| Consistency | Which existing behaviour, name or contract must this agree with? |
| Cause vs symptom | Is the request a symptom of a deeper defect that should be fixed instead? |
| Simpler path | Is there a smaller change that reaches the same observable behaviour? |
| Dependency failure | What happens when each dependency is down, slow or wrong? |
| Concurrency | What happens when two of these run at once? |
| Retries | Is the operation idempotent; what does a retry after partial success do? |
| Partial execution | What state is left if it stops halfway, and who repairs it? |
| Correctness measure | How will anyone know it is right - which test, metric or check? |
| Must never happen | Which outcomes are unacceptable at any cost (data loss, double charge, silent downgrade)? |

## Recording

Every resolved question lands in the ledger's Decisions table the moment it is resolved (id, question, decision, owner, source: user / default / policy, consequence). A later session reads the ledger and never re-asks a recorded decision.
