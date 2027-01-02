# CLI Reference

Complete reference for the published CLI package. During the rename transition, both package names work:

- `oh-my-openagent` (preferred package name)
- `oh-my-opencode` (compatibility package name)

Plugin registration inside `opencode.json` prefers `oh-my-openagent`.

## Bin Commands

All published packages expose the same compiled CLI with these bin entries:

- `omo-agent-toolkit` (short name, recommended in docs and prompts)
- `oh-my-openagent` (preferred package-matching name)
- `oh-my-opencode` (legacy compatibility name)
- `lazycodex` (Light edition shortcut; install defaults to `--platform=codex`)
- `lazycodex-ai` (Light edition shortcut; install defaults to `--platform=codex`)

The former `omo` bin was removed from these packages in this major release. The name now belongs to the OmO Native edition:

| Bin | Package | Channel | What it is |
| --- | --- | --- | --- |
| `omo` | standalone binary | `curl -fsSL https://get.omo.dev/install.sh \| bash`; Windows: `irm https://get.omo.dev/install.ps1 \| iex` | Launches the pinned senpi release with the full OMO extension loaded. The npm package `omo-ai` is still at 5.1.164. See the [omo-ai publishing runbook](./omo-ai-publishing.md). |

The `omo-agent-toolkit` npm bin stays with the wrapper packages above; `omo-ai` never declares it.

### `omo login`, `omo logout`, `omo whoami` (OmO Native)

`omo login` signs this computer in to OmO from the terminal with a device code. It is the route for a computer that has no OmO desktop app: a server, a container, or a machine you reach over SSH. Nothing has to open on that computer. You approve the sign-in in a browser on any other device.

```bash
omo login
```

```text
Open <verification URL>
User code: <code>
Matching code: <code>
```

1. Open the URL on a phone or another computer and sign in to your OmO account there.
2. Approve the sign-in on that page, using the codes the terminal printed.
3. The terminal waits for the approval, then prints `Signed in to OmO as <email>.`

The code expires. If it does, or the approval is denied, omo says so and you run `omo login` again for a new code. `Ctrl+C` cancels the wait.

| Command | What it does |
| --- | --- |
| `omo login` | Device-code sign-in |
| `omo login --device` | The same, stated explicitly |
| `omo login --no-browser` | The same, and never opens a browser |
| `omo login --replace` | Replace this computer's earlier device without asking (for scripts) |
| `omo login --device --api <url>` | Use another OmO API origin. Setting `OMO_SERVICE_API_URL` does the same and also works with plain `omo login`. omo prints `OmO API: <url>` before any code when the origin is not the default |
| `omo whoami [--api <url>]` | Print `Signed in to <api> as <email> (<device name>).` or `Not signed in.` |
| `omo logout [--api <url>]` | Sign this computer's device out on the service and remove the stored credentials and device keys |

While OmO accounts are not open to everyone, these are the only forms of `omo login`. Any other argument is refused with a message that names the device-code route. That includes `--api` without `--device` or `--no-browser`. The service's approval page decides who may sign in.

**One computer is one device.** The device is registered under the machine's name (on macOS the local host name), without a trailing `.local`.

- A computer that is already signed in is not registered twice. This covers a stored sign-in and a device held by the OmO desktop app on the same computer. `omo login` stops and tells you to run `omo logout` first.
- If the service reports that this computer already has a device, an interactive terminal asks whether to replace it (default No). A script passes `--replace`. You approve the replacement on the service's page, which then signs the earlier device out, and omo prints its id.
- If your account is at its device limit, an interactive terminal lets you choose a device to remove. A script is told to run `omo login` in an interactive terminal.
- `omo logout` signs the whole computer out, including the OmO desktop app when it shares this sign-in.

**Where the sign-in is stored.** The credential goes into the operating system's credential store and is never written to a file:

| Platform | Store |
| --- | --- |
| macOS | Keychain |
| Linux | Secret Service (libsecret with an unlocked keyring) |
| Windows | Credential Manager |

A Linux machine with no Secret Service keyring, or with a locked one, cannot store the sign-in: omo reports the store as unavailable or locked and saves nothing. A Mac whose login keychain stays locked can use OmO's own keychain; see [`omo account store`](#omo-account-store-macos-opt-in) below.

**Upgrading from a legacy sign-in.** An older build saved credentials in `~/.omo/credentials.json`. When omo finds and removes that file, an interactive session asks you once to review your devices and run `omo login` again. Commands, scripts and redirected sessions remove the file silently. There is no reminder on a later launch.

Deleting the file does not sign the old device out on the service. Review the devices on your account and revoke any affected device. If you are already signed in on this computer, follow the `omo logout` instructions above before signing in again.

If the credential store fails while `omo logout` reads it (a locked or stalled keyring), the command stops after that one store call: nothing is cleared, the message says the store could not be read, and the exit code is 9 (native storage failure), the same code `omo account` uses for a storage failure. Nothing else about the stored sign-in changes; run `omo logout` again once the keyring answers.

Before it prints a code, `omo login` checks that the OmO service answers, so an unreachable service fails at once.

When the sign-in completes, omo turns remote sessions on for this device. See [Set up a device](./remote-sessions.md#set-up-a-device).

### `omo account` (OmO Native)

`omo account show [--account <id>]`, `adopt [--replace]`, `token`, `export`, and
`forget` share the OS-keychain sign-in used by `omo login`. This machine interface
accepts credentials on stdin for `adopt` and writes JSON replies on stdout;
diagnostics go to stderr.

| Exit | Outcome |
| --- | --- |
| 0 | Success |
| 1 | Other operation failure |
| 2 | Invalid arguments or credential input |
| 3 | Adopting a different device requires `--replace` |
| 4 | Signed out |
| 5 | Session ended; the JSON reply includes the refusal code |
| 6 | Refresh outcome uncertain; retained credentials must not be replayed |
| 7 | Keychain locked: `{"keychain":"locked"}` |
| 8 | Keychain unavailable: `{"keychain":"unavailable"}` |
| 9 | Native storage failure or timeout: `{"error":"store-unavailable"}` |
| 10 | Signed out by an explicit `omo logout` on this machine |
| 11 | The unlocked store refused to delete the sign-in: `{"keychain":"delete-refused","osStatus":<code>}` (`osStatus` when the store reported one); remove the `omo-cli` item by hand (Keychain Access on macOS) |
| 12 | The account has not accepted the current Terms: `{"terms":"not_accepted"}`. The sign-in is kept; accept the Terms on your OmO account page, then retry |

When you start `omo` in a terminal, it may ask you to review updated Terms. It shows the summary the service sends and links to the Terms of Service and the Privacy Policy. Pause, press Down or Tab, then Enter to **Accept** for the account shown on all its devices. Every other key keeps **Later**, and `omo` asks again at the next start.

`omo account show` prints one JSON object and does not refresh the sign-in. A signed-in object includes `refreshState`:

- `ok` means the stored sign-in has no refresh fence.
- `uncertain` means a protocol-2 refresh attempt is still eligible on this boot: its deadline has not passed and the recovery clock still matches.
- `expired` means the stored fence is `uncertain` and recovery can no longer be proved. That is no `refreshAttempt`, an attempt whose state is `exhausted`, or an attempt the recovery clock rejects because the deadline passed, the machine rebooted, or the clock itself is unavailable. `signedIn` stays true and the exit code stays 0. The keychain item is not rewritten.

#### `omo account store` (macOS, opt-in)

`omo account store status|enable|disable [--discard]` manages OmO's own keychain for a Mac whose login keychain stays locked. That happens when another macOS user holds the screen, or when nobody is signed in and omo runs over SSH or as a background service. The default stays the login keychain; nothing switches stores on its own.

- `enable` creates `~/Library/Application Support/OmO/credential-keychain/`: a `0700` folder holding the keychain and its random key (`0600`), excluded from Time Machine. If the login keychain holds a sign-in omo can read without a dialog, it is copied, read back, the store is activated, and only then is the login copy removed. If the login keychain is locked, the store starts empty and `omo login` signs in to it.
- `disable` copies the sign-in back to the login keychain, reads it back, deactivates the store and erases it. It refuses and changes nothing while the login keychain is locked. `--discard` erases the store without moving anything back, and only when signed out (`omo logout` first). A damaged store (one omo refuses) is turned off by `--discard` and its folder is left for you to delete.
- `status` prints `{"store":"omo"|"login","state":"absent"|"inactive"|"active","path":...}`. A store folder this user cannot read (for example one whose mode was changed to `000`) is `{"store":"omo","state":"unreadable","path":...,"error":"store-unreadable"}` with exit 9 and the fix on stderr; it is never reported as the login keychain.
- `disable` against a login keychain that is missing or cannot be written (a user who never logged in at the screen has none) refuses the same way as a locked one: nothing is changed and the store stays in use.

While the store is active, the CLI, the desktop runtime and the device service use it for every read, write and refresh, with no keychain dialog. the sign-in never touches the login keychain, and omo never changes the keychain search list or the default keychain. A damaged store (wrong owner or mode, a symlink, a bad key) is refused by name and never falls back to the login keychain. That includes a store folder this user cannot read: every account read and write refuses with the folder's path (`omo account show` and `omo account token` exit 9 with `{"error":"store-unavailable","store":"omo"}`, `omo whoami` prints the refusal), and the user never appears signed out. `omo doctor` prints a `credential store` line when the store exists.

Trade-off: the key sits beside the keychain with owner-only permissions. Other macOS users cannot read it. Anything running as you can, and a backup or disk image taken without FileVault exposes the sign-in; other backup tools copy the key and the keychain together. A restored Mac needs `omo login` again. An OmO desktop app older than this protocol keeps using the login keychain, so update it too.

After a storage failure, the command reports that failure without another store
read. Native operations are still awaited: there is no additional command
deadline or forced process termination. A native timeout can therefore still
take approximately 25 seconds, but the error handler does not repeat that wait.

### `omo telemetry` (OmO Native)

`omo telemetry off|on|status` reads and writes the one persisted telemetry switch: `telemetry.enabled` at the top level of `~/.omo/omo.jsonc` (`omo.json` when only that exists; a missing file is created with owner-only permissions). `off` turns telemetry off in every OmO product (the CLI, OmO Desktop and the engines it runs, the OpenCode plugin and the Codex adapter), and no project file, profile or consent answer turns it back on; `on` sets the key to `true`; `status` prints it. The edit changes only that value, so comments and the rest of the file stay as written. Exit codes: 0 done, 1 the file could not be parsed, read or written (it is left unchanged), 2 usage. It works offline and starts no engine.

## Basic Usage

```bash
# Display help (preferred package)
bunx oh-my-openagent

# Compatibility package
bunx oh-my-opencode
```

## Commands

| Command | Description |
| --- | --- |
| `install` / `setup` | Interactive setup wizard |
| `uninstall` / `cleanup` | Remove managed Codex Light state |
| `doctor` | Installation health diagnostics |
| `run <message>` | Non-interactive OpenCode session runner with completion enforcement |
| `get-local-version` | Show current installed version and check for updates |
| `refresh-model-capabilities` | Refresh cached model capabilities snapshot from models.dev |
| `config migrate` | Migrate legacy OMO configuration into the unified config at `~/.omo/omo.jsonc` (`--dry-run` prints the transform/backup plan without writing, `--json` emits a machine-readable report) |
| `worktree-sweep` | Report (and optionally remove) stale linked git worktrees: SWEEP when merged into the default branch and clean, KEEP when locked/external/unmerged/dirty or when it is the worktree the sweep was started from, PRUNE when the path is gone. Dry-run by default; `--apply` removes with `git worktree remove` (never forced) and prunes; `--older-than <days>` adds an age fallback, `--repo <path>` is repeatable, `--json` emits machine-readable output |
| `ulw-loop [args...]` | Pass arguments through to the Codex LazyCodex ulw-loop CLI |
| `update` | `lazycodex` / `lazycodex-ai` bins only: refresh the installed Codex Light edition in place (`--dry-run`, `--repo-root <path>`) |
| `boulder` | Inspect boulder work-state (active plan, current-task timing, session count); supports `-d/--directory`, `-w/--work-id`, and `--json` |
| `version` | Show CLI version |
| `mcp oauth` | OAuth token management for MCP servers |

---

## install

Interactive installation tool for initial setup.

### Usage

```bash
bunx oh-my-openagent install
```

### Options

| Option | Description |
| --- | --- |
| `--no-tui` | Run in non-interactive mode (requires all needed options) |
| `--platform <value>` | Install target edition: `opencode` (Ultimate, default), `codex` (Light), or `both` |
| `--claude <value>` | Claude subscription: `no`, `yes`, `max20` (Ultimate only) |
| `--openai <value>` | OpenAI/ChatGPT subscription: `no`, `yes` (Ultimate only) |
| `--gemini <value>` | Gemini integration: `no`, `yes` (Ultimate only) |
| `--copilot <value>` | GitHub Copilot subscription: `no`, `yes` (Ultimate only) |
| `--opencode-zen <value>` | OpenCode Zen access: `no`, `yes` (Ultimate only) |
| `--zai-coding-plan <value>` | Z.ai Coding Plan subscription: `no`, `yes` (Ultimate only) |
| `--kimi-for-coding <value>` | Kimi For Coding subscription: `no`, `yes` (Ultimate only) |
| `--opencode-go <value>` | OpenCode Go subscription: `no`, `yes` (Ultimate only) |
| `--bailian-coding-plan <value>` | Bailian Coding Plan subscription: `no`, `yes` (Ultimate only) |
| `--minimax-cn-coding-plan <value>` | MiniMax Coding Plan through minimaxi.com: `no`, `yes` (Ultimate only) |
| `--minimax-coding-plan <value>` | MiniMax Coding Plan through minimax.io: `no`, `yes` (Ultimate only) |
| `--vercel-ai-gateway <value>` | Vercel AI Gateway: `no`, `yes` (Ultimate only) |
| `--codex-autonomous` | Default for Light/Both installs: writes `approval_policy = "never"` and `sandbox_mode = "danger-full-access"` (and removes a legacy top-level `network_access` key) unless `--no-codex-autonomous` is passed; passing this flag explicitly is redundant |
| `--no-codex-autonomous` | Leave existing Codex permission settings unchanged when installing Light or Both |
| `--skip-auth` | Skip authentication setup hints |

When using either the `lazycodex` or `lazycodex-ai` bin alias, `install` defaults to `--platform=codex`. These are npm bin aliases. The separate LazyCodex repository identity does not change the Codex config, which uses marketplace `sisyphuslabs` and plugin `omo`, enabled as `omo@sisyphuslabs`, with the marketplace source set to the local built cache under `~/.codex/plugins/cache/sisyphuslabs`.

Subscription flags (`--claude`, `--openai`, etc.) only apply when `--platform` is `opencode` or `both`. They are rejected under `--platform=codex` because the Light edition does not write OpenCode model config. `--codex-autonomous` and `--no-codex-autonomous` only affect installs where the selected platform includes Codex.

### Telemetry and opt-out

Anonymous telemetry uses PostHog. The once-a-day activity events are keyed by a SHA-256 hash of the identifier the operating system assigns to the computer (macOS hardware UUID, Linux `/etc/machine-id`, Windows `MachineGuid`, behind a fixed OmO prefix), and also carry `install_hash`, the SHA-256 hash of a random install id created on the computer, with `id_scheme` naming which one is the distinct id. Without a readable system identifier, or with `OMO_TELEMETRY_DEVICE_ID=off`, the install hash is the distinct id. Two streams exist:

- `omo_daily_active`: fired by the main plugin when it loads (`reason: "plugin_loaded"`) and by `oh-my-openagent run` (`reason: "run_started"`).
- `omo_codex_daily_active`: fired by `omo-agent-toolkit install --platform=codex` or `--platform=both` (`reason: "install_completed"`) and by the Codex plugin's `SessionStart` hook on every Codex session (`reason: "session_start"`). Both sources share the same UTC-day deduplication, so daily/weekly/monthly active counts reflect real Codex usage, not just install events.

The one persisted opt-out for every product is `"telemetry": { "enabled": false }` at the top level of `~/.omo/omo.jsonc` (`omo telemetry off` writes it); see [`omo telemetry`](#omo-telemetry-omo-native).

Opt-out env vars:

- Global opt-out for oh-my-openagent and omo-codex: `OMO_SEND_ANONYMOUS_TELEMETRY=0` or `OMO_DISABLE_POSTHOG=1`
- Codex-only opt-out for `omo_codex_daily_active`: `OMO_CODEX_SEND_ANONYMOUS_TELEMETRY=0` or `OMO_CODEX_DISABLE_POSTHOG=1`

The OpenCode plugin can also opt out through oh-my-openagent config with `"telemetry": false`.

For the full Codex Light event inventory, collected properties, local state path, and lazycodex marketplace copy path, see [Codex Light telemetry](./codex-telemetry.md).

---

## uninstall / cleanup

Removes managed Codex Light state. `cleanup` is the underlying command name; `uninstall` is the user-facing alias. Both invoke the same Codex Light cleanup.

### Usage

```bash
npx lazycodex-ai uninstall
omo-agent-toolkit uninstall --platform=codex
```

### Options

| Option | Description |
| --- | --- |
| `--platform codex` | Required when using the shared `omo-agent-toolkit` CLI unless `OMO_INVOCATION_NAME` is `lazycodex` or `lazycodex-ai` |
| `--codex-home <path>` | Codex home to clean, defaulting to `CODEX_HOME` or `~/.codex` |
| `--project <path>` | Project directory to inspect for project-local legacy Codex artifacts |
| `--json` | Output structured JSON result |

The command removes the managed plugin cache and marketplace snapshot, strips managed marketplace, plugin, hook-state, and agent blocks for `sisyphuslabs` and the legacy `lazycodex` / `code-yeongyu-codex-plugins` marketplaces from `~/.codex/config.toml` after writing a backup, and removes managed agent TOML files from `~/.codex/agents/` (including orphaned files whose install manifest is already gone), managed bins, and managed runtime trees. Project-owned `.codex` artifacts are reported, not deleted.

---

## doctor

Diagnoses your environment and configuration. OpenCode checks are grouped as **System**, **Configuration**, **TUI Plugin**, **Deprecated Reasoning Keys**, **Tools**, **Models**, **Telemetry**, and **Team Mode**. The Codex target runs a separate set of Codex checks.

### Usage

```bash
bunx oh-my-openagent doctor
```

### Options

| Option | Description |
| --- | --- |
| `--status` | Show compact system dashboard |
| `--verbose` | Show detailed diagnostic information |
| `--json` | Output results in JSON format |
| `--platform <opencode|codex>` | Select the doctor target platform |

### Notes

- The current minimum OpenCode version check is `>= 1.4.0`.
- The doctor command warns when legacy plugin registration (`oh-my-opencode`) is still present in `opencode.json`.
- OmO Native's `doctor` subcommand also reports computer use (experimental) without opening a desktop session or requesting OS permissions. It prints:
  - whether the effective Native config enables computer use and whether the host is supported;
  - the selected engine path and its version, protocol, and ABI, or the engine-location diagnostic and every path tried;
  - the backend plus capture, input, and accessibility permission state;
  - display count and screen-lock state;
  - the stop path, reported as not armed until computer use starts input, because the engine arms the stop chord only then.
  The probe sends only the read-only `engine.hello` and `capabilities` requests and is bounded by the doctor's timeout.
- `omo doctor --models [--json]` (OmO Native) prints every task category and agent as a spawn resolves it right now: the model it runs first, the runtime retry chain in order, and every declared rung with its source (`built-in`, `omo.json`, `category:<name>`) and state (`runs first`, `fallback N`, `excluded by exclude_models`, `no login`, `not reached`), then the main session's `model_profile` lane. It uses the spawn resolvers and the engine's offline model list (credentials are not probed). It exits 1 when the resolver runtime cannot load and 2 on an option other than `--json`. See [`exclude_models`](./omo-json.md#exclude_models-native-harness) to keep a model out of every chain.

---

## run

Runs a non-interactive session and exits only when all of these conditions are true:

- the main session is idle
- all todos are completed or cancelled
- all descendant sessions are idle
- no continuation hooks (boulder, ralph-loop, or todo-hook markers) are active

### Usage

```bash
bunx oh-my-openagent run <message>
```

### Options

| Option | Description |
| --- | --- |
| `-a, --agent <name>` | Agent to use (default resolution chain applies) |
| `-m, --model <provider/model>` | Model override (example: `anthropic/claude-sonnet-4`) |
| `-d, --directory <path>` | Working directory |
| `-p, --port <port>` | Server port (attaches if already in use) |
| `--attach <url>` | Attach to an existing OpenCode server URL |
| `--on-complete <command>` | Run shell command after completion |
| `--json` | Output structured JSON result |
| `--no-timestamp` | Disable timestamp prefix in output |
| `--verbose` | Show full event stream (default: messages/tools only) |
| `--session-id <id>` | Resume an existing session |

### Agent Resolution Order

1. `--agent`
2. `OPENCODE_DEFAULT_AGENT`
3. `default_run_agent` in plugin config

`--agent` accepts config keys (`sisyphus`, `prometheus`) and remapped display names (`Sisyphus - ultraworker`). Builtin categories (`quick`, `deep`, `unspecified-high`, and the others used by `task(category=...)`) are not CLI agents; `oh-my-openagent run --agent quick` errors with the runnable names.

`opencode run --agent` does exact-key lookup in the host. Prefer `oh-my-openagent run --agent`, or pass the remapped display name. Unknown host `--agent` values should fail closed (see the OpenCode CLI).

---

## get-local-version

Shows local plugin version state and update status.

### Usage

```bash
bunx oh-my-openagent get-local-version
```

### Options

| Option | Description |
| --- | --- |
| `-d, --directory <path>` | Working directory used for plugin/config detection |
| `--json` | Output JSON for scripting |

---

## refresh-model-capabilities

Refreshes the cached model capabilities snapshot from models.dev.

### Usage

```bash
bunx oh-my-openagent refresh-model-capabilities
```

### Options

| Option | Description |
| --- | --- |
| `-d, --directory <path>` | Working directory used to read plugin config |
| `--source-url <url>` | Override models.dev source URL |
| `--json` | Output refresh summary as JSON |

### Configuration

```jsonc
{
  "model_capabilities": {
    "enabled": true,
    "auto_refresh_on_start": true,
    "refresh_timeout_ms": 5000,
    "source_url": "https://models.dev/api.json"
  }
}
```

---

## version

Shows CLI package version.

### Usage

```bash
bunx oh-my-openagent version
```

---

## mcp oauth

OAuth token management for MCP servers (Tier-3 MCP OAuth flow, including PKCE and dynamic client registration when supported by the server).

### Usage

```bash
# Authenticate
bunx oh-my-openagent mcp oauth login <server-name> --server-url https://api.example.com

# Authenticate with explicit client ID and scopes
bunx oh-my-openagent mcp oauth login <server-name> --server-url https://api.example.com --client-id my-client --scopes read write

# Remove stored tokens
bunx oh-my-openagent mcp oauth logout <server-name> --server-url https://api.example.com

# Show all stored token statuses
bunx oh-my-openagent mcp oauth status

# Show the status for a named server whose token is stored under its URL
bunx oh-my-openagent mcp oauth status github --server-url https://api.example.com
```

### Options

| Option | Description |
| --- | --- |
| `--server-url <url>` | OAuth server URL (required by `login` and `logout`; use it with `status` when the server name differs from the URL) |
| `--client-id <id>` | OAuth client ID (optional if server supports DCR) |
| `--scopes <scopes...>` | OAuth scopes as variadic values |

---

## Exit Codes

- `0` on success
- `1` on failure
- `2` when the boulder state file exists but can't be read
- `130` when `run` is aborted

`run`, `install`, `uninstall`/`cleanup`, `doctor`, `get-local-version`, `refresh-model-capabilities`, `config migrate`, `boulder`, `ulw-loop`, and `mcp oauth` subcommands return explicit numeric exit codes.
