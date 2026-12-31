# Agreement source events

`record_agreement` requires `source: { sessionId, messageId }`. Both values
come from the actual extraction payload: the queue entry's `sessionId` and a
user entry's `source_message_id`. Assistant messages and `lead` context cannot
supply an event. The adapter validates this before writing JSONL and again at
finalization. New payloads carry `agreementEventVersion: 1`; a record without
source in such a payload is invalid.

Membership validation does not prove semantic attribution. The extractor can
cite a different user turn that is present in the payload. The journal prevents
that pair from counting twice, but cannot establish which turn actually supplied
a correction; that remaining attribution decision belongs to the extractor.

A `new` record creates an active rule at `n: 0`. If it matches an existing
rule, the journal keeps the receipt and the rule stays unchanged. The extractor
should emit nothing for a reminder or an automated repeat. It emits `reaffirm`
only when the person says the agent broke a known rule. Only that action
increments `n` and can trigger `needs-human`.

Each agreement accepts a session/message pair once across calls, runs and
batches. Distinct reports on the same date count separately. Source IDs come
from the payload, independently of the wording or tool call.

Old counts and flags stay in place. Receipts cannot tell which earlier turns
reported a breach. A person can reset the count and flag while keeping the
rule and receipts with `/agreements ack <id>`.

## Durable journal

The ledger holds an independent receipt journal in HTML comments of the form
`<!-- agreement-event: <sha256> -->`. A modern digest covers the version,
agreement ID, session ID and message ID, with JSON array encoding to avoid
separator ambiguity. The journal and the item mutation are one file, one
ownership-checked facts transaction and one Git commit. Receipts do not appear
in the compiled agreement prompt or the known-agreements extraction payload.

Acknowledgement resets the visible count but retains the journal. Drop and cap
eviction also retain it: an already-counted event cannot resurrect an item.
A distinct future turn can create that agreement again. Memory tools cannot
edit or remove the journal.

Malformed receipt lines are preserved as unparsed lines with diagnostics, like
other malformed ledger lines. They are not trusted as receipts and do not prevent
reading or compiling the remaining valid agreements.

### Retention limit and migration window

There is no safe hard lifetime receipt bound under the current contract:
arbitrarily old events remain replayable, including after acknowledgement, drop
or eviction, while legitimate new corrections must still be accepted. Keeping
only active-item receipts would resurrect dropped agreements. Oldest-first or
age-based pruning would count a pruned source pair again. A count alone cannot
distinguish that replay from a previously unseen source pair. A probabilistic
filter could instead suppress a legitimate correction. None is safe compaction.

Repeated extraction adds no entries once all target aliases are known. A receipt
line occupies 91 bytes including its newline. Modern events write only source
keys; they no longer create legacy-date keys. Normal steady-state growth is one
line (91 bytes) per accepted event, instead of two lines (182 bytes) for a new
target/date. Same-day events already shared the old date key. A `new` record
matching reworded text needs two source keys to survive a later drop: two lines
(182 bytes), down from four (364 bytes) for a new target/date and alias.
No source text or raw source IDs are copied into the journal.

Existing legacy receipts are retained. The first receipt-bearing write snapshots
all existing `last` dates, one seed per item. Once a journal exists, later applies
and human ack/drop preserve it without converting modern `last` dates into legacy
keys. Accepted identityless records still write their own agreement/date keys.

There is no durable migration-complete marker or artifact-retirement protocol.
An identityless record arriving after a modern event on the same date is therefore
a separate identity unless its legacy-date key was already seeded or recorded.
A legacy `reaffirm` can increment once independently of the modern event.
Replaying it cannot increment again. Without a source identity the system cannot prove whether those
two records describe the same correction. It does not infer that from the date.
This is an explicit boundary of the source-only modern policy.

Stopping redundant date keys reduces growth but does not make source receipts
safely discardable. A fixed lifetime cap would require a separately defined
replay horizon with explicit rejection of older input, or a durable external
history index that retains the full membership set. Neither is introduced here.
Total journal size and parse work still grow with distinct accepted events, not
extraction attempts. This remains a storage/latency trade-off, not a bounded total.
Only active agreement count is bounded by the existing `maxItems` policy.

## Pre-upgrade artifacts

The ledger accepts identityless records only as legacy input and deduplicates
them by agreement and date. Before the first journal exists, existing `last` dates seed
legacy receipts, including when that first write is an acknowledgement. Unknown historical dates cannot be recovered
from an old ledger. Distinct old corrections on one date cannot be distinguished
and collapse; distinct modern source turns never collapse.

Legacy JSONL keeps its old shape and hash. New recovery plans carry
`agreementEventVersion: 1`. When an old plan contains the agreement path, recovery
requires the original extraction records and an atomic envelope publisher.
It first verifies the original hash and pre/post ownership, renders a deduplicated
post-image from the original pre-image, restores owned old residue, publishes the
upgraded envelope, and only then applies the new post-image. A restart before
publication recognizes the old pre-state; after publication it recognizes the
new pre/post-state. Other paths in the batch retain their recorded post-images.
Already-committed old batches keep their batch receipt and are not applied again.

## RFC: Explain a local agreement (implemented)

What evidence supports a standing rule? How can you correct it?
The public *6-Pack of Care* by Audrey Tang and Caroline Emmer De Albuquerque Green
at [civic.ai](https://civic.ai/) asks whether people affected can check, correct
and switch off a system. We apply that test locally: you can inspect a record
and remove it from the ledger. This design reference implies no affiliation.

### Usage and evidence

```text
/agreements explain <id> [<session-id> <message-id>]
```

Copy the ten lowercase hexadecimal digits from `/agreements list`. Supply both
source IDs or neither. Without them you get `source: not checked`. With them,
`explain` checks for a receipt for that exact agreement, session and message.
It reads only the local memory repository's committed `HEAD` and changes nothing.
For a current item it reports scope, status, origin, count, `since`, `last`
and lifetime. It omits agreement text, IDs and receipt hashes.

**Synthetic example.** You asked for bullets in one draft. The ledger now lists
a project preference for bullets. Try `/agreements explain a1b2c3d4e5 demo-s demo-m`.
Suppose the reply includes `recorded by: agent`, `recorded x2` and
`source: matching receipt`. The agent inferred a rule. New rules start at zero.
Only reported breaches increase the count. Older counts may include the first
observation and repeats, so a count of two alone cannot establish two breaches.
A reminder can have a receipt without increasing the count. A match only
shows that the ledger has a receipt for this rule and source pair. It cannot
establish who spoke, what they meant, the exact wording or a violation.
Even the `human` label cannot verify who spoke. No entry grants permission or
supplies fresh consent.

### Correct the record

- `/agreements ack <id>` keeps the item, resets the count to zero and clears
  the `needs-human` flag. It does not confirm the wording.
- `/agreements drop <id>` removes the item. Both commands retain receipts.
  Repeat the example after dropping it: the reply reports no current agreement
  but still shows the match.
- Keep task or session instructions local to that work. For a lasting
  replacement, drop the old item and use `/agreements add [--project] <text>`.
  The default scope is `global`. Use `--project` for `project` scope.

**Known limits.** `list` reads the worktree. A session's prompt may use an older
revision. Items have no expiry. File-level `expires` controls whether the whole
ledger enters the prompt when the session pins a revision. `source: no matching
receipt` cannot rule out a conversation: legacy date-only receipts cannot
identify turns.

**Future direction.** A revision comparison could show how wording changed
between the session's pinned copy and `HEAD`.

## Retirement

A retired entry keeps all original fields and receipts. Only its status changes
for a manual retirement. The optional metadata field `cap: evicted` identifies an automatic retirement for one-time notices.
Only committed, active agent rules with a count of zero are candidates,
ordered by last date (falling back to creation date), then id. A count of
one may be an old initial recording or a real complaint, so both stay active. The active
limit includes flagged rules. When no rule qualifies, a refusal queues a notice
without changing the ledger. Make room by retiring a rule, then try again.

A fresh matching `new` can reactivate a retired rule in place subject to the
limit. A replay or stale breach cannot. Explicit add and restore make the person
the author. Neither can take another rule’s slot. If the list is full, retire a
rule first. Restore keeps the original text and scope.

Older readers keep an unknown status line as unparsed text. They omit it from
the prompt and carry it through ordinary writes. A separate section comment
keeps their memory-tool guard from accepting an edit that removes or revives
the last retired line. They cannot see a collision
when explicitly adding the same text. If the two lines meet again, the retired
record takes precedence and the higher count survives.

## Retirement proposals

A sourced `propose-retire` record names a known agreement and gives a reason
of up to 240 characters. The ledger stores the reason separately as
`<!-- agreement-retirement: <id> <reason> -->` so older writers carry the
line through without interpreting it. A proposal does not change the rule,
its dates or count. It protects the slot pending human review. Only the
person sees the reason in a one-time entry and in `/agreements list`.
Retiring or dropping the rule clears the proposal and keeps the source receipt.
