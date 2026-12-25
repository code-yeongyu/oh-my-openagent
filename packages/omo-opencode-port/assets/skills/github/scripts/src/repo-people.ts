// Who can act on a repository or in an organization: collaborators and one user's permission, teams, team members
// and organization members (P1 item 14 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { enc, limitField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { optStr, str } from "./read.ts";

const listed = async (gh: GitHub, path: string, limit: number | undefined, query: Record<string, string | undefined> = {}) => {
  const max = limit ?? 100;
  const raw = await gh.list(path, max + 1, { query });
  return { raw: raw.slice(0, max), truncated: raw.length > max };
};
const login = (u: unknown) => str(u, "login");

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
