// What keeps agents on `gh api` (#16012): api.rest on downloads, typed query values and wrapped lists (BUG-18),
// run.dispatch returning the run it made with typed inputs (BUG-29, G11), and the CLI's --pick and --<field>-file
// (G09, G10) as this skill's re-vendored surface serves them.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../sdk.ts";
import { surfaceWith } from "../surface.ts";
import { runCli } from "../vendor/surface/index.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen, deps: fake.deps };
};
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
const blob = (url: string, body: string): Route => (req) => (req.url === url ? new Response(body) : undefined);

describe("api.rest", () => {
  test("a download redirect is followed without the token, as text or into a file", async () => {
    const { gh, seen } = client([
      on("GET", /\/actions\/jobs\/5\/logs$/, () => redirect("https://blob.example/log")),
      blob("https://blob.example/log", "line 1\nline 2\n"),
    ]);
    expect(await gh.api.rest({ path: "repos/acme/widgets/actions/jobs/5/logs" })).toEqual({ text: "line 1\nline 2\n" });
    expect(seen.find((r) => r.url.startsWith("https://blob.example"))?.auth).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "api-rest-"));
    try {
      const out = join(dir, "job.log");
      expect(await gh.api.rest({ path: "repos/acme/widgets/actions/jobs/5/logs", output: out })).toEqual({ file: out, bytes: 14 });
      expect(readFileSync(out, "utf8")).toBe("line 1\nline 2\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("query values may be numbers and booleans", async () => {
    const { gh, seen } = client([on("GET", /\/issues\?/, () => json([]))]);
    await gh.api.rest({ path: "repos/acme/widgets/issues", query: { per_page: 100, pulls: false } });
    const query = new URL(seen[0]?.url ?? "").searchParams;
    expect([query.get("per_page"), query.get("pulls")]).toEqual(["100", "false"]);
  });

  test("paginate on a wrapped list uses its one array field, says which, and reports truncation", async () => {
    const run = (id: number) => ({ id });
    const { gh } = client([
      on("GET", /\/actions\/runs\?/, () => json({ total_count: 3, workflow_runs: [run(1), run(2), run(3)] })),
    ]);
    expect(await gh.api.rest({ path: "repos/acme/widgets/actions/runs", paginate: true, limit: 2 })).toEqual({
      items: [run(1), run(2)],
      key: "workflow_runs",
      truncated: true,
    });
  });
});

describe("run.dispatch", () => {
  test("asks for run details, returns the run, and sends typed inputs as strings", async () => {
    const { gh, seen } = client([
      on("POST", /\/dispatches$/, () => json({ workflow_run_id: 99, run_url: "api", html_url: "https://github.com/acme/widgets/actions/runs/99" })),
    ]);
    const res = await gh.run.dispatch({ workflow: "release.yml", ref: "main", inputs: { dry_run: true, count: 3, tag: "v1" } });
    expect(res).toMatchObject({ runId: 99, runUrl: "https://github.com/acme/widgets/actions/runs/99" });
    expect(seen[0]?.body).toEqual({ ref: "main", inputs: { dry_run: "true", count: "3", tag: "v1" }, return_run_details: true });
  });

  test("a 204 (no run details) still dispatches, with runId null", async () => {
    const { gh } = client([on("POST", /\/dispatches$/, () => new Response(null, { status: 204 }))]);
    expect(await gh.run.dispatch({ workflow: "release.yml", ref: "main" })).toMatchObject({ dispatched: true, runId: null });
  });
});

describe("the CLI", () => {
  test("--pick projects each item, and --body-file reads the body from a file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    try {
      const file = join(dir, "body.md");
      await Bun.write(file, "from a file\n");
      const { deps, seen } = fakeDeps([
        on("POST", /\/issues\/1\/comments$/, () => json({ id: 5, html_url: "u" }, 201)),
        on("GET", /\/commits$/, () => json([{ sha: "s1", html_url: "u", commit: { message: "m", author: {}, committer: {} } }])),
      ]);
      const out: string[] = [];
      const cli = (argv: readonly string[]) =>
        runCli(surfaceWith(deps), argv, { out: (t) => out.push(t), err: () => undefined });
      expect(await cli(["issue", "comment", "--repo", "acme/widgets", "--number", "1", "--body-file", file])).toBe(0);
      expect(seen.find((r) => r.method === "POST")?.body).toEqual({ body: "from a file\n" });
      out.length = 0;
      expect(await cli(["api", "rest", "--path", "repos/acme/widgets/commits", "--pick", "sha"])).toBe(0);
      expect(JSON.parse(out.join("\n"))).toEqual([{ sha: "s1" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
