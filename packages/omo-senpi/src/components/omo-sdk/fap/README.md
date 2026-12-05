# Foreign thread delegation (first-party thread SDK)

This opt-in branch of the plugin SDK's `threads` namespace is for a **script principal**. It does not issue a connector principal or change the agent-session gate. The smaller `omo-ai/sdk` entry and the standalone thread compatibility facade do not serve it. Ordinary native addresses keep their meaning except for the reserved `fap:` prefix (case-insensitive, after trimming).

Point the script process's `OMO_SDK_FAP_CONFIG` at an **absolute path to an owner-controlled JSON file**. This local-host integration requires POSIX ownership checks. Provision the file exclusively with mode `0600` in a `0700` operator-owned directory; the SDK reads it but never writes a secret. The file must belong to the effective process user and have no group or other permissions. Same-UID scripts are mutually trusted at the OS level. Set these keys:

| Key | Meaning |
|---|---|
| `bun`, `cli` | Absolute paths to the installed Bun executable and the installed `omo-harness/scripts/cli.ts`. |
| `home` | Absolute path to the FAP host's home, containing its installed drivers and access policy. Use a dedicated home if the harness must not reach personal files. |
| `state_dir` | Absolute path to an **existing** directory. Every participating FAP client must use the same store for writer exclusion. |
| `harnesses` | Array of allowed installed foreign driver IDs; `omo` is not a foreign driver. |
| `default_harness` | Optional ID in `harnesses`, used on a create with `writes` or `json_schema` but no `harness`. Without it, that request is `unsupported`. |
| `preset_ceiling` | Optional maximum SDK preset: `read-only` (default), `accept-edits`, `auto`, or `full-access`. The SDK uses the native permission ordering (`auto` is not comparable with `accept-edits` or `read-only`); the host also enforces its own ceiling. |
| `status_key` | An installation-specific, cryptographically random 32-byte key encoded as 64 lowercase hex characters. Keep it private and stable across consumer restarts. |
| `access_config` | Optional absolute path to the host's access policy, otherwise its environment-selected or default file. |

The policy, paths, driver installation and store are trusted operator assets, not files in an untrusted workspace. Secure their parent directories too. A script's `createOmoSdk({ env, home, uid, ... })` does not select this configuration. The SDK invokes the CLI without a shell, in the CLI's directory, without the script environment or account tokens. Driver lookup uses the Bun directory, the host home's `.local/bin`, and system bin directories. As with a native harness, an installed driver is trusted executable code; this API is not an OS sandbox.

```ts
const result = await sdk.threads.create({
  harness: "codex",
  permission_preset: "read-only",
  writes: ["fixture/resource"],
  json_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  prompt: "Inspect the fixture.",
  idempotency_key: "fixture-inspection",
})
if (result.kind === "ok" && result.delivery_id) {
  const { thread, delivery_id } = result
  // Persist this pair if a later consumer needs the event.
  const event = await sdk.threads.read({ thread, delivery_id })
  // `pending`, or a terminal status for event.thread and event.turn_id. No transcript.
  await sdk.threads.send({ thread, message: "Inspect the next fixture.", delivery: "follow_up" })
  // Once the work is finished:
  await sdk.threads.close({ thread })
}
```

The host implements actual driver selection, schema validation, its access ceiling, idempotency and exclusive `writes` admission/release. This SDK slice requires an explicit permitted preset and an explicit `follow_up` send; it does not translate the native `workspace` or `ask` presets. Create accepts only the fields shown above plus `model`; `prompt`, `writes`, `json_schema`, `model` and the idempotency key are optional. Unsupported call options and native-only fields refuse before host invocation.

File claims require existing, singly linked regular files inside the workspace. The SDK resolves symlinks and filesystem casing before handing the host a canonical absolute key; `..`, escaping paths and unresolved files are refused. A non-file resource must be explicit, for example `ref:branch/topic` or `ref:owner/repo#123`. These are **cooperative claims**, not filesystem locks. Direct FAP clients must use the same canonical keys: the installed host compares strings and cannot detect a direct caller that claims another spelling of the same file. The SDK does not keep a second ledger.

The admitted schema subset is `type`, `properties`, `required`, boolean `additionalProperties`, `items`, scalar `enum` and `const`, `title` and `description`, up to 32 KiB of JSON and 12 nested schemas below the root. All other assertions and all `$ref` values are refused at admission. An individual driver may further restrict this subset.

The SDK records mutation authority **in the creating root only**, based on the host's actual create reply, never on the OS user, a name, or possession of a returned ID. A raw UUID is a native address, not a foreign control. Host mutation keys are scoped to the root; repeat a possibly interrupted create on the **same root** with its original key. Losing that root loses send/close authority; a trusted operator can recover unfinished work through the host. Disposing a root does not kill work or drop a writer claim.

Completion replay is a separate read-only capability. While the thread is open, a receiver holding `(thread, delivery_id)` can query **that turn alone**, including on a fresh script root with the same installation key and concrete store. At create/send, the SDK verifies the host's `result_path` is the documented per-turn result under that store. Read checks that write-once result's turn ID and the host's authoritative close record. It never scans the thread's events or requests its transcript. It returns `{ kind, thread, turn_id, status }`; a host success with missing or failed required structured output becomes `status: "error", reason: "structured_output_invalid"`. Replies, structured values and error text stay in the host. Consumers should atomically record `(thread, turn_id)` with their own downstream effect: replay is not an exactly-once callback. Close, key rotation or store replacement invalidates receipts even on an existing root. A missing receipt never becomes a transcript read.

This is a snapshot query, not a wait or subscription. The SDK does not publish a completion event, provide an `ended.at` timestamp, or resume a consumer. Keep status receipts out of logs.
