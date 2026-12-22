// What a merge reports and what PR reads say about merges (#16006): merge never throws after landing (BUG-07),
// auto-merge keeps the message and names its refusals (BUG-08), only full SHAs are sent (BUG-09), an omitted method
// follows the repository (BUG-33), pr.create keeps the PR it made (BUG-21), merge facts on pr.view (G01) and pr.list
// on both paths (BUG-24).
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, openGuard, type Route, type Seen } from "./fake.ts";

const SHA = "a".repeat(40);
const pull = on("GET", /\/pulls\/5$/, () =>
  json({
    node_id: "PR_5",
    head: { ref: "feat", sha: "b".repeat(40), repo: { full_name: "acme/widgets" } },
  }),
);
const settings = (allowed: Record<string, boolean>) =>
  on("GET", /^\/repos\/acme\/widgets$/, () =>
    json({ default_branch: "main", ...allowed }),
  );
const merged = on("PUT", /\/pulls\/5\/merge$/, () =>
  json({ merged: true, sha: "c".repeat(40) }),
);
const client = (routes: readonly Route[]) => {
  const fake = fakeDeps([...routes, ...openGuard]);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string; message?: string; hint?: string }) => e,
  );
const sent = (seen: readonly Seen[], method: string) =>
  seen.find((r) => r.method === method);

describe("pr.merge", () => {
  test("a head branch the repository already deleted counts as deleted; any other delete failure is reported, not thrown", async () => {
    const gone = client([
      pull,
      merged,
      on("DELETE", /refs\/heads\/feat$/, () =>
        json({ message: "Reference does not exist" }, 422),
      ),
    ]);
    const res = await gone.gh.pr.merge({
      number: 5,
      method: "squash",
      deleteBranch: true,
      matchHeadSha: SHA,
    });
    expect(res).toMatchObject({
      merged: true,
      sha: "c".repeat(40),
      branchDeleted: true,
    });

    const broken = client([
      pull,
      merged,
      on("DELETE", /refs\/heads\/feat$/, () => json({ message: "boom" }, 500)),
    ]);
    const other = await broken.gh.pr.merge({
      number: 5,
      method: "squash",
      deleteBranch: true,
    });
    expect(other).toMatchObject({ merged: true, branchDeleted: false });
    expect(other.branchDeleteError).toContain("boom");
  });

  test("auto-merge sends the subject and body; a PR that can merge now is merged now", async () => {
    const auto = client([
      pull,
      settings({}),
      on("POST", /\/graphql$/, () =>
        json({
          data: { enablePullRequestAutoMerge: { clientMutationId: null } },
        }),
      ),
    ]);
    await auto.gh.pr.merge({
      number: 5,
      auto: true,
      method: "squash",
      subject: "feat: x (#5)",
      body: "long body",
      matchHeadSha: SHA,
    });
    expect(
      Reflect.get(Object(sent(auto.seen, "POST")?.body), "variables"),
    ).toMatchObject({ h: "feat: x (#5)", b: "long body", oid: SHA });

    const clean = client([
      pull,
      merged,
      on("POST", /\/graphql$/, () =>
        json({
          data: null,
          errors: [
            {
              type: "UNPROCESSABLE",
              message: "Pull request Pull request is in clean status",
            },
          ],
        }),
      ),
    ]);
    const res = await clean.gh.pr.merge({
      number: 5,
      auto: true,
      method: "squash",
    });
    expect(res).toMatchObject({ merged: true, autoMerge: false });
    expect(sent(clean.seen, "PUT")?.body).toMatchObject({
      merge_method: "squash",
    });
  });

  test("auto-merge switched off for the repository is forbidden with a way out", async () => {
    const off = client([
      pull,
      on("POST", /\/graphql$/, () =>
        json({
          data: null,
          errors: [
            { message: "Auto merge is not allowed for this repository" },
          ],
        }),
      ),
    ]);
    const err = await failure(
      off.gh.pr.merge({ number: 5, auto: true, method: "merge" }),
    );
    expect(err?.kind).toBe("forbidden");
    expect(err?.hint).toContain("allowAutoMerge");
  });

  test("an abbreviated SHA is refused before any request, for merge and for updateBranch", async () => {
    const { gh, seen } = client([]);
    expect(
      (await failure(gh.pr.merge({ number: 5, matchHeadSha: "abc1234" })))
        ?.kind,
    ).toBe("usage");
    expect(
      (
        await failure(
          gh.pr.updateBranch({ number: 5, expectedHeadSha: "abc1234" }),
        )
      )?.kind,
    ).toBe("usage");
    expect(seen).toHaveLength(0);
  });

  test("without a method the repository's allowed method is used; a refused method names the allowed ones", async () => {
    const squashOnly = client([
      settings({
        allow_merge_commit: false,
        allow_squash_merge: true,
        allow_rebase_merge: false,
      }),
      merged,
    ]);
    await squashOnly.gh.pr.merge({ number: 5 });
    expect(sent(squashOnly.seen, "PUT")?.body).toMatchObject({
      merge_method: "squash",
    });

    const refused = client([
      settings({
        allow_merge_commit: false,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      }),
      on("PUT", /\/merge$/, () =>
        json(
          { message: "Merge commits are not allowed on this repository." },
          405,
        ),
      ),
    ]);
    const err = await failure(
      refused.gh.pr.merge({ number: 5, method: "merge" }),
    );
    expect(err?.kind).toBe("conflict");
    expect(err?.hint).toContain("squash, rebase");
  });
});

describe("pr.create", () => {
  test("a failed label step comes back as a warning with the PR it created", async () => {
    const { gh } = client([
      on("POST", /\/pulls$/, () =>
        json(
          { number: 77, html_url: "https://x/77", state: "open", draft: false },
          201,
        ),
      ),
      on("POST", /\/labels$/, () => json({ message: "Server Error" }, 500)),
      on("GET", /\/labels/, () => json([])),
    ]);
    const res = await gh.pr.create({
      title: "t",
      head: "feat",
      base: "main",
      labels: ["bug"],
    });
    expect(res.number).toBe(77);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toStartWith("labels:");
  });
});

describe("merge facts in PR reads", () => {
  test("pr.view returns the merge commit, who merged, base SHA, auto-merge request and commits", async () => {
    const { gh, seen } = client([
      on("POST", /\/graphql$/, () =>
        json({
          data: {
            repository: {
              pullRequest: {
                id: "PR_5",
                number: 5,
                title: "t",
                url: "u",
                state: "MERGED",
                isDraft: false,
                merged: true,
                mergedAt: "2026-12-01T00:00:00Z",
                mergedBy: { login: "octo" },
                mergeCommit: { oid: SHA },
                closedAt: null,
                createdAt: "c",
                updatedAt: "u",
                body: "",
                author: { login: "a" },
                headRefName: "feat",
                headRefOid: "h".repeat(40),
                baseRefName: "dev",
                baseRefOid: "d".repeat(40),
                headRepository: null,
                isInMergeQueue: false,
                autoMergeRequest: {
                  enabledAt: "e",
                  mergeMethod: "SQUASH",
                  enabledBy: { login: "octo" },
                  commitHeadline: "s",
                },
                mergeable: "UNKNOWN",
                mergeStateStatus: "UNKNOWN",
                reviewDecision: null,
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                labels: { nodes: [] },
                assignees: { nodes: [] },
                reviewRequests: { nodes: [] },
                latestReviews: { nodes: [] },
                closingIssuesReferences: { nodes: [] },
                commits: { nodes: [] },
                commitList: {
                  totalCount: 1,
                  nodes: [
                    {
                      commit: {
                        oid: SHA,
                        messageHeadline: "m",
                        committedDate: "t",
                        author: { name: "n", user: null },
                      },
                    },
                  ],
                },
                comments: { totalCount: 0, nodes: [] },
              },
            },
          },
        }),
      ),
    ]);
    const res = await gh.pr.view({ number: 5, commits: 5 });
    expect(res).toMatchObject({
      mergeCommit: SHA,
      mergedBy: "octo",
      baseSha: "d".repeat(40),
      inMergeQueue: false,
      autoMerge: { method: "SQUASH", enabledBy: "octo" },
      commitCount: 1,
      commits: [{ sha: SHA, subject: "m", author: "n" }],
    });
    expect(Reflect.get(Object(seen[0]?.body), "variables")).toMatchObject({
      commits: 5,
      withCommits: true,
    });
  });

  test("pr.list on the search path returns full merged items and says when it was cut", async () => {
    const { gh } = client([
      on("POST", /\/graphql$/, () =>
        json({
          data: {
            search: {
              issueCount: 40,
              pageInfo: { hasNextPage: true, endCursor: "c1" },
              nodes: [
                {
                  number: 9,
                  title: "t",
                  state: "MERGED",
                  isDraft: false,
                  author: { login: "a" },
                  headRefName: "feat",
                  headRefOid: "h".repeat(40),
                  headRepository: { nameWithOwner: "acme/widgets" },
                  baseRefName: "dev",
                  baseRefOid: "d".repeat(40),
                  url: "u",
                  createdAt: "c",
                  updatedAt: "u",
                  mergedAt: "m",
                  mergeCommit: { oid: SHA },
                },
              ],
            },
          },
        }),
      ),
    ]);
    const res = await gh.pr.list({ state: "merged", limit: 1 });
    expect(res).toMatchObject({ total: 40, truncated: true });
    expect(res.items[0]).toMatchObject({
      state: "merged",
      head: "feat",
      base: "dev",
      headSha: "h".repeat(40),
      mergedAt: "m",
      mergeCommit: SHA,
    });
  });

  test("pr.list on the pulls path reports merged state, SHAs and truncation", async () => {
    const item = (n: number, mergedAt: string | null) => ({
      number: n,
      title: "t",
      state: "closed",
      draft: false,
      html_url: "u",
      merged_at: mergedAt,
      merge_commit_sha: SHA,
      head: {
        ref: "feat",
        sha: "h".repeat(40),
        repo: { full_name: "acme/widgets" },
      },
      base: { ref: "dev", sha: "d".repeat(40) },
    });
    const { gh } = client([
      on("GET", /\/pulls\?/, () => json([item(1, "m"), item(2, null)])),
    ]);
    const res = await gh.pr.list({ state: "closed", limit: 1 });
    expect(res.truncated).toBe(true);
    expect(res.items).toEqual([
      expect.objectContaining({
        number: 1,
        state: "merged",
        headSha: "h".repeat(40),
        mergeCommit: SHA,
      }),
    ]);
  });
});

describe("pr.view on an issue number", () => {
  test("says it is an issue and points to issue.view (BUG-15)", async () => {
    const { gh } = client([
      on("POST", /\/graphql$/, (req) =>
        String(Reflect.get(Object(req.body), "query")).includes(
          "issueOrPullRequest",
        )
          ? json({
              data: {
                repository: { issueOrPullRequest: { __typename: "Issue" } },
              },
            })
          : json({ data: { repository: { pullRequest: null } } }),
      ),
    ]);
    const err = await failure(gh.pr.view({ number: 12 }));
    expect(err?.message).toContain("is an issue, not a pull request");
    expect(err?.hint).toContain("issue.view");
  });
});
