// A mistyped input field names the fields the operation takes (BUG-16, #16007): agents guess `failed`, `job`,
// `timeoutSeconds`, and the error is what tells them the real name.
import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps } from "./fake.ts";

describe("unknown input fields", () => {
  test("run.logs with guessed fields names jobId and allJobs before any request", async () => {
    const fake = fakeDeps([]);
    const failure = await createClient(fake.deps)
      .run.logs({ repo: "acme/widgets", runId: 9, failed: true, job: 5 } as never)
      .then(
        () => "resolved",
        (error: Error) => error.message,
      );
    expect(failure).toContain("input.job: not a known field (did you mean jobId?)");
    expect(failure).toContain("allJobs");
    expect(fake.seen).toHaveLength(0);
  });
});
