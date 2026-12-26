import { op, s } from "../vendor/surface/index.ts";
import { irreversible, numberField, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { commentOp, editLabels } from "./issues-write.ts";
import { deleteHead, mergeOp } from "./merge.ts";
import { guardOp } from "./merge-guard.ts";
import { pullNodeId } from "./pulls-read.ts";
import { at, bool, num, optStr, str } from "./read.ts";

const created = (p: unknown) => ({
  number: num(p, "number"),
  url: str(p, "html_url"),
  state: str(p, "state"),
  draft: bool(p, "draft"),
});

export const pullWriteOps = (gh: GitHub) => ({
  create: op({
    description:
      "Open a pull request. `base` defaults to the repo's default branch. Once the PR exists the call does not throw: a label or reviewer step that fails comes back in warnings, so retrying never meets 'a pull request already exists'. Replaces `gh pr create`.",
    input: s.object({
      repo: repoField,
      title: s.string(),
      head: s.string({
        description: "Branch with the changes (owner:branch for a fork).",
      }),
      base: s.optional(s.string()),
      body: s.optional(s.string()),
      draft: s.optional(s.boolean()),
      labels: s.optional(s.array(s.string())),
      reviewers: s.optional(s.array(s.string())),
    }),
    annotations: writes,
    run: async ({
      repo,
      title,
      head,
      base,
      body,
      draft,
      labels,
      reviewers,
    }) => {
      const r = await gh.repo(repo);
      const target =
        base ?? str(await gh.rest("GET", `repos/${r.full}`), "default_branch");
      const p = await gh.rest("POST", `repos/${r.full}/pulls`, {
        body: {
          title,
          head,
          base: target,
          body: body ?? "",
          draft: draft ?? false,
        },
      });
      const number = num(p, "number");
      const warnings: string[] = [];
      const step = async (what: string, run: () => Promise<unknown>) => {
        try {
          await run();
        } catch (error) {
          warnings.push(
            `${what}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      if (labels?.length)
        await step("labels", () =>
          editLabels(gh, r.full, number, labels, []),
        );
      if (reviewers?.length)
        await step("reviewers", () =>
          gh.rest(
            "POST",
            `repos/${r.full}/pulls/${number}/requested_reviewers`,
            { body: { reviewers } },
          ),
        );
      return { repo: r.full, ...created(p), base: target, warnings };
    },
  }),
  edit: op({
    description:
      "Change a PR's title, body, base, open/closed state, milestone (null clears it) or whether maintainers can push to a fork's head; add or remove labels, reviewers (users or teams) and assignees. Replaces `gh pr edit` / `gh pr reopen`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      title: s.optional(s.string()),
      body: s.optional(s.string()),
      base: s.optional(s.string()),
      state: s.optional(s.enum(["open", "closed"])),
      addLabels: s.optional(s.array(s.string())),
      removeLabels: s.optional(s.array(s.string())),
      addReviewers: s.optional(s.array(s.string())),
      removeReviewers: s.optional(s.array(s.string())),
      addTeamReviewers: s.optional(s.array(s.string({ description: "Team slug." }))),
      removeTeamReviewers: s.optional(s.array(s.string())),
      addAssignees: s.optional(s.array(s.string())),
      removeAssignees: s.optional(s.array(s.string())),
      milestone: s.optional(s.json<number | null>({ type: ["integer", "null"], description: "Milestone number; null removes it." })),
      maintainerCanModify: s.optional(s.boolean()),
    }),
    annotations: writes,
    run: async ({
      repo,
      number,
      title,
      body,
      base,
      state,
      addLabels,
      removeLabels,
      addReviewers,
      removeReviewers,
      addTeamReviewers,
      removeTeamReviewers,
      addAssignees,
      removeAssignees,
      milestone,
      maintainerCanModify,
    }) => {
      const r = await gh.repo(repo);
      const patch = Object.fromEntries(
        Object.entries({ title, body, base, state, maintainer_can_modify: maintainerCanModify }).filter(
          ([, v]) => v !== undefined,
        ),
      );
      if (milestone !== undefined)
        await gh.rest("PATCH", `repos/${r.full}/issues/${number}`, { body: { milestone } });
      const p =
        Object.keys(patch).length > 0
          ? await gh.rest("PATCH", `repos/${r.full}/pulls/${number}`, {
              body: patch,
            })
          : await gh.rest("GET", `repos/${r.full}/pulls/${number}`);
      const labels = await editLabels(
        gh,
        r.full,
        number,
        addLabels ?? [],
        removeLabels ?? [],
      );
      const reviewers = `repos/${r.full}/pulls/${number}/requested_reviewers`;
      if (addReviewers?.length || addTeamReviewers?.length)
        await gh.rest("POST", reviewers, { body: { reviewers: addReviewers ?? [], team_reviewers: addTeamReviewers ?? [] } });
      if (removeReviewers?.length || removeTeamReviewers?.length)
        await gh.rest("DELETE", reviewers, { body: { reviewers: removeReviewers ?? [], team_reviewers: removeTeamReviewers ?? [] } });
      const assignees = `repos/${r.full}/issues/${number}/assignees`;
      if (addAssignees?.length) await gh.rest("POST", assignees, { body: { assignees: addAssignees } });
      if (removeAssignees?.length) await gh.rest("DELETE", assignees, { body: { assignees: removeAssignees } });
      return {
        repo: r.full,
        ...created(p),
        ...(labels === undefined ? {} : { labels }),
      };
    },
  }),
  comment: commentOp(
    gh,
    "Add a conversation comment to a PR, or edit one of yours by id. Replaces `gh pr comment`.",
  ),
  merge: mergeOp(gh),
  guard: guardOp(gh),
  ready: op({
    description:
      "Mark a draft PR ready for review, or with undo turn it back into a draft. Replaces `gh pr ready [--undo]`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      undo: s.optional(s.boolean()),
    }),
    annotations: { ...writes, idempotent: true },
    run: async ({ repo, number, undo }) => {
      const r = await gh.repo(repo);
      const pr = await pullNodeId(gh, r.full, number);
      const mutation =
        undo === true
          ? "convertPullRequestToDraft"
          : "markPullRequestReadyForReview";
      const data = await gh.graphql(
        `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{isDraft}}}`,
        { id: pr.id },
      );
      return {
        repo: r.full,
        number,
        draft: at(data, mutation, "pullRequest", "isDraft") === true,
      };
    },
  }),
  close: op({
    description:
      "Close a PR without merging, optionally leaving a comment first and deleting its same-repo head branch. Replaces `gh pr close`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      comment: s.optional(s.string()),
      deleteBranch: s.optional(s.boolean()),
    }),
    annotations: irreversible,
    run: async ({ repo, number, comment, deleteBranch }) => {
      const r = await gh.repo(repo);
      if (comment !== undefined)
        await gh.rest("POST", `repos/${r.full}/issues/${number}/comments`, {
          body: { body: comment },
        });
      const p = await gh.rest("PATCH", `repos/${r.full}/pulls/${number}`, {
        body: { state: "closed" },
      });
      const branchDeleted =
        deleteBranch === true
          ? await deleteHead(
              gh,
              r,
              str(p, "head", "ref"),
              optStr(p, "head", "repo", "full_name"),
            )
          : false;
      return { repo: r.full, ...created(p), branchDeleted };
    },
  }),
});
