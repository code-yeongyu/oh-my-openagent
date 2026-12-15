// Conversation comments of an issue or PR by id and in full: the listing `issue.view({ comments })` caps at 100, and
// the get and delete that agents reach through `gh api .../issues/comments/{id}`.
import { op, s } from "../vendor/surface/index.ts";
import { irreversible, limitField, numberField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optStr, str } from "./read.ts";

const idField = s.integer({ description: "Comment id (the number after #issuecomment- in its URL)." });

const comment = (c: unknown) => ({
  id: num(c, "id"),
  author: optStr(c, "user", "login"),
  createdAt: str(c, "created_at"),
  updatedAt: optStr(c, "updated_at"),
  url: str(c, "html_url"),
  body: optStr(c, "body") ?? "",
});

export const issueCommentsOp = (gh: GitHub) =>
  op({
    description:
      "Every conversation comment of an issue or PR, oldest first, with ids; since keeps only those updated after a time. truncated says the limit cut the list. Replaces `gh api .../issues/{n}/comments --paginate`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      since: s.optional(s.string({ description: "ISO 8601 timestamp." })),
      limit: limitField(300),
    }),
    annotations: reads,
    run: async ({ repo, number, since, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 300;
      const raw = await gh.list(`repos/${r.full}/issues/${number}/comments`, max + 1, { query: { since } });
      return { repo: r.full, number, items: raw.slice(0, max).map(comment), truncated: raw.length > max };
    },
  });

export const commentOps = (gh: GitHub) => ({
  view: op({
    description:
      "One issue or PR conversation comment by id, with the issue it belongs to. Replaces `gh api .../issues/comments/{id}`.",
    input: s.object({ repo: repoField, id: idField }),
    annotations: reads,
    run: async ({ repo, id }) => {
      const r = await gh.repo(repo);
      const c = await gh.rest("GET", `repos/${r.full}/issues/comments/${id}`);
      const issueUrl = optStr(c, "issue_url") ?? "";
      return { repo: r.full, ...comment(c), number: Number(issueUrl.slice(issueUrl.lastIndexOf("/") + 1)) || null };
    },
  }),
  delete: op({
    description:
      "Delete an issue or PR conversation comment by id. Edit one with issue.comment({ editId }) or pr.comment({ editId }). Replaces `gh api -X DELETE .../issues/comments/{id}`.",
    input: s.object({ repo: repoField, id: idField }),
    annotations: irreversible,
    run: async ({ repo, id }) => {
      const r = await gh.repo(repo);
      await gh.rest("DELETE", `repos/${r.full}/issues/comments/${id}`);
      return { repo: r.full, id, deleted: true };
    },
  }),
});
