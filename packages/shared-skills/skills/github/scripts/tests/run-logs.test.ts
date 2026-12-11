// Job logs (#16008): one unavailable log never loses the others (BUG-03), a bad grep is a usage error (BUG-17), no
// matching job says why (BUG-27), any job, attempt or step can be read in full or to a file (G05), and run.list
// takes a workflow's display name (BUG-14).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on } from "./fake.ts";

const step = (
  number: number,
  name: string,
  conclusion: string,
  from: string,
  to: string,
) => ({
  number,
  name,
  status: "completed",
  conclusion,
  started_at: from,
  completed_at: to,
});
const job = (
  id: number,
  name: string,
  conclusion: string | null,
  steps: readonly object[],
) => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  started_at: steps.length === 0 ? null : "2026-12-01T00:00:00Z",
  steps,
});
const LOG = [
  "2026-12-01T00:00:01.0000000Z setting up",
  "2026-12-01T00:00:04.0000000Z ##[group]bun test",
  "2026-12-01T00:00:05.0000000Z bun test",
  "2026-12-01T00:00:07.0000000Z ##[error]expected 1",
  "2026-12-01T00:00:08.0000000Z ##[group]Post",
  "2026-12-01T00:00:09.0000000Z cleanup",
  "2026-12-01T00:00:11.0000000Z Cleaning up orphan processes",
].join("\n");
const steps = [
  step(
    1,
    "Set up job",
    "success",
    "2026-12-01T00:00:00Z",
    "2026-12-01T00:00:02Z",
  ),
  step(
    2,
    "bun test",
    "failure",
    "2026-12-01T00:00:04Z",
    "2026-12-01T00:00:07Z",
  ),
  step(3, "Post", "success", "2026-12-01T00:00:08Z", "2026-12-01T00:00:10Z"),
];
const client = (
  jobs: readonly object[],
  logs: Record<number, Response> = {},
) => {
  const fake = fakeDeps([
    on("GET", /\/runs\/9\/(attempts\/\d+\/)?jobs/, () =>
      json({ total_count: jobs.length, jobs }),
    ),
    on("GET", /\/runs\/9$/, () =>
      json({ id: 9, status: "in_progress", conclusion: null }),
    ),
    on("GET", /\/actions\/jobs\/\d+$/, (r) =>
      json(jobs.find((j) => r.url.endsWith(`/jobs/${Reflect.get(j, "id")}`))),
    ),
    on(
      "GET",
      /\/jobs\/\d+\/logs$/,
      (r) =>
        logs[Number(/jobs\/(\d+)\/logs/.exec(r.url)?.[1])]?.clone() ??
        new Response(LOG),
    ),
  ]);
  return { gh: createClient(fake.deps), seen: fake.seen };
};

describe("run.logs", () => {
  test("one unavailable job log comes back as that job's error and the others keep their lines", async () => {
    const { gh } = client(
      [job(1, "build", "failure", steps), job(2, "deploy", "cancelled", steps)],
      { 2: json({ message: "Not Found" }, 404) },
    );
    const res = await gh.run.logs({ runId: 9, grep: "error" });
    expect(res.items).toEqual([
      expect.objectContaining({ jobId: 1, lines: ["##[error]expected 1"] }),
      expect.objectContaining({
        jobId: 2,
        error: expect.objectContaining({ kind: "not_found" }),
      }),
    ]);
  });

  test("a job that never ran a step is skipped instead of failing the call", async () => {
    const { gh, seen } = client([
      job(1, "build", "failure", steps),
      job(2, "queued", "cancelled", []),
    ]);
    expect((await gh.run.logs({ runId: 9 })).items.map((i) => i.jobId)).toEqual(
      [1],
    );
    expect(seen.some((r) => r.url.includes("/jobs/2/logs"))).toBe(false);
  });

  test("an invalid grep is a usage error naming JavaScript syntax; a leading (?i) is accepted", async () => {
    const { gh } = client([job(1, "build", "failure", steps)]);
    const bad = await gh.run.logs({ runId: 9, grep: "([" }).then(
      () => undefined,
      (e: { kind?: string; hint?: string }) => e,
    );
    expect(bad?.kind).toBe("usage");
    expect(
      (await gh.run.logs({ runId: 9, grep: "(?i)ERROR" })).items[0],
    ).toMatchObject({ lines: ["##[error]expected 1"] });
  });

  test("no failed job yet gives an empty list with the run status and the jobs that exist", async () => {
    const { gh } = client([job(1, "build", null, steps)]);
    const res = await gh.run.logs({ runId: 9 });
    expect(res.items).toEqual([]);
    expect(res.note).toContain("in_progress");
    expect(res.note).toContain("build");
  });

  test("a step, a head, the whole log and an earlier attempt can each be chosen", async () => {
    const { gh, seen } = client([job(1, "build", "success", steps)]);
    const one = await gh.run.logs({
      runId: 9,
      allJobs: true,
      step: "bun test",
    });
    expect(one.items[0]).toMatchObject({
      step: "bun test",
      lines: ["##[group]bun test", "bun test", "##[error]expected 1"],
    });
    expect(
      (await gh.run.logs({ runId: 9, allJobs: true, step: 3 })).items[0],
    ).toMatchObject({
      lines: ["##[group]Post", "cleanup"],
    });
    expect(
      (await gh.run.logs({ runId: 9, allJobs: true, step: 1 })).items[0],
    ).toMatchObject({ lines: ["setting up"] });
    expect(
      (await gh.run.logs({ runId: 9, allJobs: true, head: 1 })).items[0],
    ).toMatchObject({ lines: ["setting up"] });
    expect(
      (await gh.run.logs({ runId: 9, allJobs: true, full: true, tail: 1 }))
        .items[0]?.lines,
    ).toHaveLength(7);
    await gh.run.logs({ runId: 9, attempt: 2, allJobs: true });
    expect(seen.some((r) => r.url.includes("/runs/9/attempts/2/jobs"))).toBe(
      true,
    );
  });

  test("an empty log download is that job's empty_log error, for tail, full, grep and output alike (#16530)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-logs-"));
    try {
      const { gh } = client(
        [job(1, "build", "failure", steps), job(2, "lint", "failure", steps)],
        { 1: new Response(""), 2: new Response("\n  \n") },
      );
      for (const shape of [
        {},
        { full: true },
        { grep: "error" },
        { output: dir },
        { jobId: 1 },
      ]) {
        const res = await gh.run.logs({ runId: 9, ...shape });
        expect(res.items[0]).toEqual({
          jobId: 1,
          name: "build",
          conclusion: "failure",
          error: {
            kind: "empty_log",
            message:
              "the log download for job 1 (failure) returned an empty body",
          },
        });
      }
      const both = await gh.run.logs({ runId: 9 });
      expect(both.items[1]).toMatchObject({
        jobId: 2,
        error: { kind: "empty_log" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a grep that matches nothing on a non-empty log stays a clean empty result", async () => {
    const { gh } = client([job(1, "build", "failure", steps)]);
    const res = await gh.run.logs({ runId: 9, grep: "no such line" });
    expect(res.items[0]).toEqual({
      jobId: 1,
      name: "build",
      conclusion: "failure",
      totalLines: 7,
      truncated: false,
      lines: [],
    });
  });

  test("a successful job's log by jobId is written to a file, capped at maxBytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-logs-"));
    try {
      const { gh } = client([job(5, "build", "success", steps)]);
      const res = await gh.run.logs({
        jobId: 5,
        full: true,
        output: dir,
        maxBytes: 10,
      });
      expect(res.items[0]).toMatchObject({
        jobId: 5,
        file: join(dir, "5.log"),
        bytes: 10,
        truncated: true,
      });
      expect(readFileSync(join(dir, "5.log"), "utf8")).toBe("setting up");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("run.job", () => {
  test("returns the steps with the numbers run.logs takes", async () => {
    const { gh } = client([
      {
        ...job(5, "build", "failure", steps),
        run_id: 9,
        run_attempt: 2,
        runner_name: "r1",
        labels: ["ubuntu-latest"],
      },
    ]);
    expect(await gh.run.job({ jobId: 5 })).toMatchObject({
      runId: 9,
      attempt: 2,
      runner: "r1",
      labels: ["ubuntu-latest"],
      steps: [
        { number: 1 },
        { number: 2, name: "bun test", conclusion: "failure" },
        { number: 3 },
      ],
    });
  });
});

describe("run.list", () => {
  test("run.list resolves a workflow display name to its id", async () => {
    const fake = fakeDeps([
      on("GET", /\/actions\/workflows\?/, () =>
        json({
          total_count: 1,
          workflows: [
            {
              id: 42,
              name: "Blacksmith macOS probe",
              path: ".github/workflows/p.yml",
              state: "active",
              html_url: "u",
            },
          ],
        }),
      ),
      on("GET", /\/workflows\/42\/runs/, () =>
        json({ total_count: 0, workflow_runs: [] }),
      ),
    ]);
    const gh = createClient(fake.deps);
    const seen = fake.seen;
    await gh.run.list({ workflow: "Blacksmith macOS probe" });
    expect(
      seen.some((r) =>
        new URL(r.url).pathname.endsWith("/actions/workflows/42/runs"),
      ),
    ).toBe(true);
  });
});
