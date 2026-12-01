// When a wait may call CI settled: re-runs of one check (BUG-01), checks still registering after a push and
// required checks that never report (BUG-02), and run conclusions and attempts (BUG-32). Issues #16005, #16015.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

type Node = Record<string, unknown>;

const run = (
  name: string,
  status: string,
  conclusion: string | null,
  startedAt: string | null,
): Node => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
  detailsUrl: null,
  startedAt,
  completedAt: null,
  isRequired: false,
  checkSuite: {
    app: { slug: "github-actions" },
    workflowRun: { databaseId: 1, event: "pull_request", workflow: { name: "CI" } },
  },
});

const status = (context: string, state: string): Node => ({
  __typename: "StatusContext",
  context,
  state,
  targetUrl: null,
  createdAt: "2026-12-01T00:00:00Z",
  isRequired: false,
});

const rollup = (nodes: readonly Node[], baseRefName: string | null = null) =>
  json({
    data: {
      repository: {
        pullRequest: {
          headRefOid: "h1",
          baseRefName,
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "PENDING",
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes,
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });

/** A client whose GraphQL answers come from `polls` in order (the last repeats) and whose clock moves only on sleep. */
const clocked = (polls: readonly (() => Response)[], routes: readonly Route[] = []) => {
  let clock = 0;
  let i = 0;
  const fake = fakeDeps([
    on("POST", /\/graphql/, () => (polls[Math.min(i++, polls.length - 1)] ?? polls[0])?.() ?? json({})),
    ...routes,
  ]);
  return createClient({
    ...fake.deps,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
};

const target = { repo: "acme/widgets", number: 1, intervalSeconds: 30 };

describe("pr.wait settles on the newest run of each check", () => {
  test("a cancelled run replaced by a newer passing run of the same check passes", async () => {
    const client = clocked([
      () =>
        rollup([
          run("test", "COMPLETED", "CANCELLED", "2026-12-01T00:00:00Z"),
          run("test", "COMPLETED", "SUCCESS", "2026-12-01T00:05:00Z"),
        ]),
    ]);
    const res = await client.pr.wait(target);
    expect(res.verdict).toBe("pass");
    expect(res.counts).toMatchObject({ pass: 1, cancel: 0, fail: 0 });
    expect(res.superseded).toBe(1);
  });

  test("a queued re-run of a failed check is pending, not a failure", async () => {
    const client = clocked([
      () =>
        rollup([
          run("test", "COMPLETED", "FAILURE", "2026-12-01T00:00:00Z"),
          run("test", "QUEUED", null, null),
        ]),
    ]);
    const res = await client.pr.wait({ ...target, timeoutMinutes: 1 });
    expect(res.verdict).toBe("timeout");
    expect(res.pending).toEqual(["test"]);
    expect(res.failing).toEqual([]);
  });
});

describe("pr.wait does not pass before CI has registered", () => {
  test("an early status alone does not pass while CI checks are still appearing", async () => {
    const client = clocked([
      () => rollup([status("cla/signed", "SUCCESS")]),
      () => rollup([status("cla/signed", "SUCCESS"), run("test", "IN_PROGRESS", null, "2026-12-01T00:01:00Z")]),
      () => rollup([status("cla/signed", "SUCCESS"), run("test", "COMPLETED", "SUCCESS", "2026-12-01T00:01:00Z")]),
    ]);
    const res = await client.pr.wait(target);
    expect(res.verdict).toBe("pass");
    expect(res.polls).toBe(3);
  });

  test("a required check of the base branch that never reports keeps the wait pending", async () => {
    const client = clocked(
      [() => rollup([status("cla/signed", "SUCCESS")], "dev")],
      [
        on("GET", /\/widgets\/branches\/dev$/, () =>
          json({ protection: { required_status_checks: { contexts: ["ci/test"], checks: [] } } }),
        ),
        on("GET", /\/rules\/branches\/dev$/, () =>
          json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "lint" }] } }]),
        ),
      ],
    );
    const res = await client.pr.wait({ ...target, timeoutMinutes: 5 });
    expect(res.verdict).toBe("timeout");
    expect(res.pending).toEqual(["ci/test", "lint"]);
    expect(res.requiredChecks).toEqual(["ci/test", "lint"]);
  });

  test("a token that cannot read branch rules still waits on the checks it sees", async () => {
    const client = clocked(
      [() => rollup([run("test", "COMPLETED", "SUCCESS", "2026-12-01T00:00:00Z")], "dev")],
      [
        on("GET", /\/widgets\/branches\/dev$/, () => json({ message: "Resource not accessible by integration" }, 403)),
        on("GET", /\/rules\/branches\/dev$/, () => json({ message: "Resource not accessible by integration" }, 403)),
      ],
    );
    const res = await client.pr.wait(target);
    expect(res.verdict).toBe("pass");
    expect(res.requiredChecks).toBeNull();
  });
});

describe("run.wait reads conclusions and attempts", () => {
  const runWith = (answers: readonly Node[]) => {
    let i = 0;
    return createClient(
      fakeDeps([
        on("GET", /\/actions\/runs\/9$/, () => json(answers[Math.min(i++, answers.length - 1)])),
        on("GET", /\/runs\/9\/jobs/, () => json({ jobs: [] })),
      ]).deps,
    );
  };
  const wf = (conclusion: string, attempt: number): Node => ({
    id: 9,
    name: "CI",
    status: "completed",
    conclusion,
    run_attempt: attempt,
    event: "push",
    head_sha: "s",
    created_at: "t",
    html_url: "u",
  });

  test("a skipped or neutral run passes", async () => {
    for (const conclusion of ["skipped", "neutral"])
      expect((await runWith([wf(conclusion, 1)]).run.wait({ repo: "acme/widgets", runId: 9 })).verdict).toBe("pass");
  });

  test("a wait for a re-run does not read the previous attempt's result", async () => {
    const res = await runWith([wf("failure", 1), wf("success", 2)]).run.wait({
      repo: "acme/widgets",
      runId: 9,
      attempt: 2,
    });
    expect(res.verdict).toBe("pass");
    expect(res.polls).toBe(2);
  });
});
