// Run facts beyond run.view: one earlier attempt, billable timing, the artifacts without downloading them, and
// approving a run from a fork that waits for a maintainer (P1 items 13 and 22 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { runSummary } from "./actions.ts";
import { at, bool, num, optNum, optStr, str } from "./read.ts";

const runIdField = s.integer({ description: "Workflow run id (the number in .../actions/runs/<id>)." });

export const runExtraOps = (gh: GitHub) => ({
  attempt: op({
    description:
      "One attempt of a run (1 is the first; run.view shows the latest): its status, conclusion and timing. Replaces `gh run view --attempt`.",
    input: s.object({ repo: repoField, runId: runIdField, attempt: s.integer() }),
    annotations: reads,
    run: async ({ repo, runId, attempt }) => {
      const r = await gh.repo(repo);
      return {
        repo: r.full,
        ...runSummary(await gh.rest("GET", `repos/${r.full}/actions/runs/${runId}/attempts/${attempt}`)),
      };
    },
  }),
  usage: op({
    description:
      "How long a run took: total run duration and billable minutes per runner OS. Replaces `gh api .../actions/runs/{id}/timing`.",
    input: s.object({ repo: repoField, runId: runIdField }),
    annotations: reads,
    run: async ({ repo, runId }) => {
      const r = await gh.repo(repo);
      const t = await gh.rest("GET", `repos/${r.full}/actions/runs/${runId}/timing`);
      const billable = at(t, "billable");
      return {
        repo: r.full,
        runId,
        durationMs: optNum(t, "run_duration_ms"),
        billableMs: Object.fromEntries(
          Object.entries(typeof billable === "object" && billable !== null ? billable : {}).map(([os, v]) => [
            os,
            optNum(v, "total_ms") ?? 0,
          ]),
        ),
      };
    },
  }),
  artifacts: op({
    description:
      "A run's artifacts without downloading them: id, name, size, expired, created and expiry times. run.download fetches them. Replaces `gh api .../actions/runs/{id}/artifacts`.",
    input: s.object({ repo: repoField, runId: runIdField, limit: limitField(100) }),
    annotations: reads,
    run: async ({ repo, runId, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(`repos/${r.full}/actions/runs/${runId}/artifacts`, max + 1, { key: "artifacts" });
      return {
        repo: r.full,
        runId,
        items: raw.slice(0, max).map((a) => ({
          id: num(a, "id"),
          name: str(a, "name"),
          bytes: num(a, "size_in_bytes"),
          expired: bool(a, "expired"),
          createdAt: optStr(a, "created_at"),
          expiresAt: optStr(a, "expires_at"),
        })),
        truncated: raw.length > max,
      };
    },
  }),
  approve: op({
    description:
      "Approve a workflow run from a fork that waits for a maintainer's approval (status action_required), so it starts. Replaces the Approve and run button.",
    input: s.object({ repo: repoField, runId: runIdField }),
    annotations: writes,
    run: async ({ repo, runId }) => {
      const r = await gh.repo(repo);
      await gh.rest("POST", `repos/${r.full}/actions/runs/${runId}/approve`);
      return { repo: r.full, runId, approved: true };
    },
  }),
});
