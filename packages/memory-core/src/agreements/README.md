# Working agreements

The memory repository stores decisions in `agreements.ops` and a readable
picture in `system/agreements.md`. Both belong to the same Git write. The log
can contain old wording, including dropped rules. Keep its contents out of
prompts, file listings, change summaries and remote projections.
Versions 5.1.206 and 5.1.207 may list the filename `agreements.ops` in a
prompt without including the log contents.

## Storage and calculation

Each log line is a complete JSON operation followed by LF. `line` fixes field
order and sorts and deduplicates key arrays. Writers append. Sync can shuffle
or duplicate lines. `parseLog` keeps one copy of each valid operation in memory
and reports the one-based line numbers of unknown records in `bad`. Unknown
lines keep their original bytes on disk. A complete operation without a final LF still counts.
The next append first terminates that line, even if it was incomplete.
CRLF is accepted on read. Times after the year 9999 are unknown.
There is no pruning.

Finish pending extractions before downgrading. An older version may reject
a pending proposal or skip a question about a missing limit. Recovery still
finishes writes planned by a released version.

Each rule has a ten-digit hexadecimal ID. A human add chooses a random ID.
An extracted instruction uses the first ten hexadecimal digits of SHA-256 of
the JSON array of normalized wording and the message key. The key encodes
the message ID and sent milliseconds as a JSON array. A fork carrying the same
message has the same key. A missing send time prevents admission. Wording
includes the complete suffix. Targets and exceptions keep their punctuation during comparison.
A released row keeps its original ID and literal wording, even if it ends
in `[about "docs"]` or `[until 2020-01-01]`. The list identifies these as
older rules without an end. Pasting those words into `/agreements add` creates
a separate structured rule. Retire the older ID to stop applying it.
New input loses display controls in its base text. Sentence punctuation after a complete
suffix is removed before checking body length. Spaces stay as typed. Tabs and line breaks
become spaces. Only comparisons fold repeated spaces. Invisible characters inside fields
use JSON Unicode escapes so copying a new rule keeps its fields.
Older writers can combine distinct targets such as `docs` and `docs!`.
Ship #17790 and C4 together before enabling writes with suffixes.

`project(ops, { threshold })` orders a rule's operations by time and then by
canonical line in code units. The last human decision wins. Retire keeps the
author and wording. A later instruction can reactivate it. Drop clears observed
counts and removes the rule from view. A later restatement of a dropped ID
can bring it back as an agent rule. A breach can reword an agent rule and
keeps its target, exceptions, end and scope. A proposal to retire is informational.

Each breach records the highest imported count it has seen, and each clear records
the greater of the displayed and highest imported counts, plus the keys it clears.
The clear takes effect no earlier than the latest observation day it saw.
For each imported total, subtract the largest clear on or after its last day,
down to zero, then add distinct uncleared breaches that knew at least that
total. Use the maximum of these estimates and the number of distinct
uncleared breaches.
The count is exact if every device starts with all released counts and only
current versions write afterwards. While older versions still write, the
estimate covers the highest released total until an acknowledgement, but it
can include our breaches twice after a rewrite or miss a concurrent breach
that did not see that total.

Counts saturate at 1,000,000 on input, calculation and output. An eviction that
missed a breach key is permanently void. A live rule at or above the configured
threshold is flagged. The projection exposes `rules` by ID and separate
`rows`, `retired`, `evicted` and `refused` lists. Rows group normalized wording
for display. The human rule with the smallest ID comes first, or the smallest
agent ID if no human contributed. The row shows the highest count.
`explainAgreement(ledger, id)` returns the member IDs and individual counts.

## Readers and writers

`readLedger(repo, revision, { threshold })` reads both blobs at one revision.
The cache uses calculation version, repository, both blob IDs and threshold. Each caller receives
a private copy. Reads calculate legacy
intake in memory without touching the repository. `waiting` contains marked
picture rows whose creations have yet to arrive. These cannot be targeted.

`changeLedger(repo, author, decide)` takes the memory writer lock. Its callback
receives the operations including intake and the original picture. Return
the operations from `decideCommand` or `decideMessage`.
All IDs behind a targeted row are selected before the write. A concurrent
change to either file requires a fresh decision, with at most three attempts.

The facts preview and plan use `previewAgreementRecords` (the exported name
of `renderAgreementsTarget`). Pass both original files, records containing
`source.sessionId`, `source.messageId` and `source.sentAt` from the transcript,
and the policy. The extraction date cannot stand in for a send time.
`new` means an instruction, `reaffirm` reports a breach and `propose-retire`
carries a reason. Instruction replay checks every prior new or again with
matching key and wording. For a new proposal the exact rule ID takes priority.
A second report of the same message and subject also repeats a rule when
one quote contains the other. A different rule can come from the same message.
Only the person can change a rule, through `/agreements`. The memory tool
edits notes. Background extraction can add a new rule or record a breach.
A repeat does nothing. Old proposals for edits remain readable and cannot
change the ledger. When the person requests a lasting change, the conversation
shows which rule remains in force and how to change it.
A rule without a subject covers everything. A shared instruction word
triggers a check for a change before the learner considers a new rule.
Two devices working offline can each learn a contradictory rule. Both
remain visible after sync until the person resolves them in `/agreements`.
A conflict leaves a question for the person. Its optional `target` identifies
the rule in doubt even if a retry uses a different subject. A new or changed
rule on that matter needs a later message from the same speaker. A missing
subject or an incorrect quote can still be corrected on the original turn.
A source stores at most 240 characters of masked text. In new sources and refusals,
`span` gives the first start and exclusive end in UTF-16 units in the masked,
normalized message, followed by the start of each additional occurrence.
Only the occurrences themselves count toward overlap.
Breach and proposal replay check all members of
the targeted row. A drop blocks older instructions for every wording in
that ID's operations, including wording a merge hides from view.

The default limit is 128 shown live rows. Only an instruction increasing
that number beyond the limit can evict. The oldest untouched agent-only row
with zero count and no proposal makes room. If none qualifies, the log records
a refusal. The same message may succeed later. Commands, breaches and sync
can exceed the limit.

## Released pictures and recovery

Each live row carries `log: s` for a structured rule or `log: l` for a
literal rule. Such rows wait for a missing creation and never become sightings.
A released rewrite strips those keys. Every distinct unmarked row becomes a
sighting unless superseded. A drop applies only to its ID. An independent
released rule with the same words survives. A correction excludes its
superseded sighting from the count, the rule and all clock calculations.
A missing creation date means the Unix epoch. The earliest creation day wins.
For released wording, compare the last day, count and text in that order.
If a person wrote any copy, only their copies compete for wording and scope.
An agent copy can still contribute to the count.

The first logged `add` or `new` fixes the target, exceptions and end for that
ID. Later operations can change the words before those fields. This holds
even if the writer saw only a released copy while the log was missing.
Restoring a released rule without an `add` or `new` leaves its text literal.

Each message decision includes `used` operations for its rule ID and the released
ID of its wording. The picture draws EVENT receipts from the log. Intake adds
any missing receipts from older writers. Rules created here deduplicate by
operation, ID and message key alone. In the same conversation a structured
rule recorded first blocks its literal twin unless this version already
recorded that message on the twin. In reverse order or across conversations
both rules can count it.

Each direct `used` receipt binds the digest of rule ID, session ID and message ID to
the send time in `sent`. Compatibility receipts for another ID have no time.
An older message operation without this binding stays uncertain, even if
another session recorded the same message ID at the requested time.
A released session and message receipt can still identify a released rule
when no competing operation exists. A date alone cannot identify a session.
A released receipt remains uncertain if another rule could own it through
an earlier wording or a picture still waiting for its log.
Source lines identify speakers for explanation only and do not establish a rule.

Writers read HEAD, the index and the working tree. They collect log lines
and EVENT receipts before taking over eligible rows. They finish a
cut line before deciding, including a CR missing its LF. A private Git index
holds the two verified blobs. A change to either input or HEAD requires a
fresh decision. A command that fails before advancing HEAD leaves no request
to replay. Once HEAD moves, the command has succeeded, even if the checkout
update fails. Readers use the requested commit and never repair files.

Before a ledger write, ordinary facts planning or sync capture, the writer
checks the checkout under the memory writer lock using a fresh repository.
Before moving HEAD it syncs a marker in this worktree's Git directory.
The marker records both commits and the index and file identities for both
paths. Recovery checks the checksum and the current commit. It finishes
only the recorded checkout and removes the marker last. If a comment was
appended to the list, settlement carries it forward with the committed
rows and flags. Replacing the marker keeps the original inputs and covers
both outcomes of the next HEAD update.

A missing, damaged or stale marker cannot authorize an index change.
The writer names staged changes so the person can commit or unstage them.
Even a released facts plan supplies only input for a new save. It cannot
claim a staged entry. Missing EVENT receipts can be copied back to the
working list without staging it. Removing a line does not retire a rule.

There is a window after HEAD moves and before the index catches up. A plain
`git commit` can include the staged reversal. After a crash, `git commit -a`
before settlement can also commit older files. Those operations remain in
history. Devices that have them can bring them back by sync.

A mixed facts batch commits its messages first. The ordinary facts transaction
then carries the batch receipt and saves only ordinary paths in its plan.
Without ordinary facts the ledger commit carries the receipt. A retry between
the two commits decides the messages again under the repetition rules.
An extraction left by a released version without a saved plan is discarded.
Its conversation stays queued for fresh extraction.
For a released plan, the saved picture supplies the decided rows and EVENT
receipts even without a send time. A saved rewording names the digest of the
sighting it supersedes on every device, even when its message date is earlier.
The ordinary transaction retains its ownership checks and may report a dirty
parent if a note has moved.

Damaged rows and headers remain available for repair in the picture.
Doctor reports their physical line numbers without quoting the contents.

`episodes` identifies current flags, proposals, evictions and refusals.
The adapter groups pending episodes by wording and records only the keys
actually delivered on that device. A crash between delivery and recording can
repeat a notice. A damaged record is renamed and reported by doctor.
An acknowledgement or drop starts a new
flag episode even if the count never falls below threshold on this device.

## Held questions

A refusal about a missing subject, a missing limit or a conflict stores a
masked excerpt of up to 240 characters. Unquoted refusals remain in the list.
Only a normal completion with visible answer text qualifies. After the first
eligible reply, the program shows the speaker up to three
questions, newest first. A statement waits until the local clock reaches
its timestamp. The program writes one `asked` line under the memory lock
after display. The reply finishes independently. If the writer is busy, the
next eligible reply tries again. After display, a local directory marker
under runtime notices records the IDs, day and time before Git publication.
All windows check under the writer lock. After a failed save the next reply
or session start checks the log for every displayed ID at the marker's
exact local date and timestamp. The IDs can span several lines. If any ID
lacks that date and time, recovery saves the entire original batch before
clearing the marker. This preserves the time used to accept a later answer
and to space notices. A crash before marking or failure of both writes can
allow another display.
The local calendar day covers the whole memory. The next batch also needs
at least 20 hours since the last recorded display. Each question gets at most
two distinct days. Offline devices can repeat a question until they sync.
After sync each counts the union of days for each ID. Several displays
on one date count as one day for that question.

Anyone who can run commands on the device can answer. Senpi requires
`device_admin` for remote slash commands and never runs agent messages as commands.
If two disconnected devices answer differently, both answers survive sync.

Questions stay out of the prompt. The display time in `at` lets the writer
check that the speaker answered later. A day alone counts against delivery
limits but cannot establish that order. Questions expire after 14 days.
`/agreements drop question <id>` records a no keyed to the original message.
Other reports of that proposal cannot turn it into a rule.
`/agreements answer <id> <complete new rule>` adds the supplied project rule
and records the answer in one commit. Replace the entire placeholder,
including the brackets. A bracketed placeholder alone leaves the question open.
Both numbered commands close only that proposal and its aliases in the same message.
An unnumbered addition still closes earlier nonconflict questions with the
same speaker and normalized instruction body, regardless of subject.
Existing rules still require manual edits.

When reading older logs, an explicit no or task-only answer has an `answer` with result `no`.
The latest no from that speaker excludes earlier reports of the same
instruction and subject, including reports that lack a subject. A conflict
or decline also excludes other reports of the same proposal in its message.
A replacement and the retirement it caused count together. A historical rule answer records result `rule` in the same
commit, including when another reporter already saved that reply. A
retirement or replacement closes a conflict by target ID. Released
readers edit the picture and leave the log alone.
