// The merge guard on pr.merge: a frozen repository refuses before the merge API is called, a PR listed in the freeze's
// allow passes, and an override is recorded on the PR.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, openGuard, type Route, type Seen } from "./fake.ts";

const HEAD = "a".repeat(40);
const merged = on("PUT", /\/pulls\/5\/merge$/, () => json({ merged: true, sha: "c".repeat(40) }));
const variable = (name: string, value: string) =>
  on("GET", new RegExp(`/actions/variables/${name}$`), () => json({ name, value }));
const freeze = (body: unknown) => variable("MERGE_FREEZE", JSON.stringify(body));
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

  test("the PR the freeze allows merges during the freeze", async () => {
    const { gh, seen } = client([freeze({ allow: [5] })]);
    const res = await gh.pr.merge({ number: 5, matchHeadSha: HEAD });
    expect(res).toMatchObject({ merged: true, guard: { refusals: [], overriddenBy: null } });
    expect(mergeCalls(seen)).toHaveLength(1);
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
    expect(verdict).toMatchObject({ ok: false, fixForward: false });
    expect(mergeCalls(seen)).toHaveLength(0);
  });
});
