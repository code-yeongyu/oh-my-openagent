import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prAttachOps } from "../src/pr-attach.ts";
import { fakeGitHub, json, on, type Seen } from "./fake.ts";

const dir = mkdtempSync(join(tmpdir(), "pr-attach-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const shot = join(dir, "after shot.png");
writeFileSync(shot, PNG);
const notImage = join(dir, "notes.txt");
writeFileSync(notImage, "plain text");
const pathHash = createHash("sha256").update(PNG).digest("hex").slice(0, 12);

const kindOf = (p: Promise<unknown>) =>
  p.then(
    () => "resolved",
    (e: unknown) => String(Reflect.get(Object(e), "kind")),
  );
const bodyOf = (seen: readonly Seen[], method: string, suffix: string) =>
  seen.find((r) => r.method === method && new URL(r.url).pathname.endsWith(suffix))?.body;

const pull = on("GET", /\/pulls\/5$/, () => json({ number: 5, body: "Fixes #1" }));
const writes = [
  on("POST", /\/git\/blobs$/, () => json({ sha: "blob1" })),
  on("POST", /\/git\/trees$/, () => json({ sha: "tree1" })),
  on("POST", /\/git\/commits$/, () => json({ sha: "c0ffee" })),
];

describe("pr attach", () => {
  test("first attach creates the assets ref from a parentless commit and returns embeddable Markdown", async () => {
    const { gh, seen } = fakeGitHub([
      pull,
      on("GET", /\/git\/ref\/pr-assets\/5$/, () => json({ message: "Not Found" }, 404)),
      ...writes,
      on("POST", /\/git\/refs$/, () => json({ ref: "refs/pr-assets/5" })),
    ]);
    const res = await prAttachOps(gh).attach.invoke({ number: 5, files: [{ path: shot, alt: "after" }] });

    expect(bodyOf(seen, "POST", "/git/blobs")).toEqual({ content: Buffer.from(PNG).toString("base64"), encoding: "base64" });
    expect(bodyOf(seen, "POST", "/git/trees")).toEqual({
      tree: [{ path: `pr-5/${pathHash}-after_shot.png`, mode: "100644", type: "blob", sha: "blob1" }],
    });
    expect(bodyOf(seen, "POST", "/git/commits")).toMatchObject({ tree: "tree1", parents: [] });
    expect(bodyOf(seen, "POST", "/git/refs")).toEqual({ ref: "refs/pr-assets/5", sha: "c0ffee" });
    expect(res.markdown).toBe(`![after](https://github.com/acme/widgets/raw/c0ffee/pr-5/${pathHash}-after_shot.png)`);
    expect(seen.some((r) => r.method === "PATCH")).toBe(false);
  });

  test("a later attach builds on the ref's tree, fast-forwards it without force, and can append to the body", async () => {
    const { gh, seen } = fakeGitHub([
      pull,
      on("GET", /\/git\/ref\/pr-assets\/5$/, () => json({ object: { sha: "old1" } })),
      on("GET", /\/git\/commits\/old1$/, () => json({ sha: "old1", tree: { sha: "oldtree" } })),
      ...writes,
      on("PATCH", /\/git\/refs\/pr-assets\/5$/, () => json({ ref: "refs/pr-assets/5" })),
      on("PATCH", /\/pulls\/5$/, () => json({ number: 5 })),
    ]);
    const res = await prAttachOps(gh).attach.invoke({ number: 5, files: [{ path: shot }], appendToBody: true });

    expect(bodyOf(seen, "POST", "/git/trees")).toMatchObject({ base_tree: "oldtree" });
    expect(bodyOf(seen, "POST", "/git/commits")).toMatchObject({ parents: ["old1"] });
    expect(bodyOf(seen, "PATCH", "/git/refs/pr-assets/5")).toEqual({ sha: "c0ffee", force: false });
    expect(bodyOf(seen, "PATCH", "/pulls/5")).toEqual({ body: `Fixes #1\n\n${res.markdown}` });
  });

  test.each([
    ["a file that is not an image", { number: 5, files: [{ path: notImage }] }],
    ["a missing file", { number: 5, files: [{ path: join(dir, "absent.png") }] }],
    ["no files", { number: 5, files: [] }],
    ["an assets ref inside branches", { number: 5, files: [{ path: shot }], ref: "refs/heads/main" }],
  ])("%s is refused before any request", async (_, input) => {
    const { gh, seen } = fakeGitHub([]);
    expect(await kindOf(prAttachOps(gh).attach.invoke(input))).toBe("usage");
    expect(seen).toEqual([]);
  });

  test("attachment references forbid DOM token scraping and document native file-input user-attachments alongside pr.attach", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
    const docs = [
      join(repoRoot, "docs/reference/github-attachment-upload.md"),
      join(repoRoot, "packages/shared-skills/skills/github/references/evidence-attachments.md"),
      join(repoRoot, "packages/shared-skills/skills/github/SKILL.md"),
    ].map((file) => ({ file, text: readFileSync(file, "utf8") }));

    for (const { text } of docs) {
      expect(text).not.toContain("/upload/policies/assets");
      expect(text).not.toContain("/upload/assets/");
      expect(text).not.toContain("FILE_ATTACHMENT_CSRF_TOKEN");
      expect(text).not.toContain("asset_upload_authenticity_token");
      expect(text).toContain("user-attachments/assets/");
      expect(text).toContain("pr.attach");
    }
    for (const { text } of docs.slice(0, 2)) {
      expect(text).toContain("setInputFiles");
      expect(text).toContain("requestHelp");
    }
  });
});
