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

Each rule has a ten-digit hexadecimal ID. A human add chooses a random ID.
An extracted instruction uses the first ten hexadecimal digits of SHA-256 of
the JSON array of normalized wording and the message key. The key encodes
the message ID and sent milliseconds as a JSON array. A fork carrying the same
message has the same key. A missing send time prevents admission. Wording
includes the complete suffix. Targets and exceptions keep their punctuation during comparison.
A released row without a suffix keeps its ID. With a suffix its ID becomes the first
ten hexadecimal digits of SHA-256 of the JSON array of the released ID and the
canonical suffix without the separating space. A released rewording may have kept
an earlier ID. In that case a separate `released` operation binds the migrated ID
to that earlier ID for receipt and notice lookup. When several migrated rules
share a released ID, a released receipt prevents replay on all of them.
Explain reports the match as uncertain. A released announcement suppresses
none of their flags, so a flag may repeat after sync.
Invisible and control characters in quoted fields use JSON Unicode escapes
in storage and on display. Copying a listed rule preserves its fields.
Older writers can combine distinct targets such as `docs` and `docs!`.
Ship #17790 and C4 together before enabling writes with suffixes.

`project(ops, { threshold })` orders a rule's operations by time and then by
canonical line in code units. The last human decision wins. Retire keeps the
author and wording. A later instruction can reactivate it. Drop clears observed
counts and removes the rule from view. A later restatement of a dropped ID
can bring it back as an agent rule. A breach can reword an agent rule and
keeps its target, exceptions, end and scope. A proposal to retire is informational.

A rule counts distinct breach keys left after acknowledgements and drops,
plus the uncovered part of the largest migrated count. Counts saturate at
1,000,000 on input, calculation and output. An eviction that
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
the complete result of `decideCommand` or `decideMessage`, including receipts.
All IDs behind a targeted row are selected before the write. A concurrent
change to either file requires a fresh decision, with at most three attempts.

The facts preview and plan use `previewAgreementRecords` (the exported name
of `renderAgreementsTarget`). Pass both original files, records containing
`source.sessionId`, `source.messageId` and `source.sentAt` from the transcript,
and the policy. The extraction date cannot stand in for a send time.
`new` means an instruction, `reaffirm` reports a breach and `propose-retire`
carries a reason. Instruction replay checks every prior new or again with
matching key and wording. Breach and proposal replay check all members of
the targeted row. A drop blocks older instructions for every wording in
that ID's operations, including wording a merge hides from view.

The default limit is 128 shown live rows. Only an instruction increasing
that number beyond the limit can evict. The oldest untouched agent-only row
with zero count and no proposal makes room. If none qualifies, the log records
a refusal. The same message may succeed later. Commands, breaches and sync
can exceed the limit.

## Released pictures and recovery

The picture has one released-format row per live ID, permanent
`<!-- agreement-id: <id> -->` markers and `<!-- agreement-event: <digest> -->`
receipts. Each accepted message supplies released digests for its ID and
the released ID of the resulting wording. The session ID is used to create
these digests at admission and is absent from the log.

Source lines identify speakers for explanation only and do not establish a rule.
The first write with no other log operations or markers imports existing receipts as `used`.
Only those receipts can suppress messages on migrated IDs. Unmarked rows
without a logged creation become `seen`, except stale agent rows matching
dropped wording. Missing since dates use the Unix epoch. Marked rows survive
unchanged while their creations are missing. A later drawing replaces edits
made by released clients to a logged rule.

The command writer saves a private recovery plan under Git metadata before
publishing either file. The next command finishes an interrupted plan first.
Facts plans use `agreementLogVersion: 1` and store both pre- and post-image
identities. This is distinct from the released `agreementEventVersion`.
Recovery keeps current log bytes, appends missing lines from the other images,
collects markers and receipts from all three pictures, takes over eligible
rows and draws again. For a released plan the saved picture supplies the
decided rows and EVENT receipts even when the source has no timestamp.

Writers include log lines from HEAD, the index and the working tree. They
refuse a staged edit outside the saved plan. A private Git index holds the
verified blobs for the commit. HEAD advances only from the revision read.
A journal under Git metadata lets the next reader, writer or sync capture
settle an interrupted publication before using the checkout. A receipt proves
a commit happened. Recovery checks the log and note contents at HEAD too.

When a mixed batch meets a newer monthly note, recovery compares the original,
planned and current line counts and appends only missing occurrences.
If that note has an uncommitted edit, recovery
publishes the agreements alone. The batch receipt waits for the notes.
Damaged rows and headers remain available for repair in the picture.
Doctor reports their physical line numbers without quoting the contents.

`episodes` identifies current flags, proposals, evictions and refusals.
The adapter groups pending episodes by wording and records only the keys
actually delivered on that device. A crash between delivery and recording can
repeat a notice. A damaged record is renamed and reported by doctor.
An acknowledgement or drop starts a new
flag episode even if the count never falls below threshold on this device.
