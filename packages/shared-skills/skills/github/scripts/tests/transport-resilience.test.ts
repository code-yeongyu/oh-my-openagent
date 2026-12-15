// The transport under failure (#16007): reads and GraphQL queries survive 5xx, dropped connections and broken
// bodies while writes are never re-sent (BUG-05), rate limits are named and waited out (BUG-06), and error text
// keeps what the caller needs to act on (BUG-23, BUG-28).
import { describe, expect, test } from "bun:test";
import { errorMessage, kindFor } from "../src/errors.ts";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";

const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { kind?: string; message?: string; hint?: string; name?: string }) => e,
  );
const brokenBody = () =>
  new Response(
    new ReadableStream({
      pull(ctl) {
        ctl.error(new Error("The socket connection was closed unexpectedly"));
      },
    }),
  );
const view = { data: { viewer: { login: "octo" } } };
const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen, slept: fake.slept };
};
const sequence = (answers: readonly (() => Response)[]) => {
  let i = 0;
  return () => {
    const next = answers[Math.min(i++, answers.length - 1)];
    if (next === undefined) throw new Error("no answer");
    return next();
  };
};

describe("idempotent reads are retried, writes are not", () => {
  test("a GraphQL query is retried on 502; a mutation is sent once", async () => {
    const q = client([on("POST", /\/graphql$/, sequence([() => json({ message: "bad gateway" }, 502), () => json(view)]))]);
    expect(await q.gh.api.graphql({ query: "query { viewer { login } }" })).toEqual(view.data);
    expect(q.seen).toHaveLength(2);

    const m = client([on("POST", /\/graphql$/, () => json({ message: "bad gateway" }, 502))]);
    expect((await failure(m.gh.api.graphql({ query: "mutation { x }" })))?.kind).toBe("server");
    expect(m.seen).toHaveLength(1);
  });

  test("a dropped connection is retried for a read and reported with a read-back hint for a write", async () => {
    let calls = 0;
    const flaky: Route = (req) => {
      if (++calls === 1) throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
      return req.method === "GET" ? json({ full_name: "acme/widgets" }) : undefined;
    };
    const read = client([flaky]);
    expect(await read.gh.api.rest({ path: "repos/acme/widgets" })).toMatchObject({ full_name: "acme/widgets" });

    calls = 0;
    const write = client([flaky]);
    const err = await failure(write.gh.issue.comment({ number: 1, body: "hi" }));
    expect(err?.kind).toBe("network");
    expect(err?.hint).toContain("read the target back");
    expect(write.seen).toHaveLength(1);
  });

  test("a body that breaks off mid-read is a network SurfaceError, retried for a read", async () => {
    const once = client([on("GET", /\/repos\/acme\/widgets$/, sequence([brokenBody, () => json({ full_name: "acme/widgets" })]))]);
    expect(await once.gh.api.rest({ path: "repos/acme/widgets" })).toMatchObject({ full_name: "acme/widgets" });

    const always = client([on("GET", /\/repos\/acme\/widgets$/, brokenBody)]);
    const err = await failure(always.gh.api.rest({ path: "repos/acme/widgets" }));
    expect([err?.name, err?.kind]).toEqual(["SurfaceError", "network"]);
  });

  test("every request carries a timeout signal", async () => {
    const signals: unknown[] = [];
    const fake = fakeDeps([on("GET", /\/user$/, () => json({ login: "octo" }))]);
    const gh = createClient({
      ...fake.deps,
      fetch: (url, init) => {
        signals.push(init.signal);
        return fake.deps.fetch?.(url, init) ?? Promise.resolve(json({}));
      },
    });
    await gh.api.rest({ path: "user" });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe("rate limits are named and waited out", () => {
  test("a GraphQL RATE_LIMITED answer waits for a near reset and retries; a far one is rate_limited", async () => {
    const limited = () =>
      json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, 200, {
        "x-ratelimit-reset": String(1_700_000_030),
      });
    const near = client([on("POST", /\/graphql$/, sequence([limited, () => json(view)]))]);
    expect(await near.gh.api.graphql({ query: "query { viewer { login } }" })).toEqual(view.data);
    expect(near.slept).toEqual([30_000]);

    const far = client([
      on("POST", /\/graphql$/, () =>
        json({ errors: [{ type: "RATE_LIMITED", message: "x" }] }, 200, { "x-ratelimit-reset": String(1_700_003_600) }),
      ),
    ]);
    expect((await failure(far.gh.api.graphql({ query: "query { viewer { login } }" })))?.kind).toBe("rate_limited");
  });

  test("a secondary limit answered with 403 and no retry-after is waited out, then reported as rate_limited", async () => {
    const secondary = () =>
      json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, 403, {
        "x-ratelimit-remaining": "4100",
      });
    const once = client([on("POST", /\/comments$/, sequence([secondary, () => json({ id: 1, html_url: "u" }, 201)]))]);
    await once.gh.issue.comment({ number: 1, body: "hi" });
    expect(once.slept).toEqual([60_000]);

    const always = client([on("POST", /\/comments$/, secondary)]);
    expect((await failure(always.gh.issue.comment({ number: 1, body: "hi" })))?.kind).toBe("rate_limited");
  });
});

describe("error text says what to fix", () => {
  test("a 422 names resource, field and code, and already_exists gets its own hint", () => {
    const message = errorMessage(
      JSON.stringify({
        message: "Validation Failed",
        errors: [
          { resource: "PullRequest", code: "missing_field", field: "base" },
          { resource: "Label", code: "already_exists", field: "name" },
        ],
      }),
    );
    expect(message).toBe("Validation Failed: PullRequest.base: missing_field; Label.name: already_exists");
    expect(kindFor(422, message)).toEqual(["invalid", "it already exists"]);
  });

  test("a GraphQL field error names its path; partial: true keeps the data the token can read", async () => {
    const answer = () =>
      json({
        data: { repository: { pullRequest: { title: "usable", reviewRequests: null } } },
        errors: [
          {
            type: "FORBIDDEN",
            path: ["repository", "pullRequest", "reviewRequests"],
            message: "Resource not accessible by integration",
          },
        ],
      });
    const { gh } = client([on("POST", /\/graphql$/, answer)]);
    const err = await failure(gh.api.graphql({ query: "query { x }" }));
    expect(err?.kind).toBe("forbidden");
    expect(err?.message).toContain("(at repository.pullRequest.reviewRequests)");
    expect(err?.hint).toContain("partial: true");
    const partial = await gh.api.graphql({ query: "query { x }", partial: true });
    expect(partial).toMatchObject({
      data: { repository: { pullRequest: { title: "usable" } } },
      errors: [expect.objectContaining({ type: "FORBIDDEN" })],
    });
  });
});
