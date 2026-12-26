// Branches, tags, compare and comments by id (G06, G07, G08; #16011, #16009): the reads and writes agents make
// today through `gh api`, and the confirm guard on deleting a ref.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

const SHA = "a".repeat(40);
const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string }) => e,
  );

describe("branches and tags", () => {
  test("branch.list returns head SHA and protection; a prefix goes through matching refs", async () => {
    const { gh, seen } = client([
      on("GET", /\/branches\?/, () => json([{ name: "dev", commit: { sha: SHA }, protected: true }])),
      on("GET", /\/matching-refs\/heads\/fix/, () => json([{ ref: "refs/heads/fix/a", object: { sha: SHA } }])),
    ]);
    expect(await gh.branch.list({})).toMatchObject({ items: [{ name: "dev", sha: SHA, protected: true }], truncated: false });
    expect((await gh.branch.list({ prefix: "fix" })).items).toEqual([{ name: "fix/a", sha: SHA, protected: null }]);
    expect(seen.map((r) => new URL(r.url).pathname)).toContain("/repos/acme/widgets/git/matching-refs/heads/fix");
  });

  test("branch.create resolves a branch name to its commit; branch.delete needs confirm", async () => {
    const { gh, seen } = client([
      on("GET", /\/commits\/dev$/, () => json({ sha: SHA })),
      on("POST", /\/git\/refs$/, () => json({ ref: "refs/heads/feat/x" }, 201)),
      on("DELETE", /\/git\/refs\/heads\/feat\/x$/, () => new Response(null, { status: 204 })),
    ]);
    expect(await gh.branch.create({ name: "feat/x", from: "dev" })).toMatchObject({ sha: SHA });
    expect(seen.find((r) => r.method === "POST")?.body).toEqual({ ref: "refs/heads/feat/x", sha: SHA });
    expect((await failure(gh.branch.delete({ name: "feat/x" })))?.kind).toBe("usage");
    expect(seen.some((r) => r.method === "DELETE")).toBe(false);
    expect(await gh.branch.delete({ name: "feat/x", confirm: "feat/x" })).toMatchObject({ deleted: true });
  });

  test("tag.view follows an annotated tag to its commit and message; a lightweight tag is the commit itself", async () => {
    const { gh } = client([
      on("GET", /\/git\/ref\/tags\/v1$/, () => json({ object: { sha: "t".repeat(40), type: "tag" } })),
      on("GET", /\/git\/tags\/t+$/, () => json({ object: { sha: SHA }, message: "release v1", tagger: { name: "Ann", date: "d" } })),
      on("GET", /\/git\/ref\/tags\/v0$/, () => json({ object: { sha: SHA, type: "commit" } })),
    ]);
    expect(await gh.tag.view({ name: "v1" })).toMatchObject({ sha: SHA, annotated: true, message: "release v1", tagger: "Ann" });
    expect(await gh.tag.view({ name: "v0" })).toMatchObject({ sha: SHA, annotated: false });
  });
});

describe("repo.compare", () => {
  test("returns status, counts, merge base, commits and files, and says when commits were cut", async () => {
    const { gh, seen } = client([
      on("GET", /\/compare\//, () =>
        json({
          status: "diverged",
          ahead_by: 2,
          behind_by: 1,
          total_commits: 3,
          merge_base_commit: { sha: SHA },
          commits: [{ sha: "c".repeat(40), commit: { message: "fix: x\n\nbody", author: { name: "Ann" } }, author: null }],
          files: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 0 }],
        }),
      ),
    ]);
    const res = await gh.repo.compare({ base: "dev", head: "feat/x" });
    expect(res).toMatchObject({
      status: "diverged",
      ahead: 2,
      behind: 1,
      mergeBase: SHA,
      commits: [{ subject: "fix: x", author: "Ann" }],
      files: [{ path: "a.ts", status: "modified" }],
      truncated: true,
    });
    expect(new URL(seen[0]?.url ?? "").pathname).toBe("/repos/acme/widgets/compare/dev...feat%2Fx");
  });
});

describe("comments by id", () => {
  const c = (id: number) => ({
    id,
    user: { login: "u" },
    created_at: "t",
    html_url: `u#${id}`,
    body: "b",
    issue_url: "https://api.github.com/repos/acme/widgets/issues/7",
  });
  test("issue.comments lists every comment past 100 with ids and says when the limit cut it", async () => {
    const { gh } = client([on("GET", /\/issues\/7\/comments/, () => json(Array.from({ length: 151 }, (_, i) => c(i + 1))))]);
    const res = await gh.issue.comments({ number: 7, limit: 150 });
    expect(res.items).toHaveLength(150);
    expect(res.items[149]?.id).toBe(150);
    expect(res.truncated).toBe(true);
  });

  test("comment.view returns the issue number; comment.delete deletes by id", async () => {
    const { gh, seen } = client([
      on("GET", /\/issues\/comments\/42$/, () => json(c(42))),
      on("DELETE", /\/issues\/comments\/42$/, () => new Response(null, { status: 204 })),
    ]);
    expect(await gh.comment.view({ id: 42 })).toMatchObject({ id: 42, number: 7 });
    expect(await gh.comment.delete({ id: 42 })).toMatchObject({ deleted: true });
    expect(seen.map((r) => r.method)).toEqual(["GET", "DELETE"]);
  });
});
