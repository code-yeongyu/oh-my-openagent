// P1 coverage, second batch (#16013): security alerts and advisories (4-7), deployments and pending reviews (2),
// user search and stars (19), run.list filters and status values (20), webhooks (21). Each test pins the endpoint
// and the fields agents read; the webhook test also pins that a secret is sent and never read back.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const where = (url: string) => new URL(url).pathname;
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string }) => e.kind,
  );

describe("security alerts", () => {
  test("each kind lists open alerts in its own shape, never a secret value", async () => {
    const { gh, seen } = client([
      on("GET", /\/dependabot\/alerts\?/, () =>
        json([{ number: 1, state: "open", html_url: "u", security_advisory: { severity: "high", summary: "proto pollution", ghsa_id: "GHSA-x" }, dependency: { package: { name: "lodash", ecosystem: "npm" }, manifest_path: "package.json" }, security_vulnerability: { first_patched_version: { identifier: "4.17.21" } } }]),
      ),
      on("GET", /\/code-scanning\/alerts\?/, () =>
        json([{ number: 2, state: "open", rule: { id: "js/xss", security_severity_level: "medium", description: "XSS" }, tool: { name: "CodeQL" }, most_recent_instance: { location: { path: "a.ts", start_line: 12 } } }]),
      ),
      on("GET", /\/secret-scanning\/alerts\?/, () =>
        json([{ number: 3, state: "open", secret_type_display_name: "GitHub Personal Access Token", secret: "ghp_should_not_leak", validity: "active" }]),
      ),
    ]);
    expect((await gh.alert.list({ kind: "dependabot", severity: "high" })).items[0]).toMatchObject({ package: "lodash", severity: "high", fixedIn: "4.17.21" });
    expect((await gh.alert.list({ kind: "codeScanning" })).items[0]).toMatchObject({ rule: "js/xss", path: "a.ts", line: 12 });
    const secret = await gh.alert.list({ kind: "secretScanning" });
    expect(secret.items[0]).toMatchObject({ secretType: "GitHub Personal Access Token", validity: "active" });
    expect(JSON.stringify(secret)).not.toContain("ghp_should_not_leak");
    expect(new URL(seen[0]?.url ?? "").searchParams.get("state")).toBe("open");
  });

  test("dismissing uses dismissed_reason, resolving a secret uses resolution", async () => {
    const { gh, seen } = client([on("PATCH", /\/alerts\/\d+$/, () => json({ number: 1, state: "dismissed" }))]);
    await gh.alert.update({ kind: "dependabot", number: 1, state: "dismissed", reason: "tolerable_risk", comment: "dev only" });
    await gh.alert.update({ kind: "secretScanning", number: 3, state: "resolved", reason: "revoked" });
    expect(seen.map((r) => r.body)).toEqual([
      { state: "dismissed", dismissed_reason: "tolerable_risk", dismissed_comment: "dev only" },
      { state: "resolved", resolution: "revoked" },
    ]);
  });

  test("advisories read the global database by id and a repository's own", async () => {
    const adv = [{ ghsa_id: "GHSA-a", cve_id: "CVE-1", severity: "high", state: "published", summary: "s", published_at: "t", html_url: "u" }];
    const { gh, seen } = client([on("GET", /\/advisories/, () => json(adv)), on("GET", /\/security-advisories/, () => json(adv))]);
    expect((await gh.alert.advisories({ id: "CVE-1" })).items[0]).toMatchObject({ ghsa: "GHSA-a", cve: "CVE-1" });
    await gh.alert.advisories({ repo: "acme/widgets" });
    expect(new URL(seen[0]?.url ?? "").searchParams.get("cve_id")).toBe("CVE-1");
    expect(where(seen[1]?.url ?? "")).toBe("/repos/acme/widgets/security-advisories");
  });
});

describe("deployments", () => {
  test("list with the latest status, environments with rules, and approving a pending deployment", async () => {
    const { gh, seen } = client([
      on("GET", /\/deployments\?/, () => json([{ id: 5, environment: "prod", ref: "main", sha: "s", creator: { login: "ann" } }])),
      on("GET", /\/deployments\/5\/statuses/, () => json([{ state: "success", environment_url: "https://x" }])),
      on("GET", /\/environments/, () =>
        json({ environments: [{ name: "prod", html_url: "u", protection_rules: [{ type: "required_reviewers", reviewers: [{ reviewer: { login: "ann" } }] }], deployment_branch_policy: null }] }),
      ),
      on("GET", /\/pending_deployments$/, () => json([{ environment: { id: 9, name: "prod" }, current_user_can_approve: true, wait_timer: 0, reviewers: [] }])),
      on("POST", /\/pending_deployments$/, () => json([{ id: 6, environment: "prod", ref: "main", sha: "s" }])),
    ]);
    expect((await gh.deployment.list({ environment: "prod", status: true })).items[0]).toMatchObject({ id: 5, state: "success", url: "https://x" });
    expect((await gh.deployment.environments({})).items[0]?.rules[0]).toEqual({ type: "required_reviewers", waitMinutes: null, reviewers: ["ann"] });
    expect((await gh.deployment.pending({ runId: 3 })).items[0]).toMatchObject({ environmentId: 9, canApprove: true });
    await gh.deployment.review({ runId: 3, environmentIds: [9], state: "approved", comment: "ship" });
    expect(seen.at(-1)?.body).toEqual({ environment_ids: [9], state: "approved", comment: "ship" });
  });
});

describe("users, stars and run filters", () => {
  test("search.users keeps the total; user.view; star and unstar", async () => {
    const { gh, seen } = client([
      on("GET", /\/search\/users/, () => json({ total_count: 250, items: [{ login: "acme", type: "Organization", html_url: "u" }] })),
      on("GET", /^\/users\/ann$/, () => json({ login: "ann", type: "User", name: "Ann", html_url: "u", followers: 3 })),
      on("PUT", /\/user\/starred\//, () => new Response(null, { status: 204 })),
      on("DELETE", /\/user\/starred\//, () => new Response(null, { status: 204 })),
    ]);
    expect(await gh.search.users({ query: "type:org acme", limit: 1 })).toMatchObject({ total: 250, truncated: true });
    expect(await gh.user.view({ login: "ann" })).toMatchObject({ name: "Ann", followers: 3 });
    await gh.repo.star({});
    await gh.repo.star({ undo: true });
    expect(seen.slice(2).map((r) => `${r.method} ${where(r.url)}`)).toEqual(["PUT /user/starred/acme/widgets", "DELETE /user/starred/acme/widgets"]);
  });

  test("run.list passes actor, created range, exclude_pull_requests and the full status set", async () => {
    const { gh, seen } = client([on("GET", /\/actions\/runs\?/, () => json({ total_count: 0, workflow_runs: [] }))]);
    await gh.run.list({ actor: "ann", created: ">=2026-11-01", excludePullRequests: true, status: "action_required" });
    const q = new URL(seen[0]?.url ?? "").searchParams;
    expect([q.get("actor"), q.get("created"), q.get("exclude_pull_requests"), q.get("status")]).toEqual(["ann", ">=2026-11-01", "true", "action_required"]);
  });
});

describe("webhooks", () => {
  test("create sends the secret and returns no secret; exactly one of repo or org is required", async () => {
    const { gh, seen } = client([
      on("POST", /\/repos\/acme\/widgets\/hooks$/, () => json({ id: 1, active: true, events: ["push"], config: { url: "https://h", content_type: "json", secret: "********" } }, 201)),
      on("GET", /\/hooks\/1\/deliveries/, () => json([{ id: 7, event: "ping", status_code: 200, redelivery: false, delivered_at: "t" }])),
    ]);
    const made = await gh.webhook.create({ repo: "acme/widgets", url: "https://h", secret: "s3cr3t" });
    expect(seen[0]?.body).toMatchObject({ name: "web", events: ["push"], config: { url: "https://h", secret: "s3cr3t" } });
    expect(JSON.stringify(made)).not.toContain("s3cr3t");
    expect((await gh.webhook.deliveries({ repo: "acme/widgets", id: 1 })).items[0]).toMatchObject({ event: "ping", status: 200 });
    expect(await failure(gh.webhook.list({}))).toBe("usage");
  });
});
