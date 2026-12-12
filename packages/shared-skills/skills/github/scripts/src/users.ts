// People and stars: user and organization search, one user, and starring (P1 item 19 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { enc, irreversible, limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { at, num, optNum, optStr, str } from "./read.ts";
import { searchPage } from "./search-page.ts";

export const userSearchOp = (gh: GitHub) =>
  op({
    description:
      "Search users and organizations (GitHub user search syntax: type:org, location:, followers:>100 ...), best match first. Replaces `gh search users` and `gh api search/users`.",
    input: s.object({ query: s.string(), limit: limitField(30) }),
    annotations: reads,
    run: async ({ query, limit }) => {
      const { raw, total, truncated } = await searchPage(gh, "search/users", limit ?? 30, { q: query });
      const items = raw.map((u) => ({ login: str(u, "login"), type: str(u, "type"), url: str(u, "html_url") }));
      return { total, items, truncated };
    },
  });

export const userOps = (gh: GitHub) => ({
  view: op({
    description: "One user or organization: name, type, company, location, bio, public repos and followers. Replaces `gh api users/{login}`.",
    input: s.object({ login: s.string() }),
    annotations: reads,
    run: async ({ login }) => {
      const u = await gh.rest("GET", `users/${enc(login)}`);
      return {
        login: str(u, "login"),
        type: str(u, "type"),
        name: optStr(u, "name"),
        company: optStr(u, "company"),
        location: optStr(u, "location"),
        bio: optStr(u, "bio"),
        publicRepos: optNum(u, "public_repos"),
        followers: optNum(u, "followers"),
        url: str(u, "html_url"),
      };
    },
  }),
  invitations: op({
    description:
      "Repository invitations waiting for the authenticated user: id, repository, inviter, permission and whether it expired. Replaces `gh api user/repository_invitations`.",
    input: s.object({ limit: limitField(100) }),
    annotations: reads,
    run: async ({ limit }) => {
      const max = limit ?? 100;
      const raw = await gh.list("user/repository_invitations", max + 1);
      return {
        items: raw.slice(0, max).map((x) => ({
          id: num(x, "id"),
          repo: str(x, "repository", "full_name"),
          inviter: optStr(x, "inviter", "login"),
          permission: optStr(x, "permissions"),
          createdAt: optStr(x, "created_at"),
          expired: at(x, "expired") === true,
        })),
        truncated: raw.length > max,
      };
    },
  }),
  acceptInvitation: op({
    description: "Accept a repository invitation for the authenticated user. Replaces `gh api -X PATCH user/repository_invitations/{id}`.",
    input: s.object({ invitation: s.integer({ description: "Invitation id, from `user.invitations`." }) }),
    annotations: writes,
    run: async ({ invitation }) => {
      await gh.rest("PATCH", `user/repository_invitations/${invitation}`);
      return { invitation, accepted: true };
    },
  }),
  declineInvitation: op({
    description: "Decline a repository invitation for the authenticated user. Replaces `gh api -X DELETE user/repository_invitations/{id}`.",
    input: s.object({ invitation: s.integer({ description: "Invitation id, from `user.invitations`." }) }),
    annotations: irreversible,
    run: async ({ invitation }) => {
      await gh.rest("DELETE", `user/repository_invitations/${invitation}`);
      return { invitation, declined: true };
    },
  }),
});

export const starOps = (gh: GitHub) => ({
  star: op({
    description: "Star a repository (or with undo, unstar it) as the token's user. Replaces `gh api -X PUT user/starred/{o}/{r}`.",
    input: s.object({ repo: repoField, undo: s.optional(s.boolean()) }),
    annotations: writes,
    run: async ({ repo, undo }) => {
      const r = await gh.repo(repo);
      await gh.rest(undo === true ? "DELETE" : "PUT", `user/starred/${r.full}`);
      return { repo: r.full, starred: undo !== true };
    },
  }),
  stargazers: op({
    description: "Users who starred a repository, oldest first.",
    input: s.object({ repo: repoField, limit: limitField(100) }),
    annotations: reads,
    run: async ({ repo, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(`repos/${r.full}/stargazers`, max + 1);
      return { repo: r.full, items: raw.slice(0, max).map((u) => str(u, "login")), truncated: raw.length > max };
    },
  }),
});
