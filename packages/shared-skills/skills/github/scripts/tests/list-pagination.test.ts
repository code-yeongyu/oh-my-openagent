import { expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { surfaceWith } from "../surface.ts";
import { runCli } from "../vendor/surface/index.ts";
import { fakeDeps, json, on } from "./fake.ts";

test("CLI and MCP return the same PR files wrapper when lookahead crosses a REST page", async () => {
  const first = { filename: "kept.ts", status: "modified", additions: 1, deletions: 0 };
  const second = { ...first, filename: "omitted.ts" };
  const { deps, seen } = fakeDeps([
    on("GET", /\/pulls\/7\/files\?per_page=2$/, () => json([first], 200, {
      link: '<https://api.github.com/repos/acme/widgets/pulls/7/files?per_page=2&page=2>; rel="next"',
    })),
    on("GET", /\/pulls\/7\/files\?per_page=2&page=2$/, () => json([second])),
  ]);
  const surface = surfaceWith(deps);
  const expected = {
    repo: "acme/widgets",
    number: 7,
    items: [{ path: "kept.ts", status: "modified", additions: 1, deletions: 0, previousPath: null }],
    truncated: true,
  };
  const cli: string[] = [];
  expect(await runCli(surface, ["pr", "files", "--number", "7", "--limit", "1"], {
    out: (line) => cli.push(line),
  })).toBe(0);
  expect(JSON.parse(cli.join("\n"))).toEqual(expected);

  const mcp: string[] = [];
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pr_files", arguments: { number: 7, limit: 1 } } },
  ];
  expect(await runCli(surface, ["mcp"], {
    stdin: () => new Blob(messages.map((msg) => `${JSON.stringify(msg)}\n`)).stream(),
    out: (line) => mcp.push(line),
  })).toBe(0);
  expect(mcp.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
    id: 2,
    result: {
      content: [{ type: "text", text: expect.any(String) }],
      isError: false,
      structuredContent: expected,
    },
  }));
  expect(seen).toHaveLength(4);
});

test("REST search marks a result incomplete even when total_count equals the returned count", async () => {
  const { deps } = fakeDeps([
    on("GET", /\/search\/repositories\?/, () => json({
      total_count: 1,
      incomplete_results: true,
      items: [{ full_name: "acme/widgets", stargazers_count: 1, html_url: "https://github.com/acme/widgets" }],
    })),
  ]);
  expect(await createClient(deps).search.repos({ query: "widgets", limit: 1 })).toEqual({
    total: 1,
    items: [{
      repo: "acme/widgets", stars: 1, url: "https://github.com/acme/widgets", description: null, pushedAt: null,
    }],
    truncated: true,
  });
});
