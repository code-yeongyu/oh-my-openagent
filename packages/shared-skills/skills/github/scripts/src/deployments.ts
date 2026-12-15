// Deployments, their statuses, environments, and the pending deployment reviews a protected environment waits on
// (P1 item 2 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, num, optNum, optStr, str } from "./read.ts";

const deployment = (d: unknown) => ({
  id: num(d, "id"),
  environment: str(d, "environment"),
  ref: str(d, "ref"),
  sha: str(d, "sha"),
  creator: optStr(d, "creator", "login"),
  createdAt: optStr(d, "created_at"),
});

export const deploymentOps = (gh: GitHub) => ({
  list: op({
    description:
      "Deployments of a repository, newest first, optionally for one environment, ref or SHA, each with its latest status when status is set. Replaces `gh api .../deployments`.",
    input: s.object({
      repo: repoField,
      environment: s.optional(s.string()),
      ref: s.optional(s.string()),
      sha: s.optional(s.string()),
      status: s.optional(s.boolean({ description: "Read each deployment's latest status (one more request each)." })),
      limit: limitField(30),
    }),
    annotations: reads,
    run: async ({ repo, environment, ref, sha, status, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 30;
      const raw = await gh.list(`repos/${r.full}/deployments`, max + 1, { query: { environment, ref, sha } });
      const items = await Promise.all(
        raw.slice(0, max).map(async (d) => {
          const base = deployment(d);
          if (status !== true) return base;
          const [latest] = await gh.list(`repos/${r.full}/deployments/${base.id}/statuses`, 1);
          return { ...base, state: optStr(latest, "state"), url: optStr(latest, "environment_url") ?? optStr(latest, "target_url") };
        }),
      );
      return { repo: r.full, items, truncated: raw.length > max };
    },
  }),
  statuses: op({
    description: "Every status of one deployment, newest first: state, description, environment URL, log URL.",
    input: s.object({ repo: repoField, id: s.integer({ description: "Deployment id." }), limit: limitField(30) }),
    annotations: reads,
    run: async ({ repo, id, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 30;
      const raw = await gh.list(`repos/${r.full}/deployments/${id}/statuses`, max + 1);
      return {
        repo: r.full,
        id,
        truncated: raw.length > max,
        items: raw.slice(0, max).map((x) => ({
          state: str(x, "state"),
          description: optStr(x, "description"),
          environmentUrl: optStr(x, "environment_url"),
          logUrl: optStr(x, "log_url"),
          createdAt: optStr(x, "created_at"),
        })),
      };
    },
  }),
  environments: op({
    description:
      "Environments of a repository with their protection rules (required reviewers, wait timer, branch policy). Replaces `gh api .../environments`.",
    input: s.object({ repo: repoField }),
    annotations: reads,
    run: async ({ repo }) => {
      const r = await gh.repo(repo);
      const max = 100;
      const raw = await gh.list(`repos/${r.full}/environments`, max + 1, { key: "environments" });
      return {
        repo: r.full,
        truncated: raw.length > max,
        items: raw.slice(0, max).map((e) => ({
          name: str(e, "name"),
          url: optStr(e, "html_url"),
          rules: arr(at(e, "protection_rules") ?? [], "protection_rules").map((p) => ({
            type: str(p, "type"),
            waitMinutes: optNum(p, "wait_timer"),
            reviewers: arr(at(p, "reviewers") ?? [], "reviewers").map(
              (v) => optStr(v, "reviewer", "login") ?? optStr(v, "reviewer", "slug") ?? "",
            ),
          })),
          branchPolicy: at(e, "deployment_branch_policy") ?? null,
        })),
      };
    },
  }),
  pending: op({
    description:
      "The deployments a workflow run is waiting on (environments with required reviewers): environment, whether the token may approve, who can, and the wait timer. Then deployment.review approves or rejects them.",
    input: s.object({ repo: repoField, runId: s.integer() }),
    annotations: reads,
    run: async ({ repo, runId }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("GET", `repos/${r.full}/actions/runs/${runId}/pending_deployments`);
      return {
        repo: r.full,
        runId,
        truncated: false,
        items: (Array.isArray(res) ? res : []).map((p) => ({
          environmentId: num(p, "environment", "id"),
          environment: str(p, "environment", "name"),
          canApprove: at(p, "current_user_can_approve") === true,
          waitMinutes: optNum(p, "wait_timer"),
          reviewers: arr(at(p, "reviewers") ?? [], "reviewers").map(
            (v) => optStr(v, "reviewer", "login") ?? optStr(v, "reviewer", "slug") ?? "",
          ),
        })),
      };
    },
  }),
  review: op({
    description:
      "Approve or reject a run's pending deployments for the given environment ids (from deployment.pending), with a comment. Replaces the Review deployments button.",
    input: s.object({
      repo: repoField,
      runId: s.integer(),
      environmentIds: s.array(s.integer()),
      state: s.enum(["approved", "rejected"]),
      comment: s.string(),
    }),
    annotations: writes,
    run: async ({ repo, runId, environmentIds, state, comment }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("POST", `repos/${r.full}/actions/runs/${runId}/pending_deployments`, {
        body: { environment_ids: environmentIds, state, comment },
      });
      return { repo: r.full, runId, state, deployments: (Array.isArray(res) ? res : []).map(deployment) };
    },
  }),
});

