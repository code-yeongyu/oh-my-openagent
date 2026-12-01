// Reads that were cut or misleading (#16009, #16007, #16008): pr.reviews pages past 100 (BUG-13), run.list takes a
// display name (BUG-14), issue.view names a PR number as one (BUG-15), issue.list walks pages once (BUG-22) and takes
// @me (BUG-25), search keeps totals and an optional sort and names an unsearchable repo (BUG-26).
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route, type Seen } from "./fake.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const vars = (req: Seen) => Reflect.get(Object(req.body), "variables") as Record<string, unknown>;
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string; message?: string; hint?: string }) => e,
  );

describe("pr.reviews", () => {
  test("pages reviews and threads past 100 and reports totals", async () => {
    const thread = (i: number) => ({ id: `T${i}`, path: "a.ts", line: 1, startLine: 1, isOutdated: false, isResolved: false, resolvedBy: null, comments: { totalCount: 1, nodes: [] } });
    const review = (i: number) => ({ id: `R${i}`, author: null, state: "COMMENTED", body: "", submittedAt: null, url: "u" });
    const conn = <T>(make: (i: number) => T, from: number, count: number, total: number, next: string | null) => ({
      totalCount: total,
      pageInfo: { hasNextPage: next !== null, endCursor: next },
      nodes: Array.from({ length: count }, (_, k) => make(from + k)),
    });
    const { gh, seen } = client([
      on("POST", /\/graphql$/, (req) => {
        const v = vars(req);
        return json({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: null,
                ...(v.skipReviews ? {} : { reviews: v.ra === null ? conn(review, 0, 100, 188, "r2") : conn(review, 100, 88, 188, null) }),
                ...(v.skipThreads ? {} : { reviewThreads: v.ta === null ? conn(thread, 0, 100, 107, "t2") : conn(thread, 100, 7, 107, null) }),
              },
            },
          },
        });
      }),
    ]);
    const res = await gh.pr.reviews({ number: 5 });
    expect([res.reviews.length, res.threads.length, res.truncated]).toEqual([188, 107, false]);
    expect(res.totals).toEqual({ reviews: 188, threads: 107 });
    expect(vars(seen[1] as Seen)).toMatchObject({ ra: "r2", ta: "t2", skipReviews: false, skipThreads: false });
  });
});

describe("issues", () => {
  test("issue.view on a PR number says it is a pull request", async () => {
    const { gh } = client([
      on("POST", /\/graphql$/, (req) =>
        String(Reflect.get(Object(req.body), "query")).includes("issueOrPullRequest")
          ? json({ data: { repository: { issueOrPullRequest: { __typename: "PullRequest" } } } })
          : json({ data: { repository: { issue: null } }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to an Issue with the number of 9." }] }),
      ),
    ]);
    const err = await failure(gh.issue.view({ number: 9 }));
    expect(err?.message).toContain("is a pull request");
    expect(err?.hint).toContain("pr.view");
  });

  test("issue.list walks the pages once, keeps issues only, and resolves @me", async () => {
    const item = (i: number, pr: boolean) => ({ number: i, title: "t", state: "open", labels: [], user: { login: "u" }, comments: 0, html_url: "u", ...(pr ? { pull_request: {} } : {}) });
    const { gh, seen } = client([
      on("GET", /^\/user$/, () => json({ login: "octo" })),
      on("GET", /\/issues\?/, (req) => {
        const page = Number(new URL(req.url).searchParams.get("page"));
        return json(Array.from({ length: page < 3 ? 100 : 10 }, (_, k) => item(page * 1000 + k, k % 10 !== 0)));
      }),
    ]);
    const res = await gh.issue.list({ limit: 15, assignee: "@me" });
    expect(res.items).toHaveLength(15);
    expect(res.truncated).toBe(true);
    const issueReads = seen.filter((r) => r.url.includes("/issues?"));
    expect(issueReads.map((r) => new URL(r.url).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(new URL(issueReads[0]?.url ?? "").searchParams.get("assignee")).toBe("octo");
  });
});

describe("search and run.list", () => {
  test("search.issues keeps the total above 100, takes a sort, and names an unsearchable repo", async () => {
    const { gh, seen } = client([
      on("GET", /\/search\/issues/, (req) =>
        new URL(req.url).searchParams.get("q")?.includes("repo:gone/x")
          ? json({ message: "Validation Failed", errors: [{ message: "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them." }] }, 422)
          : json({ total_count: 250, incomplete_results: false, items: [{ number: 1, title: "t", state: "open", html_url: "u", repository_url: "https://api.github.com/repos/o/n" }] }),
      ),
    ]);
    const res = await gh.search.issues({ query: "bug", limit: 1, sort: "best" });
    expect(res).toMatchObject({ total: 250, truncated: true, incomplete: false });
    expect(new URL(seen[0]?.url ?? "").searchParams.get("sort")).toBeNull();
    expect((await failure(gh.search.issues({ query: "repo:gone/x bug" })))?.kind).toBe("not_found");
  });

  test("run.list resolves a workflow display name to its id", async () => {
    const { gh, seen } = client([
      on("GET", /\/actions\/workflows\?/, () => json({ total_count: 1, workflows: [{ id: 42, name: "Blacksmith macOS probe", path: ".github/workflows/p.yml", state: "active", html_url: "u" }] })),
      on("GET", /\/workflows\/42\/runs/, () => json({ total_count: 0, workflow_runs: [] })),
    ]);
    await gh.run.list({ workflow: "Blacksmith macOS probe" });
    expect(seen.some((r) => new URL(r.url).pathname.endsWith("/actions/workflows/42/runs"))).toBe(true);
  });
});
