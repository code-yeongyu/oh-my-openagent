// Discussions beyond list/view/create/edit/comment: categories, close and reopen, mark an answer, delete (P1 item 25
// of #16013).
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { irreversible, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { lookup } from "./discussion-lookup.ts";
import { bool, nodes, optStr, str } from "./read.ts";

const numberField = s.integer({ description: "Discussion number." });

export const discussionExtraOps = (gh: GitHub) => ({
  categories: op({
    description: "Discussion categories of a repository with slug, emoji and whether they take answers (Q&A).",
    input: s.object({ repo: repoField }),
    annotations: reads,
    run: async ({ repo }) => {
      const r = await gh.repo(repo);
      const data = await gh.graphql(
        "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){discussionCategories(first:100){pageInfo{hasNextPage} nodes{name slug emoji isAnswerable description}}}}",
        { owner: r.owner, name: r.name },
      );
      return {
        repo: r.full,
        truncated: bool(data, "repository", "discussionCategories", "pageInfo", "hasNextPage"),
        items: nodes(data, "repository", "discussionCategories").map((c) => ({
          name: str(c, "name"),
          slug: str(c, "slug"),
          emoji: optStr(c, "emoji"),
          answerable: bool(c, "isAnswerable"),
          description: optStr(c, "description"),
        })),
      };
    },
  }),
  close: op({
    description: "Close a discussion as resolved, outdated or duplicate, or with undo reopen it.",
    input: s.object({ repo: repoField, number: numberField, reason: s.optional(s.enum(["resolved", "outdated", "duplicate"])), undo: s.optional(s.boolean()) }),
    annotations: writes,
    run: async ({ repo, number, reason, undo }) => {
      const r = await gh.repo(repo);
      const { discussionId } = await lookup(gh, r, { number });
      if (undo === true)
        await gh.graphql("mutation($id:ID!){reopenDiscussion(input:{discussionId:$id}){discussion{closed}}}", { id: discussionId });
      else
        await gh.graphql("mutation($id:ID!,$reason:DiscussionCloseReason){closeDiscussion(input:{discussionId:$id,reason:$reason}){discussion{closed}}}", {
          id: discussionId,
          reason: (reason ?? "resolved").toUpperCase(),
        });
      return { repo: r.full, number, closed: undo !== true };
    },
  }),
  markAnswer: op({
    description: "Mark a comment (its node id, from discussion.view) as the answer of a Q&A discussion, or with undo unmark it.",
    input: s.object({ repo: repoField, commentId: s.string({ description: "Discussion comment node id." }), undo: s.optional(s.boolean()) }),
    annotations: writes,
    run: async ({ repo, commentId, undo }) => {
      const r = await gh.repo(repo);
      const field = undo === true ? "unmarkDiscussionCommentAsAnswer" : "markDiscussionCommentAsAnswer";
      await gh.graphql(`mutation($id:ID!){${field}(input:{id:$id}){discussion{isAnswered}}}`, { id: commentId });
      return { repo: r.full, commentId, answer: undo !== true };
    },
  }),
  delete: op({
    description: "Delete a discussion; confirm must equal its number.",
    input: s.object({ repo: repoField, number: numberField, confirm: s.optional(s.integer()) }),
    annotations: irreversible,
    run: async ({ repo, number, confirm }) => {
      if (confirm !== number) throw new SurfaceError("usage", `deleting discussion #${number} needs confirm: ${number}`, "repeat the number to confirm");
      const r = await gh.repo(repo);
      const { discussionId } = await lookup(gh, r, { number });
      await gh.graphql("mutation($id:ID!){deleteDiscussion(input:{id:$id}){discussion{number}}}", { id: discussionId });
      return { repo: r.full, number, deleted: true };
    },
  }),
});
