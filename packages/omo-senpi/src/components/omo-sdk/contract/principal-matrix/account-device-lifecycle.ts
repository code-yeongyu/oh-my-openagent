import { allow, columns, type MatrixLine, refuse } from "./types"

export const DEVICE_LIFECYCLE_LINES: readonly MatrixLine[] = [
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
]
