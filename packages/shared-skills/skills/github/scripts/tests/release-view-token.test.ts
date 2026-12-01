// release.view finds drafts like release.edit (BUG-11), and the token lookup neither caches a failure nor lets an
// empty GH_TOKEN hide GITHUB_TOKEN, and says why gh gave no token (BUG-12). Issues #16010, #16007.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { tokenSource } from "../src/env.ts";
import { fakeDeps, json, on } from "./fake.ts";

describe("release.view", () => {
  test("a draft is found through the release list and comes back with its id and asset ids", async () => {
    const draft = { id: 7, tag_name: "v2.0.0", name: "v2", html_url: "u", draft: true, prerelease: false, target_commitish: "main", published_at: null, body: "notes", assets: [{ id: 3, name: "a.zip", size: 1, download_count: 0, browser_download_url: "d" }] };
    const { deps } = fakeDeps([
      on("GET", /\/releases\/tags\//, () => json({ message: "Not Found" }, 404)),
      on("GET", /\/releases\?/, () => json([draft])),
    ]);
    expect(await createClient(deps).release.view({ tag: "v2.0.0" })).toMatchObject({
      id: 7,
      draft: true,
      assets: [{ id: 3, name: "a.zip" }],
    });
  });
});

describe("token lookup", () => {
  const ghNone = (why = "") => () => Promise.resolve({ out: undefined, why });

  test("an empty GH_TOKEN falls through to GITHUB_TOKEN", async () => {
    expect(await tokenSource(() => ({ GH_TOKEN: "", GITHUB_TOKEN: "from-actions" }), ghNone())()).toBe("from-actions");
  });

  test("a failed lookup is not cached: a token that appears later is used", async () => {
    let env: Record<string, string> = {};
    const token = tokenSource(() => env, ghNone());
    const first = await token().then(
      () => "resolved",
      (e: { kind?: string }) => e.kind,
    );
    expect(first).toBe("auth");
    env = { GH_TOKEN: "late" };
    expect(await token()).toBe("late");
  });

  test("gh's own reason is in the error", async () => {
    const err = await tokenSource(() => ({}), ghNone("x509: certificate signed by unknown authority"))().then(
      () => undefined,
      (e: Error) => e.message,
    );
    expect(err).toContain("x509");
  });

  test("a successful lookup is read once", async () => {
    let calls = 0;
    const token = tokenSource(
      () => ({}),
      () => {
        calls++;
        return Promise.resolve({ out: "from-gh", why: "" });
      },
    );
    expect([await token(), await token(), calls]).toEqual(["from-gh", "from-gh", 1]);
  });
});
