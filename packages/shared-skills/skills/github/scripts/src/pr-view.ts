import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { numberField, reads, repoField } from "./fields.ts";
import type { GitHub, Repo } from "./http.ts";
import { at, bool, names, nodes, num, optNum, optStr, str } from "./read.ts";

const VIEW = `query($owner:String!,$name:String!,$number:Int!,$comments:Int!,$commits:Int!,$withCommits:Boolean!){repository(owner:$owner,name:$name){pullRequest(number:$number){
id number title url state isDraft merged mergedAt mergedBy{login} mergeCommit{oid} closedAt createdAt updatedAt body author{login}
headRefName headRefOid baseRefName baseRefOid headRepository{nameWithOwner} isInMergeQueue
autoMergeRequest{enabledAt mergeMethod enabledBy{login} commitHeadline} mergeable mergeStateStatus reviewDecision
additions deletions changedFiles labels(first:50){nodes{name}} assignees(first:20){nodes{login}}
reviewRequests(first:20){nodes{requestedReviewer{... on User{login} ... on Team{slug}}}}
latestReviews(first:20){nodes{author{login} state submittedAt}} closingIssuesReferences(first:20){nodes{number}}
commits(last:1){nodes{commit{statusCheckRollup{state}}}}
commitList:commits(last:$commits) @include(if:$withCommits){totalCount nodes{commit{oid messageHeadline committedDate author{name user{login}}}}}
comments(last:$comments){totalCount nodes{databaseId author{login} body createdAt url}}}}}`;

// GitHub answers pullRequest(number) for an issue number with null; say which kind the number is.
const notAPull = async (gh: GitHub, r: Repo, number: number) => {
  const kind = await gh
    .graphql(
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){__typename}}}",
      { owner: r.owner, name: r.name, number },
    )
    .then((d) => at(d, "repository", "issueOrPullRequest", "__typename"))
    .catch(() => undefined);
  return kind === "Issue"
    ? new SurfaceError(
        "not_found",
        `#${number} in ${r.full} is an issue, not a pull request`,
        `read it with issue.view({ number: ${number} })`,
      )
    : new SurfaceError(
        "not_found",
        `no pull request #${number} in ${r.full}`,
        "check the number",
      );
};

export const pullViewOp = (gh: GitHub) =>
  op({
    description:
      "One pull request: state, draft/merged, merge commit, who merged it, auto-merge request and merge-queue state, mergeability, review decision, head and base SHA, labels, reviewers, linked issues, rollup check state, and optionally its last N commits and comments (with ids). Replaces `gh pr view --json ...` including mergeCommit, mergedBy, baseRefOid, autoMergeRequest and commits.",
    input: s.object({
      repo: repoField,
      number: numberField,
      comments: s.optional(
        s.integer({
          description:
            "How many of the latest conversation comments to include (default 0, max 100).",
        }),
      ),
      body: s.optional(
        s.boolean({
          description: "Include the PR description (default true).",
        }),
      ),
      commits: s.optional(
        s.integer({
          description:
            "How many of the latest commits to include (default 0, max 100).",
        }),
      ),
    }),
    annotations: reads,
    run: async ({ repo, number, comments, body, commits }) => {
      const r = await gh.repo(repo);
      const data = await gh.graphql(VIEW, {
        owner: r.owner,
        name: r.name,
        number,
        comments: Math.min(comments ?? 0, 100),
        commits: Math.min(commits ?? 0, 100),
        withCommits: (commits ?? 0) > 0,
      });
      const p = at(data, "repository", "pullRequest");
      if (p === null || p === undefined) throw await notAPull(gh, r, number);
      return {
        repo: r.full,
        id: str(p, "id"),
        number: num(p, "number"),
        title: str(p, "title"),
        url: str(p, "url"),
        state: str(p, "state"),
        draft: bool(p, "isDraft"),
        merged: bool(p, "merged"),
        mergedAt: optStr(p, "mergedAt"),
        mergedBy: optStr(p, "mergedBy", "login"),
        mergeCommit: optStr(p, "mergeCommit", "oid"),
        inMergeQueue: at(p, "isInMergeQueue") === true,
        autoMerge:
          at(p, "autoMergeRequest") === null ||
          at(p, "autoMergeRequest") === undefined
            ? null
            : {
                method: optStr(p, "autoMergeRequest", "mergeMethod"),
                enabledBy: optStr(p, "autoMergeRequest", "enabledBy", "login"),
                enabledAt: optStr(p, "autoMergeRequest", "enabledAt"),
                subject: optStr(p, "autoMergeRequest", "commitHeadline"),
              },
        closedAt: optStr(p, "closedAt"),
        createdAt: str(p, "createdAt"),
        updatedAt: str(p, "updatedAt"),
        author: optStr(p, "author", "login"),
        head: str(p, "headRefName"),
        headSha: str(p, "headRefOid"),
        headRepo: optStr(p, "headRepository", "nameWithOwner"),
        base: str(p, "baseRefName"),
        baseSha: str(p, "baseRefOid"),
        mergeable: str(p, "mergeable"),
        mergeState: str(p, "mergeStateStatus"),
        reviewDecision: optStr(p, "reviewDecision"),
        checks: optStr(
          nodes(p, "commits")[0],
          "commit",
          "statusCheckRollup",
          "state",
        ),
        additions: num(p, "additions"),
        deletions: num(p, "deletions"),
        changedFiles: num(p, "changedFiles"),
        labels: names(p, "name", "labels"),
        assignees: names(p, "login", "assignees"),
        reviewRequests: nodes(p, "reviewRequests").flatMap((n) => {
          const who =
            optStr(n, "requestedReviewer", "login") ??
            optStr(n, "requestedReviewer", "slug");
          return who === null ? [] : [who];
        }),
        reviews: nodes(p, "latestReviews").map((n) => ({
          author: optStr(n, "author", "login"),
          state: str(n, "state"),
          at: optStr(n, "submittedAt"),
        })),
        closes: nodes(p, "closingIssuesReferences").map((n) =>
          num(n, "number"),
        ),
        ...(body === false ? {} : { body: optStr(p, "body") ?? "" }),
        commentCount: optNum(p, "comments", "totalCount") ?? 0,
        ...((commits ?? 0) > 0
          ? {
              commitCount: optNum(p, "commitList", "totalCount") ?? 0,
              commits: nodes(p, "commitList").map((n) => ({
                sha: str(n, "commit", "oid"),
                subject: str(n, "commit", "messageHeadline"),
                at: optStr(n, "commit", "committedDate"),
                author:
                  optStr(n, "commit", "author", "user", "login") ??
                  optStr(n, "commit", "author", "name"),
              })),
            }
          : {}),
        comments: nodes(p, "comments").map((n) => ({
          id: optNum(n, "databaseId"),
          author: optStr(n, "author", "login"),
          at: str(n, "createdAt"),
          url: str(n, "url"),
          body: str(n, "body"),
        })),
      };
    },
  });
