// `pr list`: the pulls API for plain state/base/head filters, GraphQL search for the rest. Both paths return the
// same item, with head and base SHAs and merge facts, and say whether the limit cut the list.
import { op, s } from "../vendor/surface/index.ts";
import { limitField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { at, bool, nodes, num, optNum, optStr, str } from "./read.ts";

const SEARCH = `query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){
issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number title state isDraft author{login}
headRefName headRefOid headRepository{nameWithOwner} baseRefName baseRefOid url createdAt updatedAt mergedAt mergeCommit{oid}}}}}`;

const fromRest = (p: unknown) => {
  const mergedAt = optStr(p, "merged_at");
  return {
    number: num(p, "number"),
    title: str(p, "title"),
    state: mergedAt === null ? str(p, "state") : "merged",
    draft: bool(p, "draft"),
    author: optStr(p, "user", "login"),
    head: optStr(p, "head", "ref"),
    headSha: optStr(p, "head", "sha"),
    headRepo: optStr(p, "head", "repo", "full_name"),
    base: optStr(p, "base", "ref"),
    baseSha: optStr(p, "base", "sha"),
    url: str(p, "html_url"),
    createdAt: optStr(p, "created_at"),
    updatedAt: optStr(p, "updated_at"),
    mergedAt,
    mergeCommit: mergedAt === null ? null : optStr(p, "merge_commit_sha"),
  };
};

const fromGraphql = (p: unknown) => ({
  number: num(p, "number"),
  title: str(p, "title"),
  state: str(p, "state").toLowerCase(),
  draft: bool(p, "isDraft"),
  author: optStr(p, "author", "login"),
  head: optStr(p, "headRefName"),
  headSha: optStr(p, "headRefOid"),
  headRepo: optStr(p, "headRepository", "nameWithOwner"),
  base: optStr(p, "baseRefName"),
  baseSha: optStr(p, "baseRefOid"),
  url: str(p, "url"),
  createdAt: optStr(p, "createdAt"),
  updatedAt: optStr(p, "updatedAt"),
  mergedAt: optStr(p, "mergedAt"),
  mergeCommit: optStr(p, "mergeCommit", "oid"),
});

const searchPulls = async (gh: GitHub, q: string, max: number) => {
  const items: ReturnType<typeof fromGraphql>[] = [];
  let after: string | null = null;
  let total = 0;
  do {
    const data = await gh.graphql(SEARCH, {
      q,
      first: Math.min(100, max - items.length),
      after,
    });
    total = optNum(data, "search", "issueCount") ?? 0;
    items.push(
      ...nodes(data, "search")
        .filter((n) => at(n, "number") !== undefined)
        .map(fromGraphql),
    );
    after =
      at(data, "search", "pageInfo", "hasNextPage") === true
        ? optStr(data, "search", "pageInfo", "endCursor")
        : null;
  } while (after !== null && items.length < max);
  return { total, items };
};

export const pullListOp = (gh: GitHub) =>
  op({
    description:
      "List pull requests with head and base SHAs, merged state, mergedAt and the merge commit. Plain state/base/head filters use the pulls API; author, label, merged-only or free text go through search, which also returns total. truncated says the limit cut the list. Replaces `gh pr list --json ...`.",
    input: s.object({
      repo: repoField,
      state: s.optional(s.enum(["open", "closed", "merged", "all"])),
      base: s.optional(s.string({ description: "Base branch." })),
      head: s.optional(
        s.string({ description: "Head branch (owner:branch for forks)." }),
      ),
      author: s.optional(s.string()),
      label: s.optional(s.string()),
      search: s.optional(
        s.string({ description: "Extra GitHub search qualifiers or words." }),
      ),
      limit: limitField(30),
    }),
    annotations: reads,
    run: async ({ repo, state, base, head, author, label, search, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 30;
      if (
        author !== undefined ||
        label !== undefined ||
        search !== undefined ||
        state === "merged"
      ) {
        const q = [
          `repo:${r.full}`,
          "is:pr",
          state === "merged"
            ? "is:merged"
            : state === "all"
              ? ""
              : `is:${state ?? "open"}`,
          base === undefined ? "" : `base:${base}`,
          head === undefined ? "" : `head:${head}`,
          author === undefined ? "" : `author:${author}`,
          label === undefined ? "" : `label:"${label}"`,
          search ?? "",
          "sort:updated-desc",
        ];
        const found = await searchPulls(gh, q.filter(Boolean).join(" "), max);
        return {
          repo: r.full,
          items: found.items,
          total: found.total,
          truncated: found.total > found.items.length,
        };
      }
      const raw = await gh.list(`repos/${r.full}/pulls`, max + 1, {
        query: {
          state: state ?? "open",
          base,
          head:
            head === undefined || head.includes(":")
              ? head
              : `${r.owner}:${head}`,
          sort: "updated",
          direction: "desc",
        },
      });
      return {
        repo: r.full,
        items: raw.slice(0, max).map(fromRest),
        truncated: raw.length > max,
      };
    },
  });
