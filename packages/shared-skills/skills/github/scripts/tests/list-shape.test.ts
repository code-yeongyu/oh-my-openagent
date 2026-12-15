import { describe, expect, test } from "bun:test";
import { surfaceWith } from "../surface.ts";
import { fakeDeps, json, type Route } from "./fake.ts";

// Every list operation answers in one shape, `{ ...scope, items, truncated }` (BUG-34, #16004):
// a caller never has to know which list wraps its rows under `runs`, `releases` or nothing at all.
const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const wrapped: ReadonlyArray<readonly [RegExp, unknown]> = [
  [/\/actions\/runs\/\d+\/jobs/, { total_count: 0, jobs: [] }],
  [/\/actions\/runs(\?|$)/, { total_count: 0, workflow_runs: [] }],
  [/\/actions\/workflows(\?|$)/, { total_count: 0, workflows: [] }],
  [/\/actions\/caches/, { total_count: 0, actions_caches: [] }],
  [/\/actions\/secrets/, { total_count: 0, secrets: [] }],
  [/\/actions\/variables/, { total_count: 0, variables: [] }],
  [/\/codespaces/, { total_count: 0, codespaces: [] }],
  [/\/attestations\//, { attestations: [] }],
  [/\/search\//, { total_count: 0, incomplete_results: false, items: [] }],
];
const graphql = (query: string): unknown => {
  if (/projectV2\(number/.test(query))
    return { owner: { login: "acme", projectV2: { id: "P", number: 1, title: "t", fields: empty, items: empty } } };
  if (/projectsV2/.test(query)) return { owner: { login: "acme", projectsV2: empty } };
  return { repository: { discussions: empty } };
};
const emptyPages: Route = (req) => {
  const at = new URL(req.url);
  if (at.pathname.endsWith("/graphql"))
    return json({ data: graphql(String(Reflect.get(Object(req.body), "query"))) });
  const hit = wrapped.find(([re]) => re.test(at.pathname + at.search));
  if (hit) return json(hit[1]);
  return req.method === "GET" ? json([]) : undefined;
};

const repo = { repo: "acme/widgets" };
const cases: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
  ["pr.list", repo], ["pr.files", { ...repo, number: 1 }], ["issue.list", repo],
  ["run.list", repo], ["run.logs", { ...repo, runId: 1 }], ["commit.list", repo],
  ["workflow.list", repo], ["cache.list", repo], ["branch.list", repo], ["tag.list", repo],
  ["repo.list", { owner: "acme" }], ["repo.autolink.list", repo], ["repo.deployKey.list", repo],
  ["repo.gitignore.list", {}], ["repo.license.list", {}], ["ruleset.list", repo],
  ["release.list", repo], ["label.list", repo], ["secret.list", repo], ["variable.list", repo],
  ["gist.list", {}], ["project.list", { owner: "acme" }],
  ["project.fieldList", { owner: "acme", number: 1 }],
  ["project.itemList", { owner: "acme", number: 1 }],
  ["discussion.list", repo], ["milestone.list", repo], ["codespace.list", repo],
  ["attestation.list", { ...repo, digest: `sha256:${"a".repeat(64)}` }],
  ["sshKey.list", {}], ["gpgKey.list", {}], ["search.issues", { query: "x" }],
  ["search.code", { query: "x" }], ["search.repos", { query: "x" }],
  ["search.commits", { query: "x" }], ["search.users", { query: "x" }], ["org.list", {}],
  ["notification.list", {}], ["alert.list", repo], ["deployment.list", repo],
  ["webhook.list", repo],
];

const run = (name: string, input: Readonly<Record<string, unknown>>): Promise<unknown> => {
  const { deps } = fakeDeps([emptyPages]);
  const op: unknown = name.split(".").reduce<unknown>((node, key) => Reflect.get(Object(node), key), surfaceWith(deps).ops);
  return Reflect.get(Object(op), "run")(input);
};

describe("every list operation answers { items, truncated }", () => {
  test.each(cases)("%s", async (name, input) => {
    const result = await run(name, input);
    expect(Array.isArray(result)).toBe(false);
    expect(Array.isArray(Reflect.get(Object(result), "items"))).toBe(true);
    expect(typeof Reflect.get(Object(result), "truncated")).toBe("boolean");
  });
});
