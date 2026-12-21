// The merge guard on pr.merge: a frozen repository or a red default branch refuses before the merge API is called,
// a PR listed in the freeze's allow (the declared fix-forward) passes, and an override is recorded on the PR.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, MAIN_SHA, on, openGuard, type Route, type Seen } from "./fake.ts";

const HEAD = "a".repeat(40);
const merged = on("PUT", /\/pulls\/5\/merge$/, () => json({ merged: true, sha: "c".repeat(40) }));
const variable = (name: string, value: string) =>
  on("GET", new RegExp(`/actions/variables/${name}$`), () => json({ name, value }));
const freeze = (body: unknown) => variable("MERGE_FREEZE", JSON.stringify(body));
const mainRuns = (...runs: { name: string; status?: string; conclusion: string | null }[]) =>
  on("GET", new RegExp(`/commits/${MAIN_SHA}/check-runs`), () =>
    json({ total_count: runs.length, check_runs: runs.map((r) => ({ status: "completed", ...r })) }),
  );
const client = (routes: readonly Route[]) => {
  const fake = fakeDeps([...routes, merged, ...openGuard]);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("the merge was not refused");
    },
    (e: { kind?: string; message?: string }) => e,
  );
const mergeCalls = (seen: readonly Seen[]) => seen.filter((r) => r.method === "PUT");

describe("pr.merge guard", () => {
  test("a frozen repository refuses every PR the freeze does not allow, before the merge API is called", async () => {
    const { gh, seen } = client([freeze({ allow: [7], owner: "release-owner", reason: "main is red" })]);
    const err = await refusal(gh.pr.merge({ number: 5, matchHeadSha: HEAD }));
    expect(err.kind).toBe("forbidden");
    expect(err.message).toContain("frozen by release-owner");
    expect(err.message).toContain("#7");
    expect(mergeCalls(seen)).toHaveLength(0);
  });

  test("the PR the freeze allows is the declared fix-forward and merges even onto a red default branch", async () => {
    const { gh, seen } = client([freeze({ allow: [5] }), mainRuns({ name: "ci", conclusion: "failure" })]);
    const res = await gh.pr.merge({ number: 5, matchHeadSha: HEAD });
    expect(res).toMatchObject({ merged: true, guard: { refusals: [], overriddenBy: null } });
    expect(mergeCalls(seen)).toHaveLength(1);
  });

  test("a failing check on the default branch head refuses the merge when nothing is frozen", async () => {
    const { gh, seen } = client([mainRuns({ name: "ci", conclusion: "success" }, { name: "desktop-staging-build", conclusion: "failure" })]);
    const err = await refusal(gh.pr.merge({ number: 5, matchHeadSha: HEAD }));
    expect(err.kind).toBe("forbidden");
    expect(err.message).toContain("desktop-staging-build failed");
    expect(mergeCalls(seen)).toHaveLength(0);
  });

  test("a required check that is still running, or never reported, refuses; all required green merges", async () => {
    const required = variable("MERGE_GUARD_CHECKS", "ci, desktop-staging-build");
    const pending = client([required, mainRuns({ name: "ci", status: "in_progress", conclusion: null })]);
    const err = await refusal(pending.gh.pr.merge({ number: 5, matchHeadSha: HEAD }));
    expect(err.message).toContain("ci is pending");
    expect(err.message).toContain("desktop-staging-build has not reported");

    const green = client([
      required,
      mainRuns({ name: "ci", conclusion: "success" }, { name: "desktop-staging-build", conclusion: "success" }, { name: "lint", conclusion: "failure" }),
    ]);
    expect(await green.gh.pr.merge({ number: 5, matchHeadSha: HEAD })).toMatchObject({ merged: true });
  });

  test("a failed workflow run on the default branch head counts as red", async () => {
    const { gh } = client([
      on("GET", /\/actions\/runs/, () =>
        json({ workflow_runs: [
          { id: 1, name: "ci", status: "completed", conclusion: "failure" },
          { id: 2, name: "ci", status: "completed", conclusion: "failure" },
        ] }),
      ),
    ]);
    expect((await refusal(gh.pr.merge({ number: 5, matchHeadSha: HEAD }))).message).toContain("ci failed");
  });

  test("an expired freeze no longer refuses; an unreadable one refuses everything", async () => {
    const expired = client([freeze({ allow: [], expires: "2000-01-01T00:00:00Z" })]);
    expect(await expired.gh.pr.merge({ number: 5, matchHeadSha: HEAD })).toMatchObject({ merged: true });

    const broken = client([variable("MERGE_FREEZE", "{not json")]);
    expect((await refusal(broken.gh.pr.merge({ number: 5, matchHeadSha: HEAD }))).message).toContain("not valid JSON");
  });

  test("auto-merge is refused the same way", async () => {
    const { gh, seen } = client([freeze({ allow: [] })]);
    expect((await refusal(gh.pr.merge({ number: 5, auto: true, method: "merge", matchHeadSha: HEAD }))).kind).toBe("forbidden");
    expect(seen.some((r) => r.method === "POST")).toBe(false);
  });

  test("a failing server-side merge-guard status on the PR head refuses", async () => {
    const { gh } = client([
      on("GET", new RegExp(`/commits/${HEAD}/status$`), () =>
        json({ statuses: [{ context: "merge-guard", state: "failure", description: "repo frozen by the owner" }] }),
      ),
    ]);
    expect((await refusal(gh.pr.merge({ number: 5, matchHeadSha: HEAD }))).message).toContain("repo frozen by the owner");
  });

  test("an override merges and records who overrode which refusals on the PR first", async () => {
    const { gh, seen } = client([
      freeze({ allow: [] }),
      on("GET", /^\/user$/, () => json({ login: "release-owner" })),
      on("POST", /\/issues\/5\/comments$/, () => json({ id: 1 }, 201)),
    ]);
    const res = await gh.pr.merge({ number: 5, matchHeadSha: HEAD, overrideGuard: "hotfix approved by the owner" });
    expect(res).toMatchObject({ merged: true, guard: { overriddenBy: "release-owner", reason: "hotfix approved by the owner" } });
    const comment = seen.findIndex((r) => r.method === "POST" && r.url.endsWith("/issues/5/comments"));
    expect(comment).toBeGreaterThanOrEqual(0);
    expect(comment).toBeLessThan(seen.findIndex((r) => r.method === "PUT"));
    expect(String(Reflect.get(Object(seen[comment]?.body), "body"))).toContain("@release-owner");
  });

  test("pr.guard reports the verdict without merging", async () => {
    const { gh, seen } = client([
      freeze({ allow: [9] }),
      on("GET", /\/pulls\/5$/, () => json({ head: { sha: HEAD } })),
    ]);
    const verdict = await gh.pr.guard({ number: 5 });
    expect(verdict).toMatchObject({ ok: false, fixForward: false, defaultBranch: "main", defaultHead: MAIN_SHA });
    expect(mergeCalls(seen)).toHaveLength(0);
  });
});
