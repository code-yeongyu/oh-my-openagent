// The CLI exit status of wait and check results (BUG-04, #16005): shell written around gh's contract
// (`pr wait ... && merge`) must stop on a red verdict.
import { describe, expect, test } from "bun:test";
import { surfaceWith } from "../surface.ts";
import { runCli } from "../vendor/surface/index.ts";
import { fakeDeps, json, on } from "./fake.ts";

const check = (conclusion: string | null) => ({
  __typename: "CheckRun",
  name: "test",
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  startedAt: "2026-12-01T00:00:00Z",
  isRequired: false,
});

const rollup = (conclusion: string | null) =>
  json({
    data: {
      repository: {
        pullRequest: {
          headRefOid: "h1",
          baseRefName: null,
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "PENDING",
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [check(conclusion)],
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

const exitOf = async (argv: readonly string[], conclusion: string | null) => {
  let clock = 0;
  const { deps } = fakeDeps([
    on("POST", /\/graphql/, () => rollup(conclusion)),
    on("GET", /\/actions\/runs\/9$/, () =>
      json({
        id: 9,
        name: "CI",
        status: "completed",
        conclusion,
        run_attempt: 1,
        event: "push",
        head_sha: "s",
        created_at: "t",
        html_url: "u",
      }),
    ),
    on("GET", /\/runs\/9\/jobs/, () => json({ jobs: [] })),
  ]);
  return runCli(
    surfaceWith({
      ...deps,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    }),
    [...argv, "--repo", "acme/widgets"],
    { out: () => undefined, err: () => undefined },
  );
};

describe("CLI exit status follows the verdict", () => {
  test("pr wait: pass 0, fail 1, timeout 8", async () => {
    const wait = ["pr", "wait", "--number", "1", "--timeout-minutes", "1"];
    expect(
      await Promise.all([
        exitOf(wait, "SUCCESS"),
        exitOf(wait, "FAILURE"),
        exitOf(wait, null),
      ]),
    ).toEqual([0, 1, 8]);
  });

  test("pr checks: a failed check 1 (also with --only fail), a pending one 8, all passed 0", async () => {
    const checks = ["pr", "checks", "--number", "1"];
    expect(
      await Promise.all([
        exitOf(checks, "SUCCESS"),
        exitOf(checks, "FAILURE"),
        exitOf([...checks, "--only", "fail"], "FAILURE"),
        exitOf(checks, null),
      ]),
    ).toEqual([0, 1, 1, 8]);
  });

  test("run wait: success 0, failure 1", async () => {
    const wait = ["run", "wait", "--run-id", "9"];
    expect(
      await Promise.all([exitOf(wait, "success"), exitOf(wait, "failure")]),
    ).toEqual([0, 1]);
  });
});
