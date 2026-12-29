import { describe, expect, test } from "bun:test";
import { repoOps } from "../src/repos.ts";
import { fakeGitHub, json, on } from "./fake.ts";
import { repoJson } from "./repo-fixture.ts";

describe("repo.view", () => {
  test("a fork reports its parent and source as owner/name", async () => {
    // given
    const { gh } = fakeGitHub([
      on("GET", /^\/repos\/acme\/widgets$/, () =>
        json(
          repoJson({
            fork: true,
            parent: { full_name: "up/widgets" },
            source: { full_name: "root/widgets" },
          }),
        ),
      ),
    ]);

    // when
    const view = await repoOps(gh).view.invoke({});

    // then
    expect(view).toMatchObject({
      fork: true,
      parent: "up/widgets",
      source: "root/widgets",
    });
  });

  test("a repository that is not a fork has no parent or source", async () => {
    // given
    const { gh } = fakeGitHub([
      on("GET", /^\/repos\/acme\/widgets$/, () => json(repoJson())),
    ]);

    // when
    const view = await repoOps(gh).view.invoke({});

    // then
    expect(view.parent).toBeNull();
    expect(view.source).toBeNull();
  });
});
