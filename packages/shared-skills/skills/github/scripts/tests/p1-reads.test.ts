// P1 coverage (#16013): notifications (3), recursive tree (9), run attempts, timing and artifacts (13), people (14),
// reactions and timeline (15), merge settings (17), releases by id and generated notes (18), fork-run approval
// (22) and one label by name (23). Each test pins the endpoint and the fields agents read.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const path = (url: string) => new URL(url).pathname;

describe("notifications", () => {
  test("list, read one, read all, done and mute go to the notification endpoints", async () => {
    const { gh, seen } = client([
      on("GET", /^\/notifications/, () =>
        json([{ id: "1", reason: "mention", unread: true, updated_at: "t", repository: { full_name: "o/n" }, subject: { type: "PullRequest", title: "x", url: "u" } }]),
      ),
      on("PATCH", /\/notifications\/threads\/1$/, () => new Response(null, { status: 205 })),
      on("PUT", /^\/notifications$/, () => new Response(null, { status: 205 })),
      on("DELETE", /\/notifications\/threads\/1$/, () => new Response(null, { status: 204 })),
      on("PUT", /\/threads\/1\/subscription$/, () => json({ subscribed: false, ignored: true })),
    ]);
    expect((await gh.notification.list({ participating: true })).items[0]).toMatchObject({ id: "1", reason: "mention", repo: "o/n", type: "PullRequest" });
    await gh.notification.read({ thread: "1" });
    await gh.notification.read({});
    await gh.notification.done({ thread: "1" });
    expect(await gh.notification.subscribe({ thread: "1", ignored: true })).toEqual({ thread: "1", subscribed: false, ignored: true });
    expect(seen.map((r) => `${r.method} ${path(r.url)}`)).toEqual([
      "GET /notifications",
      "PATCH /notifications/threads/1",
      "PUT /notifications",
      "DELETE /notifications/threads/1",
      "PUT /notifications/threads/1/subscription",
    ]);
  });
});

describe("repository", () => {
  test("repo.tree reads the recursive tree once and keeps entries under path", async () => {
    const { gh, seen } = client([
      on("GET", /\/git\/trees\/main/, () =>
        json({ sha: "t", truncated: false, tree: [{ path: "src/a.ts", type: "blob", sha: "1", size: 3 }, { path: "docs/b.md", type: "blob", sha: "2", size: 4 }] }),
      ),
    ]);
    expect((await gh.repo.tree({ ref: "main", path: "src" })).items).toEqual([{ path: "src/a.ts", type: "blob", sha: "1", bytes: 3 }]);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("recursive")).toBe("1");
  });

  test("collaborators with roles and one user's permission", async () => {
    const { gh } = client([
      on("GET", /\/collaborators\?/, () => json([{ login: "ann", role_name: "admin" }])),
      on("GET", /\/collaborators\/bob\/permission$/, () => json({ permission: "write", role_name: "write" })),
    ]);
    expect((await gh.repo.collaborators({})).items).toEqual([{ login: "ann", role: "admin" }]);
    expect(await gh.repo.permission({ user: "bob" })).toMatchObject({ permission: "write" });
  });

  test("repo.view returns the merge settings", async () => {
    const { gh } = client([
      on("GET", /^\/repos\/acme\/widgets$/, () =>
        json({ full_name: "acme/widgets", default_branch: "dev", html_url: "u", private: false, archived: false, fork: false, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: false, allow_auto_merge: true, delete_branch_on_merge: true }),
      ),
    ]);
    expect((await gh.repo.view({})).merge).toEqual({ mergeCommit: false, squash: true, rebase: false, autoMerge: true, deleteBranchOnMerge: true, updateBranch: false });
  });

  test("organization teams, team members and members", async () => {
    const { gh, seen } = client([
      on("GET", /\/orgs\/acme\/teams\?/, () => json([{ slug: "core", name: "Core", privacy: "closed" }])),
      on("GET", /\/teams\/core\/members/, () => json([{ login: "ann" }])),
      on("GET", /\/orgs\/acme\/members/, () => json([{ login: "bob" }])),
    ]);
    expect((await gh.org.teams({ org: "acme" })).items).toEqual([{ slug: "core", name: "Core", privacy: "closed" }]);
    expect((await gh.org.teamMembers({ org: "acme", team: "core" })).items).toEqual(["ann"]);
    expect((await gh.org.members({ org: "acme", role: "admin" })).items).toEqual(["bob"]);
    expect(new URL(seen[2]?.url ?? "").searchParams.get("role")).toBe("admin");
  });
});

describe("runs", () => {
  test("an earlier attempt, the timing, artifacts without download, and approving a fork run", async () => {
    const run = { id: 9, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, event: "pull_request", head_sha: "s", created_at: "t", html_url: "u" };
    const { gh, seen } = client([
      on("GET", /\/runs\/9\/attempts\/1$/, () => json(run)),
      on("GET", /\/runs\/9\/timing$/, () => json({ run_duration_ms: 60000, billable: { UBUNTU: { total_ms: 120000 } } })),
      on("GET", /\/runs\/9\/artifacts/, () => json({ total_count: 1, artifacts: [{ id: 3, name: "dist", size_in_bytes: 10, expired: false }] })),
      on("POST", /\/runs\/9\/approve$/, () => new Response(null, { status: 201 })),
    ]);
    expect(await gh.run.attempt({ runId: 9, attempt: 1 })).toMatchObject({ attempt: 1, conclusion: "failure" });
    expect(await gh.run.usage({ runId: 9 })).toMatchObject({ durationMs: 60000, billableMs: { UBUNTU: 120000 } });
    expect((await gh.run.artifacts({ runId: 9 })).items).toEqual([expect.objectContaining({ id: 3, name: "dist", bytes: 10 })]);
    expect(await gh.run.approve({ runId: 9 })).toMatchObject({ approved: true });
    expect(seen.at(-1)?.method).toBe("POST");
  });
});

describe("issues and releases", () => {
  test("react to an issue or a comment, read reactions, and read the timeline", async () => {
    const { gh, seen } = client([
      on("POST", /\/reactions$/, () => json({ id: 1, content: "rocket" }, 201)),
      on("GET", /\/issues\/5\/reactions/, () => json([{ id: 1, content: "rocket", user: { login: "ann" } }])),
      on("GET", /\/issues\/5\/timeline/, () =>
        json([{ event: "labeled", actor: { login: "ann" }, created_at: "t", label: { name: "bug" } }, { event: "cross-referenced", actor: { login: "bob" }, created_at: "t2", source: { issue: { number: 9 } } }]),
      ),
    ]);
    await gh.issue.react({ number: 5, content: "rocket" });
    await gh.issue.react({ commentId: 77, content: "rocket" });
    expect(seen.slice(0, 2).map((r) => path(r.url))).toEqual(["/repos/acme/widgets/issues/5/reactions", "/repos/acme/widgets/issues/comments/77/reactions"]);
    expect((await gh.issue.reactions({ number: 5 })).items).toEqual([{ id: 1, content: "rocket", user: "ann" }]);
    expect((await gh.issue.timeline({ number: 5 })).items).toEqual([
      expect.objectContaining({ event: "labeled", actor: "ann", label: "bug" }),
      expect.objectContaining({ event: "cross-referenced", source: 9 }),
    ]);
    const missing = await gh.issue.react({ content: "rocket" }).then(
      () => undefined,
      (e: { kind?: string }) => e.kind,
    );
    expect(missing).toBe("usage");
  });

  test("a release by id, generated notes without a release, and one label by name", async () => {
    const { gh, seen } = client([
      on("GET", /\/releases\/7$/, () => json({ id: 7, tag_name: "v1", html_url: "u", draft: true, prerelease: false, body: "b", assets: [{ id: 3, name: "a", size: 1 }] })),
      on("POST", /\/generate-notes$/, () => json({ name: "v2", body: "## What's Changed" })),
      on("GET", /\/labels\/good%20first%20issue$/, () => json({ id: 1, name: "good first issue", color: "7057ff", description: null, default: true })),
    ]);
    expect(await gh.release.get({ id: 7 })).toMatchObject({ id: 7, draft: true, assets: [{ id: 3 }] });
    expect(await gh.release.notes({ tag: "v2", previousTag: "v1" })).toMatchObject({ name: "v2", body: "## What's Changed" });
    expect(seen[1]?.body).toEqual({ tag_name: "v2", previous_tag_name: "v1" });
    expect(await gh.label.view({ name: "good first issue" })).toMatchObject({ id: 1, color: "7057ff", isDefault: true });
  });
});
