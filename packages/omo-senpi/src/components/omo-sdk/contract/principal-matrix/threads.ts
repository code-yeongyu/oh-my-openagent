import { allow, columns, type MatrixLine, NA, refuse } from "./types"

// Section 4.1 of the security design (#14945): threads.
const READS = ["threads.list", "threads.read", "threads.entries", "threads.get", "threads.wait", "threads.follow"]
const CONTROL = [
  "threads.resume",
  "threads.interrupt",
  "threads.retract",
  "threads.close",
  "threads.setModel",
  "threads.setReasoning",
  "threads.rename",
  "threads.archive",
  "threads.handoff",
]
const SEND = ["threads.send", "threads.sendAndFollow"]
const AUTHOR = { platform_user_id: "u1", display: "Ada" }
const UNSUPPORTED_CONNECTOR = refuse("unsupported", { note: "connector_send: a connector client cannot send yet" })

export const THREAD_LINES: readonly MatrixLine[] = [
  {
    section: "4.6",
    capability:
      "`threads.resolve`, `threads.locate`, `devices.resolve`, `threads.aliases.resolve`: turning an address, an alias or a device name into the row it names",
    slug: "resolve",
    rows: ["threads.resolve", "threads.locate", "devices.resolve", "threads.aliases.resolve"],
    cells: columns({
      people: allow(),
      session: allow(
        "the owner's decision on revision 22: under the scope rules of the reads of 4.1, resolve, devices.resolve and aliases.resolve answer identifiers only (the thread id, the device id, the alias's target id and display name; never an endpoint, a path or another principal's identity), and locate answers the thread tools' result shape with no endpoint and no session file path",
      ),
      connector: refuse("sender_not_allowed", { note: "new in revision 22, as for the reads of 4.1 and devices.list" }),
      service: refuse("sender_not_allowed", { note: "new in revision 22" }),
    }),
  },
  {
    section: "4.1",
    capability: "List, read, entries, get, wait, follow",
    slug: "read",
    rows: READS,
    cells: columns({
      people: allow(),
      session: allow("the workspace is the default scope and not a boundary"),
      connector: refuse("sender_not_allowed", { change: "B5" }),
      service: refuse("sender_not_allowed", { note: "unreachable today" }),
    }),
  },
  {
    section: "4.6",
    capability: "`threads.aliases.set`",
    slug: "alias-set",
    rows: ["threads.aliases.set"],
    cells: columns({
      people: allow(),
      session: allow("on any thread the session can address, as thread_rename and thread_create set an alias today"),
      connector: refuse("sender_not_allowed", { note: "new, as for rename in 4.1" }),
      service: refuse("sender_not_allowed", { note: "new" }),
    }),
  },
  {
    section: "4.6",
    capability: "`threads.aliases.clear`",
    slug: "alias-clear",
    rows: ["threads.aliases.clear"],
    cells: columns({
      people: allow(),
      session: refuse("sender_not_allowed", { note: "new: no session surface clears an alias today" }),
      connector: refuse("sender_not_allowed", { note: "new" }),
      service: refuse("sender_not_allowed", { note: "new" }),
    }),
  },
  {
    section: "4.6",
    capability: "`threads.release`, `threads.adopt`: taking a session away from its host",
    slug: "release",
    rows: ["threads.release", "threads.adopt"],
    cells: columns({
      people: allow(),
      session: refuse("sender_not_allowed", {
        note: "new: it ends another session's host process, and no tool exists",
      }),
      connector: refuse("sender_not_allowed", { note: "new" }),
      service: refuse("sender_not_allowed", { note: "new" }),
    }),
  },
  {
    section: "4.6",
    capability: "`threads.readAfterWait`: wait for the turn to end, then read",
    slug: "read-after-wait",
    rows: ["threads.readAfterWait"],
    cells: columns({
      people: allow("new: no command has it yet"),
      session: allow("as the thread_read tool's wait branch today"),
      connector: refuse("sender_not_allowed", { note: "new in revision 22" }),
      service: refuse("sender_not_allowed", { note: "new in revision 22" }),
    }),
  },
  {
    section: "4.6",
    capability: "`threads.messages`: the engine's own message list of a session on this device",
    slug: "messages",
    rows: ["threads.messages"],
    cells: columns({
      people: allow(),
      session: refuse("sender_not_allowed", {
        note: "new in revision 22: a session reads a thread through thread_read",
      }),
      connector: refuse("sender_not_allowed", { note: "new in revision 22" }),
      service: refuse("sender_not_allowed", { note: "new in revision 22" }),
    }),
  },
  {
    section: "4.1",
    capability: "Read a delivery receipt",
    slug: "receipt",
    rows: ["threads.receipt"],
    cells: columns({
      people: allow("own deliveries only"),
      session: allow("own deliveries only"),
      connector: allow("own deliveries only"),
      service: NA,
    }),
  },
  {
    section: "4.1",
    capability:
      "A send repeated under one idempotency key on one thread: one book in the core send operation, scoped by thread, key and principal class. A repeat delivers nothing and answers the delivery's identifiers (message id, turn id) and its kind, never message text; the kind is the one recorded when the first call was answered until the truthful-delivery slice (D1) merges, and the delivery's current kind from then on, as the first-party design's amendment 16 states; a different message under the same key answers the typed conflict with no text from either message",
    slug: "send-idempotency",
    rows: [],
    noRow:
      "a rule of the core send operation, not a permission: who may send is decided by the send lines of this section; the dedup slice (issue 15021) proves the rule on the three surfaces",
    cells: columns({
      people: allow("one class with session: a repeat through any surface is one delivery"),
      session: allow("the same class as person and script"),
      connector: allow("its own class"),
      service: allow("its own class"),
    }),
  },
  {
    section: "4.1",
    capability:
      "A steer's turn guard (`expected_turn_id`): the id is a concurrency guard, not a permission, and who must supply it is decided once in the core, before any transport, the same on every leg",
    slug: "steer-turn-guard",
    rows: ["threads.send"],
    input: { delivery: "steer" },
    cells: columns({
      people: allow("may omit it: the core steers the running turn"),
      session: allow("must name the turn: a session that omits it is refused as the steer tool refuses today"),
      connector: NA,
      service: NA,
    }),
  },
  {
    section: "4.1",
    capability: "`self` as an address",
    slug: "self-address",
    rows: ["threads.read"],
    input: { thread: "self" },
    cells: columns({
      people: refuse("caller_context_missing"),
      session: allow(),
      connector: refuse("caller_context_missing"),
      service: NA,
    }),
  },
  {
    section: "4.1",
    capability:
      "A send that is a reply: resolves only to the sender of the delivery it answers, by exact id or stated name, pinned to that sender's device; the reply grant widens only a scope refusal and only to that sender",
    slug: "reply",
    rows: ["threads.send"],
    cells: columns({ people: NA, session: allow(), connector: NA, service: NA }),
  },
  {
    section: "4.1",
    capability: "Fuzzy matching of a target",
    slug: "fuzzy-target",
    rows: ["threads.handoff"],
    input: { thread: "stud" },
    cells: columns({
      people: refuse("not_found", { note: "exact matching only" }),
      session: allow("for handoff only"),
      connector: refuse("sender_not_allowed", {
        note: "exact matching only; the control line refuses a connector's every handoff at the boundary first (B5), so no input reaches the resolver",
      }),
      service: NA,
    }),
  },
  {
    section: "4.1",
    capability: "Send to a session on this device",
    slug: "send-this-device",
    rows: SEND,
    input: { thread: "studio" },
    cells: {
      person: refuse("unsupported", { note: "a person's own prompt goes through the terminal" }),
      script: allow("as cli:<uid>, a delivery"),
      session: allow(),
      connector: UNSUPPORTED_CONNECTOR,
      service: refuse("sender_not_allowed"),
    },
    split: "a person's own prompt is R `unsupported` on the gateway leg and goes through the terminal",
  },
  {
    section: "4.1",
    capability: "Send to a session on another device",
    slug: "send-another-device",
    rows: SEND,
    input: { thread: "laptop/studio" },
    cells: columns({
      people: allow(
        "the person's prompt; a script takes the person leg (section 3); a cli sender is refused on the relay",
      ),
      session: allow("as a delivery"),
      connector: UNSUPPORTED_CONNECTOR,
      service: refuse("sender_not_allowed"),
    }),
  },
  {
    section: "4.1",
    capability: "A message to a session on the caller's own device through the remote client",
    slug: "remote-client-own-device",
    rows: [],
    noRow: "the remote client's sessions.send, not a root call: the root sends on this device through the thread core",
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability: "`author` on a send",
    slug: "author",
    rows: SEND,
    input: { author: AUTHOR },
    cells: columns({
      people: refuse("invalid_arguments"),
      session: refuse("invalid_arguments"),
      connector: allow(),
      service: NA,
    }),
  },
  {
    section: "4.1",
    capability: "Create or open a thread",
    slug: "create",
    rows: ["threads.create"],
    cells: columns({
      people: allow("in the approval mode it names"),
      session: allow("keeping or narrowing its own mode"),
      connector: allow("keeping or narrowing its own mode"),
      service: refuse(),
    }),
  },
  {
    section: "4.1",
    capability: "Create or open a thread, wider than the caller's own approval mode",
    docRow: "Create or open a thread",
    slug: "create-wider-mode",
    rows: ["threads.create"],
    input: { permission_preset: "full-access" },
    cells: columns({
      people: allow("in the approval mode it names"),
      session: refuse("scope_denied", { note: "permission_preset_wider" }),
      connector: refuse("scope_denied", { note: "permission_preset_wider" }),
      service: refuse(),
    }),
  },
  {
    section: "4.1",
    capability: "Interrupt, close, set model, set reasoning, rename, archive, handoff",
    slug: "control",
    rows: CONTROL,
    cells: columns({
      people: allow(),
      session: allow("on any thread the session can address"),
      connector: refuse("sender_not_allowed", { change: "B5" }),
      service: refuse("sender_not_allowed", { note: "unreachable today" }),
    }),
  },
  {
    section: "4.1",
    capability: "List the agent harnesses this device can start a thread on (FAP `harnesses`)",
    slug: "harnesses",
    rows: ["threads.harnesses"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability:
      "List the account's devices a thread can be created on (FAP `devices`): each by name, its state and whether it is this machine; no device id, address or host name",
    slug: "devices",
    rows: ["threads.devices"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability: "Unload",
    slug: "unload",
    rows: ["threads.unload"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability: "Attach and answer a pending dialog",
    slug: "attach",
    rows: ["threads.attach"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability: "Registering a store extension, calling one of its operations",
    slug: "extension",
    rows: ["threads.extensions.register", "threads.extensions.call"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.1",
    capability: "A store extension's session-callable operation (`sessionOps`, `sessionCall`)",
    slug: "session-op",
    rows: ["threads.extensions.sessionOps", "threads.extensions.sessionCall"],
    cells: columns({
      people: refuse("caller_context_missing", { note: "the caller is the one the engine resolved" }),
      session: allow("only as itself"),
      connector: refuse("caller_context_missing"),
      service: refuse("caller_context_missing"),
    }),
  },
  {
    section: "4.1",
    capability: "A parked session's intake",
    slug: "parked-intake",
    rows: [],
    noRow: "the store worker's intake, not a root call",
    cells: columns({ people: NA, session: allow(), connector: refuse(), service: refuse() }),
  },
]
