// Line review comments outside a submitted review: add one, edit or delete one, and start, add to and submit a
// pending review (P1 item 11 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { irreversible, numberField, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optNum, optStr, str } from "./read.ts";

const reviewComment = (c: unknown) => ({ id: num(c, "id"), path: str(c, "path"), line: optNum(c, "line"), body: str(c, "body"), url: str(c, "html_url") });

/** A suggested change in GitHub's syntax: the lines that replace the commented range. */
const suggestion = (replacement: string) => `\`\`\`suggestion\n${replacement}\n\`\`\``;

export const reviewCommentOps = (gh: GitHub) => ({
  lineComment: op({
    description:
      "Comment on a line (or a startLine..line range) of a PR's diff right away, without a review; suggest puts the replacement lines in a suggestion block, or inReplyTo answers an existing review comment. Replaces `gh api .../pulls/{n}/comments`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      body: s.string(),
      path: s.optional(s.string()),
      line: s.optional(s.integer()),
      startLine: s.optional(s.integer()),
      side: s.optional(s.enum(["LEFT", "RIGHT"])),
      suggest: s.optional(s.string({ description: "Replacement text for the commented lines (appended as a suggestion)." })),
      inReplyTo: s.optional(s.integer({ description: "Review comment id to reply to (path and line are then not needed)." })),
    }),
    annotations: writes,
    run: async ({ repo, number, body, path, line, startLine, side, suggest, inReplyTo }) => {
      const r = await gh.repo(repo);
      const text = suggest === undefined ? body : `${body}\n\n${suggestion(suggest)}`;
      if (inReplyTo !== undefined)
        return reviewComment(await gh.rest("POST", `repos/${r.full}/pulls/${number}/comments/${inReplyTo}/replies`, { body: { body: text } }));
      const pr = await gh.rest("GET", `repos/${r.full}/pulls/${number}`);
      return reviewComment(
        await gh.rest("POST", `repos/${r.full}/pulls/${number}/comments`, {
          body: {
            body: text,
            commit_id: str(pr, "head", "sha"),
            path,
            line,
            side: side ?? "RIGHT",
            ...(startLine === undefined ? {} : { start_line: startLine, start_side: side ?? "RIGHT" }),
          },
        }),
      );
    },
  }),
  editComment: op({
    description: "Replace the body of a review comment by id.",
    input: s.object({ repo: repoField, id: s.integer(), body: s.string() }),
    annotations: writes,
    run: async ({ repo, id, body }) => {
      const r = await gh.repo(repo);
      return reviewComment(await gh.rest("PATCH", `repos/${r.full}/pulls/comments/${id}`, { body: { body } }));
    },
  }),
  deleteComment: op({
    description: "Delete a review comment by id.",
    input: s.object({ repo: repoField, id: s.integer() }),
    annotations: irreversible,
    run: async ({ repo, id }) => {
      const r = await gh.repo(repo);
      await gh.rest("DELETE", `repos/${r.full}/pulls/comments/${id}`);
      return { repo: r.full, id, deleted: true };
    },
  }),
  pendingReview: op({
    description:
      "Start a pending (unsubmitted) review with line comments that only you see until submitted; then submitReview publishes it with an event. Lets several comments land as one review.",
    input: s.object({
      repo: repoField,
      number: numberField,
      comments: s.array(s.object({ path: s.string(), line: s.integer(), body: s.string(), startLine: s.optional(s.integer()) })),
    }),
    annotations: writes,
    run: async ({ repo, number, comments }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("POST", `repos/${r.full}/pulls/${number}/reviews`, {
        body: { comments: comments.map((c) => ({ path: c.path, line: c.line, body: c.body, ...(c.startLine === undefined ? {} : { start_line: c.startLine }) })) },
      });
      return { repo: r.full, number, reviewId: num(res, "id"), state: str(res, "state") };
    },
  }),
  submitReview: op({
    description: "Submit a pending review (from pendingReview) as approve, request_changes or comment, with an optional body.",
    input: s.object({ repo: repoField, number: numberField, reviewId: s.integer(), event: s.enum(["approve", "request_changes", "comment"]), body: s.optional(s.string()) }),
    annotations: writes,
    run: async ({ repo, number, reviewId, event, body }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("POST", `repos/${r.full}/pulls/${number}/reviews/${reviewId}/events`, {
        body: { event: event.toUpperCase(), ...(body === undefined ? {} : { body }) },
      });
      return { repo: r.full, number, reviewId, state: str(res, "state"), url: optStr(res, "html_url") };
    },
  }),
});
