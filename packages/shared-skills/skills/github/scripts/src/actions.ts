import { op, s } from "../vendor/surface/index.ts";
import { enc, limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { FAILED } from "./run-log-jobs.ts";
import { runLogOps } from "./run-logs.ts";
import { resolveWorkflow } from "./workflows.ts";
import { arr, at, num, optNum, optStr, str } from "./read.ts";

const runIdField = s.integer({
  description:
    "Workflow run id (databaseId; the number in .../actions/runs/<id>).",
});

export const runSummary = (w: unknown) => ({
  id: num(w, "id"),
  workflow: optStr(w, "name"),
  title: optStr(w, "display_title"),
  status: str(w, "status"),
  conclusion: optStr(w, "conclusion"),
  event: str(w, "event"),
  branch: optStr(w, "head_branch"),
  sha: str(w, "head_sha"),
  attempt: optNum(w, "run_attempt") ?? 1,
  createdAt: str(w, "created_at"),
  updatedAt: optStr(w, "updated_at"),
  url: str(w, "html_url"),
});

const jobSummary = (j: unknown) => ({
  id: num(j, "id"),
  name: str(j, "name"),
  status: str(j, "status"),
  conclusion: optStr(j, "conclusion"),
  startedAt: optStr(j, "started_at"),
  completedAt: optStr(j, "completed_at"),
  url: optStr(j, "html_url"),
  failedSteps: arr(at(j, "steps") ?? [], "steps").flatMap((st) =>
    FAILED.has(optStr(st, "conclusion") ?? "") ? [str(st, "name")] : [],
  ),
});

export const runJobs = async (gh: GitHub, full: string, runId: number) =>
  (
    await gh.list(`repos/${full}/actions/runs/${runId}/jobs`, 300, {
      query: { filter: "latest" },
      key: "jobs",
    })
  ).map(jobSummary);

export const actionOps = (gh: GitHub) => ({
  list: op({
    description:
      "Recent workflow runs, filterable by workflow file/name, branch, commit SHA, event or status. Replaces `gh run list`.",
    input: s.object({
      repo: repoField,
      workflow: s.optional(
        s.string({
          description: "Workflow file name (ci.yml), id, or display name.",
        }),
      ),
      branch: s.optional(s.string()),
      sha: s.optional(s.string({ description: "Head commit SHA." })),
      event: s.optional(s.string()),
      status: s.optional(
        s.enum([
          "queued",
          "in_progress",
          "completed",
          "success",
          "failure",
          "cancelled",
          "waiting",
          "requested",
          "pending",
          "action_required",
          "neutral",
          "skipped",
          "stale",
          "timed_out",
        ]),
      ),
      actor: s.optional(s.string({ description: "Login of the user who triggered the runs." })),
      created: s.optional(
        s.string({ description: "Date or range: 2026-12-01, >=2026-11-01, 2026-11-01..2026-11-30." }),
      ),
      excludePullRequests: s.optional(s.boolean({ description: "Leave out the pull_requests list of each run." })),
      limit: limitField(20),
    }),
    annotations: reads,
    run: async ({ repo, workflow, branch, sha, event, status, actor, created, excludePullRequests, limit }) => {
      const r = await gh.repo(repo);
      // A display name ("CI") is resolved to its id; a file name or id is used as is.
      const id =
        workflow === undefined || /^\d+$|\.ya?ml$/i.test(workflow)
          ? workflow
          : String((await resolveWorkflow(gh, r.full, workflow)).id);
      const path =
        id === undefined
          ? `repos/${r.full}/actions/runs`
          : `repos/${r.full}/actions/workflows/${enc(id)}/runs`;
      const max = limit ?? 20;
      const raw = await gh.list(path, max + 1, {
        query: {
          branch,
          head_sha: sha,
          event,
          status,
          actor,
          created,
          exclude_pull_requests: excludePullRequests,
        },
        key: "workflow_runs",
      });
      return { repo: r.full, items: raw.slice(0, max).map(runSummary), truncated: raw.length > max };
    },
  }),
  view: op({
    description:
      "One workflow run with its latest-attempt jobs and the names of failed steps. Replaces `gh run view`.",
    input: s.object({ repo: repoField, runId: runIdField }),
    annotations: reads,
    run: async ({ repo, runId }) => {
      const r = await gh.repo(repo);
      const run = runSummary(
        await gh.rest("GET", `repos/${r.full}/actions/runs/${runId}`),
      );
      return { repo: r.full, ...run, jobs: await runJobs(gh, r.full, runId) };
    },
  }),
  ...runLogOps(gh),
  dispatch: op({
    description:
      "Trigger a workflow_dispatch workflow on a ref with inputs (strings, numbers or booleans) and return the run it created: runId and runUrl from GitHub's run details, or null where GitHub returns none (then find it with run.list({ workflow, branch })). Replaces `gh workflow run -f k=v`.",
    input: s.object({
      repo: repoField,
      workflow: s.string({
        description: "Workflow file name (release.yml) or id.",
      }),
      ref: s.optional(
        s.string({
          description: "Branch or tag; default branch when omitted.",
        }),
      ),
      inputs: s.optional(
        s.record(
          s.json<string | number | boolean>({
            type: ["string", "number", "boolean"],
          }),
        ),
      ),
    }),
    annotations: writes,
    run: async ({ repo, workflow, ref, inputs }) => {
      const r = await gh.repo(repo);
      const target =
        ref ?? str(await gh.rest("GET", `repos/${r.full}`), "default_branch");
      const res = await gh.rest(
        "POST",
        `repos/${r.full}/actions/workflows/${enc(workflow)}/dispatches`,
        {
          body: {
            ref: target,
            inputs: Object.fromEntries(
              Object.entries(inputs ?? {}).map(([k, v]) => [k, String(v)]),
            ),
            return_run_details: true,
          },
        },
      );
      return {
        repo: r.full,
        workflow,
        ref: target,
        dispatched: true,
        runId: optNum(res, "workflow_run_id"),
        runUrl: optStr(res, "html_url"),
      };
    },
  }),
});
