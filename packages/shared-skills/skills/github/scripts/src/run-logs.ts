// `run logs` and `run job`: job logs by run (failed jobs by default), by job, by attempt or by step, as a tail, a head,
// whole, or written to files. Each job's log is read on its own, so one unavailable log never loses the others.
import { join } from "node:path";
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, num, optNum, optStr, str } from "./read.ts";

export const FAILED = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "cancelled",
]);
const STAMP = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) /;
const DEFAULT_MAX_BYTES = 1_000_000;

type Step = {
  readonly number: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
};
type Job = {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly steps: readonly Step[];
};

const toJob = (j: unknown): Job => ({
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

const pattern = (grep: string | undefined) => {
  if (grep === undefined) return undefined;
  const source = grep.replace(/^\(\?i\)/, "");
  try {
    return new RegExp(source, "i");
  } catch (error) {
    throw new SurfaceError(
      "usage",
      `grep is not a valid JavaScript regular expression: ${error instanceof Error ? error.message : String(error)}`,
      'matching is already case-insensitive; escape [ ] ( ) and use JavaScript syntax, e.g. "##\\\\[error\\\\]"',
    );
  }
};

const pickStep = (job: Job, step: string | number) => {
  const byNumber =
    typeof step === "number"
      ? step
      : /^\d+$/.test(step)
        ? Number(step)
        : undefined;
  const found = job.steps.find((st) =>
    byNumber !== undefined
      ? st.number === byNumber
      : st.name.toLowerCase().includes(String(step).toLowerCase()),
  );
  if (found === undefined)
    throw new SurfaceError(
      "not_found",
      `job ${job.id} has no step ${JSON.stringify(step)}`,
      `its steps: ${job.steps.map((st) => `${st.number} ${st.name}`).join(", ")}`,
    );
  return found;
};

const inStep = (stamp: string | undefined, st: Step) => {
  if (stamp === undefined || st.startedAt === null) return false;
  const t = Math.floor(Date.parse(stamp) / 1000);
  const from = Math.floor(Date.parse(st.startedAt) / 1000);
  const to =
    st.completedAt === null
      ? Number.POSITIVE_INFINITY
      : Math.floor(Date.parse(st.completedAt) / 1000);
  return t >= from && t <= to;
};

/**
 * A step's lines: GitHub opens each step's section with a `##[group]<step name>` line, so the slice runs from that
 * marker to the next step's. A step without a marker (Set up job, Complete job) falls back to the lines stamped
 * within its start and end, which can share a boundary second with a neighbour.
 */
const stepLines = (stamped: readonly string[], job: Job, st: Step) => {
  const marker = (s: Step) =>
    stamped.findIndex((l) => l.replace(STAMP, "") === `##[group]${s.name}`);
  const start = marker(st);
  if (start === -1)
    return stamped.filter((l) => inStep(STAMP.exec(l)?.[1], st));
  const later = job.steps
    .filter((s) => s.number > st.number)
    .map(marker)
    .filter((i) => i > start);
  const end =
    st.completedAt === null
      ? Number.POSITIVE_INFINITY
      : Math.floor(Date.parse(st.completedAt) / 1000);
  return stamped
    .slice(start, later.length === 0 ? undefined : Math.min(...later))
    .filter((l) => {
      const stamp = STAMP.exec(l)?.[1];
      return stamp === undefined || Math.floor(Date.parse(stamp) / 1000) <= end;
    });
};

const selectJobs = async (
  gh: GitHub,
  full: string,
  input: {
    readonly runId?: number;
    readonly jobId?: number;
    readonly attempt?: number;
  },
): Promise<Job[]> => {
  if (input.jobId !== undefined)
    return [
      toJob(await gh.rest("GET", `repos/${full}/actions/jobs/${input.jobId}`)),
    ];
  if (input.runId === undefined)
    throw new SurfaceError(
      "usage",
      "pass runId or jobId",
      "find run ids with `run list` or `pr checks`",
    );
  const path =
    input.attempt === undefined
      ? `repos/${full}/actions/runs/${input.runId}/jobs`
      : `repos/${full}/actions/runs/${input.runId}/attempts/${input.attempt}/jobs`;
  return (
    await gh.list(path, 300, { query: { filter: "latest" }, key: "jobs" })
  ).map(toJob);
};

const runIdField = s.integer({
  description: "Workflow run id (the number in .../actions/runs/<id>).",
});

export const runLogOps = (gh: GitHub) => ({
  logs: op({
    description:
      "Job logs, timestamps stripped. By default the failed jobs of a run (cancelled counts as failed), the last 150 lines each; allJobs for every job that ran, jobId for one job (also a successful or running one), attempt for an earlier run attempt, step (name or number) for one step. head, tail, full, grep and maxBytes shape the lines; output writes each job's log to a file in that directory instead of returning lines. Each job is read on its own: an unavailable log comes back as that job's error. With no matching job, items is empty and note says why. Replaces `gh run view --log-failed`, `--log`, `--job`, `--attempt` and `gh api .../jobs/{id}/logs`.",
    input: s.object({
      repo: repoField,
      runId: s.optional(runIdField),
      jobId: s.optional(
        s.integer({ description: "One job id; overrides runId." }),
      ),
      attempt: s.optional(
        s.integer({ description: "Run attempt (default the latest)." }),
      ),
      allJobs: s.optional(
        s.boolean({ description: "Every job that ran, not only failed ones." }),
      ),
      step: s.optional(
        s.json<number | string>({
          anyOf: [{ type: "integer" }, { type: "string" }],
          description:
            "Only this step: its number (see run.job), or part of its name.",
        }),
      ),
      tail: s.optional(
        s.integer({ description: "Last N lines per job (default 150)." }),
      ),
      head: s.optional(
        s.integer({
          description: "First N lines per job instead of the tail.",
        }),
      ),
      full: s.optional(
        s.boolean({ description: "Every line (up to maxBytes)." }),
      ),
      grep: s.optional(
        s.string({
          description:
            "Case-insensitive JavaScript regular expression; keep only matching lines (applied before head/tail).",
        }),
      ),
      maxBytes: s.optional(
        s.integer({
          description: `Cap per job on the returned or written text (default ${DEFAULT_MAX_BYTES}).`,
        }),
      ),
      output: s.optional(
        s.string({
          description:
            "Directory to write <jobId>.log files into; lines are then not returned.",
        }),
      ),
    }),
    annotations: reads,
    run: async (input) => {
      const r = await gh.repo(input.repo);
      const match = pattern(input.grep);
      const all = await selectJobs(gh, r.full, input);
      const jobs =
        input.jobId !== undefined
          ? all
          : all.filter(
              (j) =>
                ran(j) &&
                (input.allJobs === true || FAILED.has(j.conclusion ?? "")),
            );
      if (jobs.length === 0) {
        const run =
          input.runId === undefined
            ? undefined
            : await gh
                .rest("GET", `repos/${r.full}/actions/runs/${input.runId}`)
                .catch(() => undefined);
        return {
          repo: r.full,
          items: [],
          note:
            all.length === 0
              ? `run ${input.runId} has no jobs (status ${optStr(run, "status")}, conclusion ${optStr(run, "conclusion")}): it may have failed to start`
              : `no ${input.allJobs === true ? "" : "failed "}job has run yet (run status ${optStr(run, "status")}); jobs: ${all.map((j) => `${j.name} ${j.conclusion ?? j.status}`).join(", ")}`,
        };
      }
      const cap = input.maxBytes ?? DEFAULT_MAX_BYTES;
      const items = await Promise.all(
        jobs.map(async (j) => {
          const base = { jobId: j.id, name: j.name, conclusion: j.conclusion };
          try {
            const step =
              input.step === undefined ? undefined : pickStep(j, input.step);
            const stamped = (
              await gh.logs(`repos/${r.full}/actions/jobs/${j.id}/logs`)
            )
              .trimEnd()
              .split(/\r?\n/);
            const scoped =
              step === undefined ? stamped : stepLines(stamped, j, step);
            const lines = scoped.map((l) => l.replace(STAMP, ""));
            const kept =
              match === undefined ? lines : lines.filter((l) => match.test(l));
            const chosen =
              input.full === true
                ? kept
                : input.head !== undefined
                  ? kept.slice(0, input.head)
                  : kept.slice(-(input.tail ?? 150));
            const text = chosen.join("\n");
            const bytes = Buffer.byteLength(text);
            const clipped =
              bytes > cap
                ? Buffer.from(text).subarray(0, cap).toString()
                : text;
            const shape = {
              ...base,
              ...(step === undefined ? {} : { step: step.name }),
              totalLines: lines.length,
              truncated: bytes > cap,
            };
            if (input.output === undefined)
              return {
                ...shape,
                lines: clipped === "" ? [] : clipped.split("\n"),
              };
            const file = join(input.output, `${j.id}.log`);
            await Bun.write(file, clipped);
            return { ...shape, file, bytes: Buffer.byteLength(clipped) };
          } catch (error) {
            if (error instanceof SurfaceError && error.kind === "usage")
              throw error;
            return {
              ...base,
              error: {
                kind: error instanceof SurfaceError ? error.kind : "error",
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }),
      );
      return { repo: r.full, items };
    },
  }),
  job: op({
    description:
      "One job: status, conclusion, runner, attempt and each step with its number, conclusion and times (the step numbers run.logs takes). Replaces `gh run view --job` and `gh api .../actions/jobs/{id}`.",
    input: s.object({
      repo: repoField,
      jobId: s.integer({ description: "Job id." }),
    }),
    annotations: reads,
    run: async ({ repo, jobId }) => {
      const r = await gh.repo(repo);
      const raw = await gh.rest("GET", `repos/${r.full}/actions/jobs/${jobId}`);
      return {
        repo: r.full,
        ...toJob(raw),
        runId: num(raw, "run_id"),
        attempt: optNum(raw, "run_attempt") ?? 1,
        completedAt: optStr(raw, "completed_at"),
        runner: optStr(raw, "runner_name"),
        labels: arr(at(raw, "labels") ?? [], "labels").filter(
          (l): l is string => typeof l === "string",
        ),
        url: optStr(raw, "html_url"),
      };
    },
  }),
});
