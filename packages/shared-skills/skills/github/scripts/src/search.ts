import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { limitField, reads } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { at, bool, num, optStr, str } from "./read.ts";
import { searchPage } from "./search-page.ts";

const issueItem = (i: unknown) => ({
  repo: (optStr(i, "repository_url") ?? "").replace(/^.*\/repos\//, ""),
  number: num(i, "number"),
  title: str(i, "title"),
  state: str(i, "state"),
  isPr: at(i, "pull_request") !== undefined,
  merged: optStr(i, "pull_request", "merged_at") !== null,
  draft: bool(i, "draft"),
  author: optStr(i, "user", "login"),
  url: str(i, "html_url"),
  createdAt: optStr(i, "created_at"),
  updatedAt: optStr(i, "updated_at"),
});

type Sort = "updated" | "created" | "comments" | "reactions" | "best";

// A repository that is private to the token, renamed or gone answers 422 "cannot be searched", not 404.
const unsearchable = (error: unknown) => {
  if (error instanceof SurfaceError && /cannot be searched/i.test(error.message))
    throw new SurfaceError(
      "not_found",
      error.message,
      "a repo: or user: qualifier names something this token cannot see, or it was renamed; check it with repo.view",
    );
  throw error;
};

export const searchRaw = async (
  gh: GitHub,
  q: string,
  limit: number,
  sort: Sort = "updated",
) => {
  const query = sort === "best" ? { q } : { q, sort, order: "desc" };
  return searchPage(gh, "search/issues", limit, query).catch(unsearchable);
};

const searchItems = async (gh: GitHub, q: string, limit: number, sort?: Sort) => {
  const { raw, ...page } = await searchRaw(gh, q, limit, sort);
  return {
    ...page,
    items: raw.map(issueItem),
  };
};

const scoped = (q: string, repo: string | undefined, extra: string) =>
  [q, repo === undefined ? "" : `repo:${repo}`, extra]
    .filter(Boolean)
    .join(" ");

export const searchOps = (gh: GitHub) => ({
  issues: op({
    description:
      "Search issues and pull requests with GitHub search syntax (is:open label:bug author:x ...). `type` narrows to issues or PRs. Replaces `gh search issues` / `gh search prs`.",
    input: s.object({
      query: s.string({ description: "GitHub issue search syntax." }),
      type: s.optional(s.enum(["issue", "pr", "any"])),
      repo: s.optional(s.string({ description: "owner/name to scope to." })),
      sort: s.optional(
        s.enum(["updated", "created", "comments", "reactions", "best"], {
          description: "Default updated (newest first); best is GitHub's best match.",
        }),
      ),
      limit: limitField(30),
    }),
    annotations: reads,
    run: ({ query, type, repo, sort, limit }) =>
      searchItems(
        gh,
        scoped(
          query,
          repo,
          type === "pr" ? "is:pr" : type === "issue" ? "is:issue" : "",
        ),
        limit ?? 30,
        sort,
      ),
  }),
  code: op({
    description:
      "Search code (GitHub code search syntax) with matching fragments. Replaces `gh search code`.",
    input: s.object({
      query: s.string(),
      repo: s.optional(s.string()),
      limit: limitField(20),
    }),
    annotations: reads,
    run: async ({ query, repo, limit }) => {
      const { raw, total, truncated } = await searchPage(
        gh, "search/code", limit ?? 20, { q: scoped(query, repo, "") }, "application/vnd.github.text-match+json",
      );
      const items = raw.map((c) => ({
        repo: str(c, "repository", "full_name"),
        path: str(c, "path"),
        url: str(c, "html_url"),
        fragments: [at(c, "text_matches")].flat().flatMap((m) => {
          const f = optStr(m, "fragment");
          return f === null ? [] : [f];
        }),
      }));
      return { total, items, truncated };
    },
  }),
  repos: op({
    description: "Search repositories. Replaces `gh search repos`.",
    input: s.object({ query: s.string(), limit: limitField(20) }),
    annotations: reads,
    run: async ({ query, limit }) => {
      const { raw, total, truncated } = await searchPage(gh, "search/repositories", limit ?? 20, { q: query });
      const items = raw.map((r) => ({
        repo: str(r, "full_name"),
        description: optStr(r, "description"),
        stars: num(r, "stargazers_count"),
        url: str(r, "html_url"),
        pushedAt: optStr(r, "pushed_at"),
      }));
      return { total, items, truncated };
    },
  }),
});
