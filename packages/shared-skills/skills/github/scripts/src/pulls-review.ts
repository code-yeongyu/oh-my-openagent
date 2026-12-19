// Reviews: submit one, read reviews and their line threads, reply in a thread, resolve it, dismiss a review.
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { numberField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { at, bool, nodes, num, optNum, optStr, str } from "./read.ts";

// Reviews and threads are paged separately with their own cursors; a skip flag stops re-reading the finished one.
const REVIEWS = `query($owner:String!,$name:String!,$number:Int!,$ra:String,$ta:String,$skipReviews:Boolean!,$skipThreads:Boolean!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviewDecision
reviews(first:100,after:$ra) @skip(if:$skipReviews){totalCount pageInfo{hasNextPage endCursor} nodes{id author{login} state body submittedAt url}}
reviewThreads(first:100,after:$ta) @skip(if:$skipThreads){totalCount pageInfo{hasNextPage endCursor} nodes{id path line startLine isOutdated isResolved resolvedBy{login}
comments(first:100){totalCount nodes{id author{login} body createdAt url}}}}}}}`;

type Page = { readonly nodes: unknown[]; total: number; after: string | null; done: boolean };
const page = (): Page => ({ nodes: [], total: 0, after: null, done: false });
const take = (p: Page, conn: unknown, limit: number) => {
  p.nodes.push(...nodes(conn));
  p.total = optNum(conn, "totalCount") ?? p.nodes.length;
  p.after = at(conn, "pageInfo", "hasNextPage") === true ? optStr(conn, "pageInfo", "endCursor") : null;
  p.done = p.after === null || p.nodes.length >= limit;
};

const threadIdField = s.string({
  description: "Review thread id from `pr reviews` (threads[].id).",
});

const comment = (c: unknown) => ({
  id: str(c, "id"),
  author: optStr(c, "author", "login"),
  body: str(c, "body"),
  createdAt: str(c, "createdAt"),
  url: str(c, "url"),
});

export const pullReviewOps = (gh: GitHub) => ({
  review: op({
    description:
      "Submit a review on a PR: approve, request changes or comment, optionally with comments on lines of the diff. `body` is required unless approving or sending line comments with a comment review. Replaces `gh pr review`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      event: s.enum(["approve", "request_changes", "comment"]),
      commitId: s.optional(s.string({ description: "SHA of the commit reviewed (default: latest PR head)." })),
      body: s.optional(s.string()),
      comments: s.optional(
        s.array(
          s.object({
            path: s.string(),
            line: s.integer({
              description: "Line in the file (the last one of a range).",
            }),
            startLine: s.optional(s.integer()),
            side: s.optional(
              s.enum(["LEFT", "RIGHT"], {
                description: "RIGHT (default) is the new version.",
              }),
            ),
            body: s.string(),
          }),
        ),
      ),
    }),
    annotations: writes,
    run: async ({ repo, number, event, commitId, body, comments }) => {
      const lineComments = comments ?? [];
      const needsBody =
        event === "request_changes" ||
        (event === "comment" && lineComments.length === 0);
      if (needsBody && (body === undefined || body === ""))
        throw new SurfaceError(
          "usage",
          `a ${event} review needs a body`,
          "pass body",
        );
      const r = await gh.repo(repo);
      const v = await gh.rest(
        "POST",
        `repos/${r.full}/pulls/${number}/reviews`,
        {
          body: {
            event: event.toUpperCase(),
            ...(commitId === undefined ? {} : { commit_id: commitId }),
            ...(body === undefined ? {} : { body }),
            ...(lineComments.length === 0
              ? {}
              : {
                  comments: lineComments.map((c) => ({
                    path: c.path,
                    line: c.line,
                    side: c.side ?? "RIGHT",
                    body: c.body,
                    ...(c.startLine === undefined
                      ? {}
                      : { start_line: c.startLine }),
                  })),
                }),
          },
        },
      );
      return {
        repo: r.full,
        number,
        id: num(v, "id"),
        state: str(v, "state"),
        url: str(v, "html_url"),
      };
    },
  }),
  reviews: op({
    description:
      "A PR's reviews with their bodies, and its line-comment threads with path, line, resolved and outdated flags and their comments, paged up to limit each (default 1000). totals and truncated say whether anything was cut; a thread with more than 100 comments says so in commentsTruncated. `unresolvedOnly` keeps the threads still open. Replaces `gh pr view --json reviews` plus the review threads gh does not show.",
    input: s.object({
      repo: repoField,
      number: numberField,
      unresolvedOnly: s.optional(s.boolean()),
      limit: s.optional(
        s.integer({ description: "Most reviews and most threads to read (default 1000 each)." }),
      ),
    }),
    annotations: reads,
    run: async ({ repo, number, unresolvedOnly, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 1000;
      const reviews = page();
      const threadPage = page();
      let pr: unknown;
      while (!reviews.done || !threadPage.done) {
        pr = at(
          await gh.graphql(REVIEWS, {
            owner: r.owner,
            name: r.name,
            number,
            ra: reviews.after,
            ta: threadPage.after,
            skipReviews: reviews.done,
            skipThreads: threadPage.done,
          }),
          "repository",
          "pullRequest",
        );
        if (pr === null || pr === undefined)
          throw new SurfaceError("not_found", `no pull request #${number} in ${r.full}`, "check the number");
        if (!reviews.done) take(reviews, at(pr, "reviews"), max);
        if (!threadPage.done) take(threadPage, at(pr, "reviewThreads"), max);
      }
      const threads = threadPage.nodes.slice(0, max).map((t) => ({
        id: str(t, "id"),
        path: str(t, "path"),
        line: optNum(t, "line"),
        // GitHub reports a one-line thread with startLine equal to line; only a real range keeps it.
        startLine:
          optNum(t, "startLine") === optNum(t, "line")
            ? null
            : optNum(t, "startLine"),
        resolved: bool(t, "isResolved"),
        resolvedBy: optStr(t, "resolvedBy", "login"),
        outdated: bool(t, "isOutdated"),
        comments: nodes(t, "comments").map(comment),
        commentsTruncated: (optNum(t, "comments", "totalCount") ?? 0) > nodes(t, "comments").length,
      }));
      return {
        repo: r.full,
        number,
        reviewDecision: optStr(pr, "reviewDecision"),
        totals: { reviews: reviews.total, threads: threadPage.total },
        truncated: reviews.total > Math.min(reviews.nodes.length, max) || threadPage.total > Math.min(threadPage.nodes.length, max),
        reviews: reviews.nodes.slice(0, max).map((v) => ({
          id: str(v, "id"),
          author: optStr(v, "author", "login"),
          state: str(v, "state"),
          body: str(v, "body"),
          submittedAt: optStr(v, "submittedAt"),
          url: str(v, "url"),
        })),
        threads:
          unresolvedOnly === true
            ? threads.filter((t) => !t.resolved)
            : threads,
      };
    },
  }),
  replyToThread: op({
    description:
      "Reply inside a review thread (the line-comment conversation), for example to say what the fix was.",
    input: s.object({ threadId: threadIdField, body: s.string() }),
    annotations: writes,
    run: async ({ threadId, body }) => {
      const data = await gh.graphql(
        `mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id author{login} body createdAt url}}}`,
        { id: threadId, body },
      );
      return {
        threadId,
        ...comment(at(data, "addPullRequestReviewThreadReply", "comment")),
      };
    },
  }),
  resolveThread: op({
    description:
      "Mark a review thread resolved, or with undo reopen it. Resolve only after the reply or the fix it asks for is in.",
    input: s.object({
      threadId: threadIdField,
      undo: s.optional(s.boolean()),
    }),
    annotations: writes,
    run: async ({ threadId, undo }) => {
      const field =
        undo === true ? "unresolveReviewThread" : "resolveReviewThread";
      const data = await gh.graphql(
        `mutation($id:ID!){${field}(input:{threadId:$id}){thread{id isResolved}}}`,
        { id: threadId },
      );
      return { threadId, resolved: bool(data, field, "thread", "isResolved") };
    },
  }),
  dismissReview: op({
    description:
      "Dismiss an approving or change-requesting review with a message, so it no longer counts toward the review decision.",
    input: s.object({
      reviewId: s.string({
        description: "Review id from `pr reviews` (reviews[].id).",
      }),
      message: s.string(),
    }),
    annotations: writes,
    run: async ({ reviewId, message }) => {
      const data = await gh.graphql(
        `mutation($id:ID!,$message:String!){dismissPullRequestReview(input:{pullRequestReviewId:$id,message:$message}){pullRequestReview{id state}}}`,
        { id: reviewId, message },
      );
      return {
        reviewId,
        state: str(
          data,
          "dismissPullRequestReview",
          "pullRequestReview",
          "state",
        ),
      };
    },
  }),
});
