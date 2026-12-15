// Protocol contract (BUG-36, #16007): every REST request names its API version. 2022-11-28 is kept on purpose until
// the response fields the operations read are migrated to 2026-03-10 (see SKILL.md); a silent bump would drop
// merge_commit_sha from pull request responses and change run.dispatch and attestation answers.
import { expect, test } from "bun:test";
import { createClient } from "../sdk.ts";

test("every REST request sends X-GitHub-Api-Version 2022-11-28", async () => {
  const versions: (string | null)[] = [];
  const gh = createClient({
    token: () => Promise.resolve("t"),
    originRepo: () => Promise.resolve("acme/widgets"),
    fetch: (_url, init) => {
      versions.push(new Headers(init.headers).get("x-github-api-version"));
      return Promise.resolve(new Response(JSON.stringify({ full_name: "acme/widgets", default_branch: "dev", html_url: "u" })));
    },
  });
  await gh.repo.view({});
  expect(versions).toEqual(["2022-11-28"]);
});
