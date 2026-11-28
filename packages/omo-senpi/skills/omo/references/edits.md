# Edits, receipts and undo

Every change goes through one path: check, show, ask, write, hand over the receipt. The SDK picks the file, keeps its comments and untouched keys, writes a backup, and answers a receipt. Never change a configuration file with a file tool: that skips the check, the backup and the receipt.

## The four files

| `file` | What it is | Paths it takes |
|---|---|---|
| `omo_project` | This project's omo configuration. | `categories.<name>.<key>`, `agents.<name>.<key>` |
| `omo_user` | The user's omo configuration: every project on this machine. | the same |
| `engine_project` | The engine's settings for this project. | `engine:<key>` |
| `engine_global` | The engine's global settings: every project. Refused (`not_editable_here`) when the desktop app launched this engine; the app's own settings change it then. | `engine:<key>` |

"This project's configuration" means a project file. When the user has not said which, ask: the user's own file changes every project they have.

## The sequence

**1. Check, and write nothing.** Show the current value first with `explain`.

```js
const edits = [{ path: "categories.quick.model", value: "provider/model-id" }]
const preview = await sdk.config.check({ edits: edits.map((e) => ({ ...e, scope: "project" })) })
```

`scope` is `"project"` for a project file and `"user"` for `omo_user` or `engine_global`.

**2. Show every finding, then ask.** Blocks first, each with its `message` and `next_action`, then the exact change: file, key, old value, new value. With no findings, still say what will change and ask.

**3. Write only after a yes.** `reviewedEdit` checks again and then writes, so a file that changed while the user was deciding is caught:

```js
const result = await omo.reviewedEdit(sdk, {
  file: "omo_project",
  edits,
  acknowledge: ["deep_low_changed"], // only block rules the user accepted, by name
})
```

**4. Report by `kind`.**

| `kind` | Meaning | Do |
|---|---|---|
| `edited` | Written. `receipt` and `findings` are in the answer. | Hand the receipt to the user. |
| `blocked` | Nothing written. `blocking` lists the block rules not acknowledged. | Show them: this is step 2 again, not an error to retry around. |
| `unchanged` | The file already held those values. Nothing written, no backup. | Say so. |
| `refused` | Nothing written. `step` is `"check"` or `"edit"`; `error` has `code` and `next_action`. | See the codes below. |

A "no" from the user ends it: nothing was written and no backup exists.

## The receipt

```js
// { id, file, before_sha256, after_sha256, changed_paths, findings, created }
```

It names the file by its kind, the keys that changed and both digests; it holds no path. Give it to the user whole and keep it in a variable for the rest of the conversation, because "undo that" refers to it. `created: true` means the edit created the file, and its revert removes it.

## Undo

```js
const undone = await sdk.config.revert({ receipt })
// { kind: "ok", value: { reverted: true, sha256 } }: sha256 equals the receipt's before_sha256
```

`revert` puts back the exact bytes the file had, and only while the file is still as the edit left it:

| Code | Meaning | Do |
|---|---|---|
| `changed_since_edit` | The file changed after the edit; a revert would throw that change away. `details` has the expected and actual digests. | Tell the user. Read the key with `explain` and offer a new edit back to the old value instead. |
| `backup_missing` | The backup is gone. | Report it; offer a new edit back to the old value. |
| `backup_mismatch` | The backup no longer holds the file as it was. | Report it; do not restore anything. |
| `receipt_not_found`, `receipt_mismatch` | No edit record matches, or the receipt was altered. | Pass the receipt exactly as `edit` answered it. Without one, offer an ordinary edit back to the value the user names. |

## Refusals from a write

| Code | Meaning | Do |
|---|---|---|
| `policy_blocked` | A block rule the request did not acknowledge; `details.findings` names it. | Show the findings and ask (step 2). |
| `path_not_allowed` | The path is not routing or a typed engine setting, the name is not a builtin category or agent, or an `engine:` path was sent to an omo file (or the reverse). | Pick the right file and path; a key the SDK does not handle is changed by the user by hand. |
| `invalid_value` | The value does not have the key's shape. | Pass a model id, a list of them, a token, or a value of the setting's type. |
| `invalid_config` | The file would not load as the edit leaves it; `details.diagnostics` counts the problems by kind. | Tell the user; they fix the file by hand, then edit again. |
| `not_editable_here` | The file is the desktop app's to change here. | See [desktop-settings.md](desktop-settings.md). |
| `symlink_refused` | The file, or a directory above it, is a symlink. | Tell the user; they edit the real file by hand. |

For any other code, do what its `next_action` says.

## One thing per edit

One category or agent per edit, each with its own check, yes and receipt. Several keys of the same category, or the keys of one engine feature (both compaction keys, for instance), belong in one edit. Several categories do not, even when the user asks for all of them at once: do them one after another.
