import { allow, columns, type MatrixLine, NA, refuse } from "./types"

// Section 4.2 of the security design (#14945): devices, account, device service, sync.
const CREDENTIAL_CHECK = "once its output is shown to hold no credential"

/** Revision 22's row for the account-service device read, which the remote SDK keeps apart from `devices.list`. */
export const ACCOUNT_DEVICES_ROW =
  "`account.devices` (a member the remote SDK adds to the shipped surface: the devices registered to the account, read from the account service, with revoked ones left out. It is the read the shipped SDK's `devices.list` makes today. The remote SDK (#14881) moves the shipped `devices.list` to the device service, where the root's `devices.list` of the row above already reads, and keeps the account-service read under this name, so the two are separate calls with a row each)"

export const ACCOUNT_LINES: readonly MatrixLine[] = [
  {
    section: "4.2",
    capability: "`devices.list`, `account.whoami`, `sync.status`, `sync.ownership.list` (reads)",
    docRow:
      "`devices.list`, `account.whoami`, `deviceService.status`, `control()`, `wake()`, `sync.status`, `sync.ownership.list` (reads)",
    slug: "account-read",
    rows: ["devices.list", "account.whoami", "sync.status", "sync.ownership.list"],
    cells: columns({
      people: allow(),
      session: allow(`through the SDK in an eval cell; sync.status and sync.ownership.list ${CREDENTIAL_CHECK}`),
      connector: refuse("sender_not_allowed", { note: "new" }),
      service: refuse("sender_not_allowed", { note: "the service column allows the service reads only" }),
    }),
  },
  {
    section: "4.2",
    capability: "`deviceService.status`, `control()`, `wake()` (reads)",
    docRow:
      "`devices.list`, `account.whoami`, `deviceService.status`, `control()`, `wake()`, `sync.status`, `sync.ownership.list` (reads)",
    slug: "service-read",
    rows: ["deviceService.status", "deviceService.info", "deviceService.control", "deviceService.wake"],
    cells: columns({ people: allow(), session: allow(CREDENTIAL_CHECK), connector: allow(), service: allow() }),
  },
  {
    section: "4.2",
    capability: ACCOUNT_DEVICES_ROW,
    slug: "account-devices",
    rows: ["account.devices"],
    cells: columns({
      people: allow(),
      session: allow("through the SDK in an eval cell, as for account.whoami; the answer holds no credential"),
      connector: refuse("sender_not_allowed", { note: "new, as for the other account reads" }),
      service: refuse("sender_not_allowed", { note: "as for the other account reads" }),
    }),
  },
  {
    section: "4.2",
    capability: "`account.show`, `account.signInCheck` (reads)",
    slug: "identity-read",
    rows: ["account.show", "account.signInCheck"],
    cells: columns({
      people: allow(),
      session: allow("once the non-disclosure test run for that principal shows the output holds no credential"),
      connector: refuse("sender_not_allowed", { note: "new, decided by the security owner of record" }),
      service: refuse("sender_not_allowed", { note: "new, decided by the security owner of record" }),
    }),
  },
  {
    section: "4.2",
    capability: "`deviceService.setEnabled`, `setControl`, `setWake`",
    slug: "service-switch",
    rows: ["deviceService.enable", "deviceService.disable", "deviceService.setControl", "deviceService.setWake"],
    cells: columns({
      people: allow("a script through the person client (section 3); R/client.ts refuses a cli sender on the wire"),
      session: refuse("sender_not_allowed", { note: "not a person" }),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability:
      "`deviceService.topics.send`, `deviceService.topics.subscribe` (application topics on the device service's inbox, #16192)",
    slug: "service-topics",
    rows: ["deviceService.topics.send", "deviceService.topics.subscribe"],
    cells: columns({
      people: allow("a local app, service or CLI running as the OS user"),
      session: refuse("sender_not_allowed", {
        note: "new: an agent session has thread_send and no raw application-topic path",
      }),
      connector: refuse("sender_not_allowed", { note: "new" }),
      service: refuse("sender_not_allowed", { note: "new" }),
    }),
  },
  {
    section: "4.2",
    capability: "`deviceService.bootstrap`",
    slug: "bootstrap",
    rows: ["deviceService.bootstrap"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: allow() }),
  },
  {
    section: "4.2",
    capability: "`devices.rename`",
    slug: "rename",
    rows: ["devices.rename"],
    cells: columns({ people: allow(), session: allow("as shipped"), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability:
      "`devices.revoke` (never this device; an ambiguous name or prefix revokes nothing; the name as confirmation)",
    slug: "revoke",
    rows: ["devices.revoke"],
    cells: columns({
      people: allow("refused under an agent-session marker (5.1), before anything is read"),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  // devices.enroll per route: an agent-session marker (5.1) refuses the code route and an invite without a grant before
  // anything is read (root/agent-gate.ts conditions each line on its route). The first line, with no input, also holds
  // every principal's cell for every route at the boundary; the invite and grant lines state their own. An invite that
  // spends a person's enrollment grant is admitted under the marker (the r3 LEAD's ruling, agent-skills#309).
  {
    section: "4.2",
    capability: "`devices.enroll` (signs another machine into this account; its codes reach a callback a person reads)",
    slug: "enroll",
    rows: ["devices.enroll"],
    cells: columns({
      people: allow("via code (the default): refused under an agent-session marker (5.1), before anything is read"),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: '`devices.enroll` with `via: "invite"`',
    docRow: "`devices.enroll` (signs another machine into this account; its codes reach a callback a person reads)",
    slug: "enroll-invite",
    rows: ["devices.enroll"],
    input: { via: "invite" },
    cells: columns({
      people: allow("via invite: refused under an agent-session marker (5.1), before anything is read"),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`devices.enroll` via invite spending a person's bounded enrollment grant (agent-skills#309)",
    docRow: "`devices.enroll` (signs another machine into this account; its codes reach a callback a person reads)",
    slug: "enroll-grant",
    rows: ["devices.enroll"],
    input: { via: "invite", grant: "grant-1" },
    cells: columns({
      people: allow("admitted under an agent-session marker (5.1): the grant is the authorization (r3 LEAD)"),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`account.signIn`",
    slug: "sign-in",
    rows: ["account.signIn"],
    cells: columns({
      people: allow(),
      session: allow("where the shipped SDK allows it: the codes reach a callback a person reads"),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`account.signIn` with `replace`",
    docRow: "`account.signIn`",
    slug: "sign-in-replace",
    rows: ["account.signIn"],
    input: { replace: true },
    cells: columns({
      people: allow(),
      session: refuse("sender_not_allowed", { change: "B4" }),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "The account service origin on any account call",
    slug: "origin",
    rows: ["account.signIn", "account.whoami"],
    root: { api: "https://api.example.test" },
    cells: columns({
      people: allow("as today: the caller supplies it"),
      session: refuse("sender_not_allowed", { note: "a session's call uses the configured origin" }),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`account.signOut`, `account.forget`",
    slug: "sign-out",
    rows: ["account.signOut", "account.forget"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability:
      "`account.adopt`, `account.credentials.handOver`, `account.store.*`, `account.keys.*` except `account.keys.status` (4.4: it reports state and no key material)",
    slug: "custody",
    rows: [
      "account.adopt",
      "account.credentials.handOver",
      "account.store.status",
      "account.store.enable",
      "account.store.disable",
      "account.keys.init",
    ],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability: "`sync.enable`",
    docRow: "`sync.enable`, `sync.recover`",
    slug: "phrase",
    rows: ["sync.enable"],
    cells: columns({
      people: allow(
        "only where the terminal check of 5.2 admits the terminal; otherwise refused before anything secret exists",
      ),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`sync.recover` (typed phrase; terminal or the desktop app's own window)",
    docRow: "`sync.enable`, `sync.recover`",
    slug: "phrase-recover",
    rows: ["sync.recover"],
    cells: columns({
      people: allow(
        "only where the terminal check of 5.2 admits the terminal, or through the desktop app's own window (5.1): the engine verb omo.memory.sync.recover runs only when this engine's sync account is the desktop account from the private memory-sync channel claimed at launch, and desktop main shows the window only for a recovery the person started inside the app (a one-shot in-app intent); the engine never receives the phrase; otherwise refused before anything secret exists",
      ),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`sync.approve`, `sync.disable`, `sync.retirePin`, `sync.ownership.setAside`",
    slug: "sync-change",
    rows: ["sync.approve", "sync.disable", "sync.retirePin", "sync.ownership.setAside"],
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability:
      "`sync.confirmApproval` (the person's answer to the code comparison that admits a device to the account's memory)",
    slug: "confirm-approval",
    rows: ["sync.confirmApproval"],
    cells: columns({
      people: allow(
        "accept only where the terminal check of 5.2 admits the terminal, checked before the token is spent; a decline from any person or script",
      ),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability:
      "`sync.ownership.use` (uploads memory this device holds to the signed-in account, across an account boundary)",
    slug: "ownership-use",
    rows: ["sync.ownership.use"],
    cells: columns({
      people: allow(
        "person only, admitted terminal (5.2), checked before any memory file is read; not available where 5.2 admits no terminal (Windows, and macOS until its identity reader lands)",
      ),
      session: refuse(),
      connector: refuse(),
      service: refuse(),
    }),
  },
  {
    section: "4.2",
    capability: "`account.audit.list` (8.2)",
    slug: "audit-list",
    rows: [],
    noRow: "the registry has no row for it yet; the slice that adds the custody log adds the row and the call",
    cells: columns({ people: allow(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability: "Changing the peer allowlist or the named principals for credential return",
    slug: "peer-allowlist",
    rows: [],
    noRow: "no call exists and none may: the list ships with the build and no caller enrols a peer",
    cells: columns({ people: refuse(), session: refuse(), connector: refuse(), service: refuse() }),
  },
  {
    section: "4.2",
    capability: "Any account call under a desktop launch",
    slug: "desktop-launch",
    rows: [],
    noRow: "a launch condition, not a principal: every account call answers desktop_sign_in under a desktop launch",
    cells: columns({
      people: refuse("desktop_sign_in"),
      session: refuse("desktop_sign_in"),
      connector: refuse(),
      service: NA,
    }),
  },
]
