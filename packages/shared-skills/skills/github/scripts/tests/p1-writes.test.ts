// P1 coverage, third batch (#16013): merge queue (1), file writes through the API (8), sub-issues and milestones
// (10), line comments and pending reviews (11), pr.edit removals (24), discussion close, answer and delete (25).
// Each test pins the endpoint or mutation and the body GitHub requires; the guards (full SHA, delete confirm)
// are pinned to send nothing.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route, type Seen } from "./fake.ts";

const SHA = "a".repeat(40);
const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const where = (r: Seen | undefined) => (r === undefined ? "" : `${r.method} ${new URL(r.url).pathname}`);
const gql = (r: Seen | undefined) => String(Reflect.get(Object(r?.body), "query") ?? "");
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string }) => e.kind,
  );
const pull = on("GET", /\/pulls\/5$/, () => json({ node_id: "PR_5", head: { ref: "feat", sha: SHA, repo: { full_name: "acme/widgets" } } }));

describe("file writes", () => {
  test("putFile sends base64 content and the guard sha; commitFiles is one createCommitOnBranch", async () => {
    const { gh, seen } = client([
      on("PUT", /\/contents\/docs\/a\.md$/, () => json({ content: { sha: "b1" }, commit: { sha: "c1", html_url: "u" } })),
      on("POST", /\/graphql$/, () => json({ data: { createCommitOnBranch: { commit: { oid: "c2", url: "u" } } } })),
    ]);
    expect(await gh.repo.putFile({ path: "docs/a.md", content: "hi", message: "m", sha: "old" })).toMatchObject({ blobSha: "b1", commit: "c1" });
    expect(seen[0]?.body).toEqual({ message: "m", content: Buffer.from("hi").toString("base64"), sha: "old" });
    await gh.repo.commitFiles({ branch: "feat", expectedHeadSha: SHA, message: "m", files: [{ path: "a.ts", content: "x" }], deletions: ["b.ts"] });
    expect(gql(seen[1])).toContain("createCommitOnBranch");
    expect(Reflect.get(Object(seen[1]?.body), "variables")).toMatchObject({
      input: { expectedHeadOid: SHA, fileChanges: { additions: [{ path: "a.ts", contents: "eA==" }], deletions: [{ path: "b.ts" }] } },
    });
    expect(await failure(gh.repo.commitFiles({ branch: "feat", expectedHeadSha: "abc", message: "m", files: [{ path: "a", content: "b" }] }))).toBe("usage");
    expect(seen).toHaveLength(2);
  });
});

describe("issues", () => {
  test("sub-issues attach by the child's id; milestones create and close", async () => {
    const { gh, seen } = client([
      on("GET", /\/issues\/7$/, () => json({ id: 7007, number: 7 })),
      on("POST", /\/issues\/1\/sub_issues$/, () => json({ number: 7 }, 201)),
      on("GET", /\/issues\/1\/sub_issues/, () => json([{ number: 7, title: "t", state: "open", html_url: "u" }])),
      on("POST", /\/milestones$/, () => json({ number: 3, title: "v1", state: "open", html_url: "u" }, 201)),
      on("PATCH", /\/milestones\/3$/, () => json({ number: 3, title: "v1", state: "closed", html_url: "u" })),
    ]);
    await gh.issue.addSubIssue({ number: 1, child: 7 });
    expect(seen[1]?.body).toEqual({ sub_issue_id: 7007 });
    expect((await gh.issue.subIssues({ number: 1 })).items[0]).toMatchObject({ number: 7 });
    await gh.milestone.create({ title: "v1", dueOn: "2026-12-31" });
    expect((await gh.milestone.edit({ number: 3, state: "closed" })).state).toBe("closed");
    expect(seen.find((r) => r.method === "POST" && r.url.includes("milestones"))?.body).toEqual({ title: "v1", due_on: "2026-12-31" });
  });
});

describe("reviews", () => {
  test("a line comment on the head with a suggestion; a pending review then submitted", async () => {
    const { gh, seen } = client([
      pull,
      on("POST", /\/pulls\/5\/comments$/, () => json({ id: 1, path: "a.ts", line: 3, body: "b", html_url: "u" }, 201)),
      on("POST", /\/pulls\/5\/reviews$/, () => json({ id: 9, state: "PENDING" })),
      on("POST", /\/reviews\/9\/events$/, () => json({ id: 9, state: "APPROVED", html_url: "u" })),
    ]);
    await gh.pr.lineComment({ number: 5, path: "a.ts", line: 3, body: "use const", suggest: "const x = 1" });
    expect(seen[1]?.body).toMatchObject({ commit_id: SHA, path: "a.ts", line: 3, side: "RIGHT" });
    expect(String(Reflect.get(Object(seen[1]?.body), "body"))).toContain("```suggestion\nconst x = 1\n```");
    const pending = await gh.pr.pendingReview({ number: 5, comments: [{ path: "a.ts", line: 3, body: "x" }] });
    expect(pending).toMatchObject({ reviewId: 9, state: "PENDING" });
    expect(await gh.pr.submitReview({ number: 5, reviewId: 9, event: "approve" })).toMatchObject({ state: "APPROVED" });
    expect(seen.at(-1)?.body).toEqual({ event: "APPROVE" });
  });

  test("pr.edit removes reviewers and assignees, clears the milestone and sets maintainerCanModify", async () => {
    const { gh, seen } = client([
      on("PATCH", /\/pulls\/5$/, () => json({ number: 5, html_url: "u", state: "open", draft: false })),
      on("PATCH", /\/issues\/5$/, () => json({ number: 5 })),
      on("DELETE", /\/requested_reviewers$/, () => json({})),
      on("DELETE", /\/assignees$/, () => json({})),
      on("GET", /\/labels/, () => json([])),
    ]);
    await gh.pr.edit({ number: 5, removeReviewers: ["ann"], removeTeamReviewers: ["core"], removeAssignees: ["bob"], milestone: null, maintainerCanModify: false });
    expect(seen.map(where)).toEqual(
      expect.arrayContaining(["PATCH /repos/acme/widgets/issues/5", "PATCH /repos/acme/widgets/pulls/5", "DELETE /repos/acme/widgets/pulls/5/requested_reviewers", "DELETE /repos/acme/widgets/issues/5/assignees"]),
    );
    expect(seen.find((r) => r.url.endsWith("/issues/5"))?.body).toEqual({ milestone: null });
    expect(seen.find((r) => r.url.endsWith("/pulls/5"))?.body).toEqual({ maintainer_can_modify: false });
    expect(seen.find((r) => r.url.endsWith("/requested_reviewers"))?.body).toEqual({ reviewers: ["ann"], team_reviewers: ["core"] });
  });
});

describe("merge queue and discussions", () => {
  test("enqueue pins the head; the queue reads its entries", async () => {
    const { gh, seen } = client([
      pull,
      on("POST", /\/graphql$/, (req) =>
        gql(req).includes("enqueuePullRequest")
          ? json({ data: { enqueuePullRequest: { mergeQueueEntry: { position: 2, state: "QUEUED" } } } })
          : json({ data: { repository: { mergeQueue: { url: "u", entries: { nodes: [{ position: 1, state: "AWAITING_CHECKS", enqueuedAt: "t", pullRequest: { number: 4, title: "x", headRefOid: SHA } }] } } } } }),
      ),
    ]);
    expect(await gh.pr.enqueue({ number: 5, expectedHeadSha: SHA })).toMatchObject({ position: 2, state: "QUEUED" });
    expect(Reflect.get(Object(seen[1]?.body), "variables")).toMatchObject({ id: "PR_5", oid: SHA });
    expect(await gh.pr.queue({})).toMatchObject({ enabled: true, items: [{ number: 4, position: 1 }] });
  });

  test("close a discussion as outdated; delete needs the number repeated", async () => {
    const { gh, seen } = client([
      on("POST", /\/graphql$/, (req) =>
        gql(req).includes("discussion(number")
          ? json({ data: { repository: { id: "R", discussion: { id: "D_1" } } } })
          : json({ data: { closeDiscussion: { discussion: { closed: true } } } }),
      ),
    ]);
    expect(await gh.discussion.close({ number: 1, reason: "outdated" })).toMatchObject({ closed: true });
    expect(Reflect.get(Object(seen[1]?.body), "variables")).toEqual({ id: "D_1", reason: "OUTDATED" });
    const before = seen.length;
    expect(await failure(gh.discussion.delete({ number: 1 }))).toBe("usage");
    expect(seen).toHaveLength(before);
  });
});
