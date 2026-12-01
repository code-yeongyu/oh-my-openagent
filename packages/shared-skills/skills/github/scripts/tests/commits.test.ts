// Commit and check-run reads by ref (G03, G04; #16011): the shapes agents read instead of `gh api .../commits/...`.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on } from "./fake.ts";

const SHA = "a".repeat(40);
const commit = {
  sha: SHA,
  html_url: "https://github.com/acme/widgets/commit/aaa",
  commit: {
    message: "fix: the thing\n\nlonger body",
    author: { name: "Ann", date: "2026-12-01T00:00:00Z" },
    committer: { name: "GitHub", date: "2026-12-01T00:01:00Z" },
  },
  author: { login: "ann" },
  committer: null,
  parents: [{ sha: "p".repeat(40) }],
  stats: { additions: 3, deletions: 1, total: 4 },
  files: [{ filename: "src/a.ts", status: "renamed", additions: 3, deletions: 1, previous_filename: "src/old.ts", patch: "@@ -1 +1 @@" }],
};

describe("commit reads", () => {
  test("commit.view returns subject, parents, stats and files, with patches only on request", async () => {
    const { deps, seen } = fakeDeps([on("GET", /\/commits\/main$/, () => json(commit))]);
    const gh = createClient(deps);
    const plain = await gh.commit.view({ ref: "main" });
    expect(plain).toMatchObject({
      sha: SHA,
      subject: "fix: the thing",
      author: "ann",
      committer: "GitHub",
      parents: ["p".repeat(40)],
      stats: { additions: 3, deletions: 1, total: 4 },
      files: [{ path: "src/a.ts", status: "renamed", previousPath: "src/old.ts" }],
    });
    expect(plain.files[0]).not.toHaveProperty("patch");
    expect((await gh.commit.view({ ref: "main", patch: true })).files[0]?.patch).toBe("@@ -1 +1 @@");
    expect(new URL(seen[0]?.url ?? "").pathname).toBe("/repos/acme/widgets/commits/main");
  });

  test("commit.list passes ref, path and dates through and says when the limit cut the list", async () => {
    const { deps, seen } = fakeDeps([on("GET", /\/commits\?/, () => json([commit, commit, commit]))]);
    const res = await createClient(deps).commit.list({ ref: "dev", path: "src", since: "2026-11-01T00:00:00Z", limit: 2 });
    expect(res.items).toHaveLength(2);
    expect(res.truncated).toBe(true);
    const query = new URL(seen[0]?.url ?? "").searchParams;
    expect([query.get("sha"), query.get("path"), query.get("since")]).toEqual(["dev", "src", "2026-11-01T00:00:00Z"]);
  });

  test("commit.status returns the combined state and each context", async () => {
    const { deps } = fakeDeps([
      on("GET", /\/commits\/main\/status/, () =>
        json({ sha: SHA, state: "failure", total_count: 1, statuses: [{ context: "cla", state: "failure", description: "sign it", target_url: "u", updated_at: "t" }] }),
      ),
    ]);
    expect(await createClient(deps).commit.status({ ref: "main" })).toMatchObject({
      state: "failure",
      total: 1,
      statuses: [{ context: "cla", state: "failure", description: "sign it" }],
    });
  });
});

describe("check runs by ref", () => {
  test("commit.checks returns ids, conclusions and output, latest runs by default, all on request", async () => {
    const run = { id: 77, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, html_url: "u", output: { title: "2 failed", summary: "s", annotations_count: 2 } };
    const { deps, seen } = fakeDeps([on("GET", /\/check-runs/, () => json({ total_count: 1, check_runs: [run] }))]);
    const gh = createClient(deps);
    expect((await gh.commit.checks({ ref: SHA })).items).toEqual([
      expect.objectContaining({ id: 77, conclusion: "failure", app: "github-actions", output: { title: "2 failed", summary: "s", annotations: 2 } }),
    ]);
    await gh.commit.checks({ ref: SHA, all: true, name: "test" });
    const filters = seen.map((r) => new URL(r.url).searchParams);
    expect(filters.map((q) => [q.get("filter"), q.get("check_name")])).toEqual([["latest", null], ["all", "test"]]);
  });

  test("check.annotations returns where each failure is", async () => {
    const { deps } = fakeDeps([
      on("GET", /\/check-runs\/77\/annotations/, () =>
        json([{ path: "src/a.ts", start_line: 4, end_line: 4, annotation_level: "failure", title: "t", message: "expected 1", raw_details: null }]),
      ),
    ]);
    expect(await createClient(deps).check.annotations({ checkRunId: 77 })).toMatchObject({
      truncated: false,
      items: [{ path: "src/a.ts", startLine: 4, level: "failure", message: "expected 1" }],
    });
  });
});
