// Who can act on a repository or in an organization: collaborators, their invitations and one user's permission,
// teams, team members and organization members (P1 item 14 of #16013; adding and removing collaborators, #16170).
import { op, s } from "../vendor/surface/index.ts";
import { enc, irreversible, limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { at, num, optNum, optStr, str } from "./read.ts";

const listed = async (gh: GitHub, path: string, limit: number | undefined, query: Record<string, string | undefined> = {}) => {
  const max = limit ?? 100;
  const raw = await gh.list(path, max + 1, { query });
  return { raw: raw.slice(0, max), truncated: raw.length > max };
};
const login = (u: unknown) => str(u, "login");
const apiPermission = (permission: string | undefined) =>
  permission === "read" ? "pull" : permission === "write" ? "push" : permission;
const invitation = (x: unknown) => ({
  id: num(x, "id"),
  user: optStr(x, "invitee", "login"),
  permission: optStr(x, "permissions"),
  createdAt: optStr(x, "created_at"),
  expired: at(x, "expired") === true,
});

export const repoPeopleOps = (gh: GitHub) => ({
  collaborators: op({
    description:
      "Collaborators of a repository with their role (admin, maintain, write, triage, read); affiliation outside lists only outside collaborators. Replaces `gh api .../collaborators`.",
    input: s.object({
      repo: repoField,
      affiliation: s.optional(s.enum(["all", "direct", "outside"])),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, affiliation, limit }) => {
      const r = await gh.repo(repo);
      const { raw, truncated } = await listed(gh, `repos/${r.full}/collaborators`, limit, { affiliation });
      return {
        repo: r.full,
        items: raw.map((u) => ({ login: login(u), role: optStr(u, "role_name") })),
        truncated,
      };
    },
  }),
  permission: op({
    description:
      "One user's permission on a repository: admin, maintain, write, triage, read or none. Replaces `gh api .../collaborators/{user}/permission`.",
    input: s.object({ repo: repoField, user: s.string() }),
    annotations: reads,
    run: async ({ repo, user }) => {
      const r = await gh.repo(repo);
      const p = await gh.rest("GET", `repos/${r.full}/collaborators/${enc(user)}/permission`);
      return { repo: r.full, user, permission: str(p, "permission"), role: optStr(p, "role_name") };
    },
  }),
  addCollaborator: op({
    description:
      "Give a user access to a repository. GitHub sends an invitation (status invited, with its id) unless it can grant the access at once (status active), e.g. for an existing collaborator. GitHub applies `permission` on organization repositories only. Replaces `gh api -X PUT .../collaborators/{user}`.",
    input: s.object({
      repo: repoField,
      user: s.string(),
      permission: s.optional(
        s.string({ description: "pull, triage, push, maintain, admin or a custom role; read and write mean pull and push." }),
      ),
    }),
    annotations: writes,
    run: async ({ repo, user, permission }) => {
      const r = await gh.repo(repo);
      const grant = apiPermission(permission);
      const x = await gh.rest(
        "PUT",
        `repos/${r.full}/collaborators/${enc(user)}`,
        grant === undefined ? {} : { body: { permission: grant } },
      );
      const id = optNum(x, "id");
      return id === null
        ? { repo: r.full, user, status: "active" as const }
        : { repo: r.full, user, status: "invited" as const, invitation: id, permission: optStr(x, "permissions") };
    },
  }),
  removeCollaborator: op({
    description: "Take a collaborator's access to a repository away. Replaces `gh api -X DELETE .../collaborators/{user}`.",
    input: s.object({ repo: repoField, user: s.string() }),
    annotations: irreversible,
    run: async ({ repo, user }) => {
      const r = await gh.repo(repo);
      await gh.rest("DELETE", `repos/${r.full}/collaborators/${enc(user)}`);
      return { repo: r.full, user, removed: true };
    },
  }),
  invitations: op({
    description:
      "Pending invitations to a repository: who, with which permission and whether it expired. Once a user accepts, or GitHub granted the access at once, they are in `collaborators` and not here. Replaces `gh api .../invitations`.",
    input: s.object({ repo: repoField, limit: limitField(100) }),
    annotations: reads,
    run: async ({ repo, limit }) => {
      const r = await gh.repo(repo);
      const { raw, truncated } = await listed(gh, `repos/${r.full}/invitations`, limit);
      return { repo: r.full, items: raw.map(invitation), truncated };
    },
  }),
  updateInvitation: op({
    description:
      "Change the permission a pending repository invitation grants. Replaces `gh api -X PATCH .../invitations/{id}`.",
    input: s.object({
      repo: repoField,
      invitation: s.integer({ description: "Invitation id, from `invitations` or `addCollaborator`." }),
      permission: s.enum(["read", "triage", "write", "maintain", "admin"]),
    }),
    annotations: writes,
    run: async ({ repo, invitation: id, permission }) => {
      const r = await gh.repo(repo);
      const x = await gh.rest("PATCH", `repos/${r.full}/invitations/${id}`, { body: { permissions: permission } });
      return { repo: r.full, invitation: id, user: optStr(x, "invitee", "login"), permission: optStr(x, "permissions") };
    },
  }),
  cancelInvitation: op({
    description: "Withdraw a pending repository invitation. Replaces `gh api -X DELETE .../invitations/{id}`.",
    input: s.object({ repo: repoField, invitation: s.integer({ description: "Invitation id." }) }),
    annotations: irreversible,
    run: async ({ repo, invitation: id }) => {
      const r = await gh.repo(repo);
      await gh.rest("DELETE", `repos/${r.full}/invitations/${id}`);
      return { repo: r.full, invitation: id, cancelled: true };
    },
  }),
});

export const orgPeopleOps = (gh: GitHub) => ({
  members: op({
    description: "Members of an organization, optionally only admins. Replaces `gh api orgs/{org}/members`.",
    input: s.object({ org: s.string(), role: s.optional(s.enum(["all", "admin", "member"])), limit: limitField(100) }),
    annotations: reads,
    run: async ({ org, role, limit }) => {
      const { raw, truncated } = await listed(gh, `orgs/${enc(org)}/members`, limit, { role });
      return { org, items: raw.map(login), truncated };
    },
  }),
  teams: op({
    description: "Teams of an organization with slug, name and privacy. Replaces `gh api orgs/{org}/teams`.",
    input: s.object({ org: s.string(), limit: limitField(100) }),
    annotations: reads,
    run: async ({ org, limit }) => {
      const { raw, truncated } = await listed(gh, `orgs/${enc(org)}/teams`, limit);
      return {
        org,
        items: raw.map((t) => ({ slug: str(t, "slug"), name: str(t, "name"), privacy: optStr(t, "privacy") })),
        truncated,
      };
    },
  }),
  teamMembers: op({
    description: "Members of one team (by slug). Replaces `gh api orgs/{org}/teams/{slug}/members`.",
    input: s.object({ org: s.string(), team: s.string({ description: "Team slug." }), limit: limitField(100) }),
    annotations: reads,
    run: async ({ org, team, limit }) => {
      const { raw, truncated } = await listed(gh, `orgs/${enc(org)}/teams/${enc(team)}/members`, limit);
      return { org, team, items: raw.map(login), truncated };
    },
  }),
});
