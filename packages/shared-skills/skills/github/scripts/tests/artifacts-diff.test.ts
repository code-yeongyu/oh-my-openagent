// Artifacts that are not zips or share a name across re-run attempts (BUG-19, #16008), and a PR diff cut on whole
// files with real byte counts and a usable answer when GitHub cannot render it (BUG-31, #16009).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route } from "./fake.ts";
import { makeZip } from "./zip-fixture.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const bytes = (b: Uint8Array | string) => new Response(b);

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "artifacts-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("run.download", () => {
  test("a non-zipped artifact is written as one file named after it", async () => {
    const { gh } = client([
      on("GET", /\/runs\/1\/artifacts/, () => json({ total_count: 1, artifacts: [{ id: 11, name: "report.html", expired: false }] })),
      on("GET", /\/artifacts\/11\/zip$/, () => bytes("<html>report</html>")),
    ]);
    const res = await gh.run.download({ runId: 1, dir });
    expect(res.artifacts[0]?.files).toEqual([join(dir, "report.html")]);
    expect(await readFile(join(dir, "report.html"), "utf8")).toBe("<html>report</html>");
  });

  test("same-name artifacts from re-runs download only the newest and list the rest as skipped", async () => {
    const { gh, seen } = client([
      on("GET", /\/runs\/1\/artifacts/, () =>
        json({ total_count: 2, artifacts: [{ id: 21, name: "dist", expired: false }, { id: 22, name: "dist", expired: false }] }),
      ),
      on("GET", /\/artifacts\/22\/zip$/, () => bytes(makeZip([{ name: "out.txt", data: "NEW attempt 2" }]))),
      on("GET", /\/artifacts\/21\/zip$/, () => bytes(makeZip([{ name: "out.txt", data: "OLD attempt 1" }]))),
    ]);
    const res = await gh.run.download({ runId: 1, names: ["dist"], dir });
    expect(await readFile(join(dir, "out.txt"), "utf8")).toBe("NEW attempt 2");
    expect(res.skipped).toEqual([{ id: 21, name: "dist", reason: "an older artifact with the same name" }]);
    expect(seen.some((r) => r.url.includes("/artifacts/21/zip"))).toBe(false);
  });

  test("two artifacts that would write the same path are refused before anything is written", async () => {
    const { gh } = client([
      on("GET", /\/runs\/1\/artifacts/, () =>
        json({ total_count: 2, artifacts: [{ id: 31, name: "a", expired: false }, { id: 32, name: "a/x", expired: false }] }),
      ),
      on("GET", /\/artifacts\/31\/zip$/, () => bytes(makeZip([{ name: "x/f.txt", data: "1" }]))),
      on("GET", /\/artifacts\/32\/zip$/, () => bytes(makeZip([{ name: "f.txt", data: "2" }]))),
    ]);
    const err = await gh.run.download({ runId: 1, dir }).then(
      () => undefined,
      (e: { kind?: string }) => e.kind,
    );
    expect(err).toBe("conflict");
  });
});

describe("pr.diff", () => {
  const file = (name: string, body: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}\n`;

  test("cuts on a file boundary, counts real bytes, and lists the files left out", async () => {
    const full = file("a.ts", "+한글 텍스트") + file("b.ts", "+x".repeat(50)) + file("c.ts", "+y");
    const { gh } = client([on("GET", /\/pulls\/3$/, () => new Response(full))]);
    const first = Buffer.byteLength(file("a.ts", "+한글 텍스트"));
    const res = await gh.pr.diff({ number: 3, maxBytes: first + 10 });
    expect(res.diff).toBe(file("a.ts", "+한글 텍스트"));
    expect(res.bytes).toBe(Buffer.byteLength(full));
    expect([res.truncated, res.omitted]).toEqual([true, ["b.ts", "c.ts"]]);
  });

  test("a diff GitHub cannot render is too_large with a pointer to pr.files", async () => {
    const { gh } = client([on("GET", /\/pulls\/3$/, () => json({ message: "Sorry, the diff exceeded the maximum number of lines" }, 406))]);
    const err = await gh.pr.diff({ number: 3 }).then(
      () => undefined,
      (e: { kind?: string; hint?: string }) => e,
    );
    expect(err?.kind).toBe("too_large");
    expect(err?.hint).toContain("pr.files");
  });
});
