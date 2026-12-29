import { SurfaceError } from "../vendor/surface/index.ts";
import type { GitHub } from "./http.ts";
import { arr, at, num, optStr, str } from "./read.ts";

export const FAILED = new Set(["failure", "timed_out", "startup_failure", "cancelled"]);

export type Step = {
  readonly number: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
};
export type Job = {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly steps: readonly Step[];
};

export const toJob = (j: unknown): Job => ({
  id: num(j, "id"),
  name: str(j, "name"),
  status: str(j, "status"),
  conclusion: optStr(j, "conclusion"),
  startedAt: optStr(j, "started_at"),
  steps: arr(at(j, "steps") ?? [], "steps").map((st) => ({
    number: num(st, "number"),
    name: str(st, "name"),
    status: str(st, "status"),
    conclusion: optStr(st, "conclusion"),
    startedAt: optStr(st, "started_at"),
    completedAt: optStr(st, "completed_at"),
  })),
});

/** A job skipped by a condition, or cancelled before any step started, has no log to read; any other job is tried. */
const ran = (j: Job) =>
  j.conclusion !== "skipped" &&
  !(
    j.conclusion === "cancelled" &&
    !j.steps.some((st) => st.conclusion !== "skipped" && st.startedAt !== null)
  );

export const selectJobs = async (
  gh: GitHub,
  full: string,
  input: {
    readonly runId?: number;
    readonly jobId?: number;
    readonly attempt?: number;
    readonly allJobs?: boolean;
  },
) => {
  if (input.jobId !== undefined) {
    const job = toJob(await gh.rest("GET", `repos/${full}/actions/jobs/${input.jobId}`));
    return { jobs: [job], observed: [job], truncated: false };
  }
  if (input.runId === undefined)
    throw new SurfaceError(
      "usage",
      "pass runId or jobId",
      "find run ids with `run list` or `pr checks`",
    );
  const max = 300;
  const path =
    input.attempt === undefined
      ? `repos/${full}/actions/runs/${input.runId}/jobs`
      : `repos/${full}/actions/runs/${input.runId}/attempts/${input.attempt}/jobs`;
  const observed: Job[] = [];
  const raw = await gh.list(path, max + 1, {
    query: { filter: "latest" },
    key: "jobs",
    keep: (row) => {
      const job = toJob(row);
      observed.push(job);
      return ran(job) && (input.allJobs === true || FAILED.has(job.conclusion ?? ""));
    },
  });
  return { jobs: raw.slice(0, max).map(toJob), observed, truncated: raw.length > max };
};
