// PR evidence images through the API alone (#17104): the images are committed to an assets ref outside every
// branch (blob, tree, commit, ref), and the PR body embeds each one by its commit-pinned URL. No browser session and
// no web form token are involved.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { optStr, str } from "./read.ts";

const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

const SIGNATURES = [
  { kind: "png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { kind: "jpeg", bytes: [0xff, 0xd8, 0xff] },
  { kind: "gif", bytes: [0x47, 0x49, 0x46, 0x38] },
  { kind: "webp", bytes: [0x52, 0x49, 0x46, 0x46] },
] as const;

type Image = { readonly name: string; readonly alt: string; readonly bytes: Uint8Array };

const imageKind = (bytes: Uint8Array) =>
  SIGNATURES.find(
    (sig) =>
      sig.bytes.every((b, i) => bytes[i] === b) &&
      (sig.kind !== "webp" || new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP"),
  )?.kind;

const refused = (message: string, hint: string) => new SurfaceError("usage", message, hint);

const readImages = async (files: readonly { path: string; alt?: string | undefined }[]): Promise<Image[]> => {
  if (files.length === 0 || files.length > MAX_FILES)
    throw refused(`attach takes 1 to ${MAX_FILES} images, got ${files.length}`, "split the images across calls");
  const images: Image[] = [];
  let total = 0;
  for (const f of files) {
    const file = Bun.file(f.path);
    if (!(await file.exists())) throw refused(`no such file: ${f.path}`, "pass paths to existing local images");
    const bytes = await file.bytes();
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw refused(`${f.path} is ${bytes.byteLength} bytes; the limit is ${MAX_FILE_BYTES}`, "downscale or crop it");
    if (imageKind(bytes) === undefined)
      throw refused(`${f.path} is not a PNG, JPEG, GIF or WebP image`, "attach only screenshots or other images");
    total += bytes.byteLength;
    images.push({ name: basename(f.path), alt: f.alt ?? basename(f.path), bytes });
  }
  if (total > MAX_TOTAL_BYTES)
    throw refused(`the images total ${total} bytes; the limit is ${MAX_TOTAL_BYTES}`, "split the images across calls");
  return images;
};

/** Content-addressed, so attaching the same image twice reuses one path. */
const assetPath = (pr: number, image: Image) =>
  `pr-${pr}/${createHash("sha256").update(image.bytes).digest("hex").slice(0, 12)}-${image.name.replace(/[^\w.-]/g, "_")}`;

const currentHead = async (gh: GitHub, full: string, ref: string) => {
  try {
    return str(await gh.rest("GET", `repos/${full}/git/ref/${ref.slice("refs/".length).split("/").map(enc).join("/")}`), "object", "sha");
  } catch (error) {
    if (error instanceof SurfaceError && error.kind === "not_found") return undefined;
    throw error;
  }
};

export const prAttachOps = (gh: GitHub) => ({
  attach: op({
    description:
      "Attach local images (PNG, JPEG, GIF, WebP; up to 10 files, 10 MiB each, 25 MiB together) to a pull request without a browser: they are committed to an assets ref outside every branch (default refs/pr-assets/<number>) and returned as Markdown that embeds each by its commit-pinned URL. appendToBody adds that Markdown to the PR body. Readers need read access to the repository to see the images.",
    input: s.object({
      repo: repoField,
      number: s.number({ description: "Pull request number." }),
      files: s.array(
        s.object({
          path: s.string({ description: "Local image file." }),
          alt: s.optional(s.string({ description: "Alt text (default: the file name)." })),
        }),
      ),
      ref: s.optional(s.string({ description: "Assets ref, e.g. refs/pr-assets/12 (default)." })),
      appendToBody: s.optional(s.boolean({ description: "Append the Markdown to the PR body (default false)." })),
    }),
    annotations: writes,
    run: async ({ repo, number, files, ref, appendToBody }) => {
      const assetsRef = ref ?? `refs/pr-assets/${number}`;
      if (!/^refs\/[\w.-]+\/[\w./-]+$/.test(assetsRef) || assetsRef.startsWith("refs/heads/") || assetsRef.startsWith("refs/tags/"))
        throw refused(`ref must be a refs/<namespace>/<name> ref outside branches and tags, got ${assetsRef}`, "omit ref to use refs/pr-assets/<number>");
      const images = await readImages(files);
      const r = await gh.repo(repo);
      const pull = await gh.rest("GET", `repos/${r.full}/pulls/${number}`);
      const parent = await currentHead(gh, r.full, assetsRef);
      const baseTree = parent === undefined ? undefined : str(await gh.rest("GET", `repos/${r.full}/git/commits/${parent}`), "tree", "sha");
      const uploaded = [];
      for (const image of images) {
        const blob = await gh.rest("POST", `repos/${r.full}/git/blobs`, {
          body: { content: Buffer.from(image.bytes).toString("base64"), encoding: "base64" },
        });
        uploaded.push({ image, path: assetPath(number, image), sha: str(blob, "sha") });
      }
      const tree = await gh.rest("POST", `repos/${r.full}/git/trees`, {
        body: {
          tree: uploaded.map((u) => ({ path: u.path, mode: "100644", type: "blob", sha: u.sha })),
          ...(baseTree === undefined ? {} : { base_tree: baseTree }),
        },
      });
      const commit = str(
        await gh.rest("POST", `repos/${r.full}/git/commits`, {
          body: { message: `PR #${number} evidence: ${images.map((i) => i.name).join(", ")}`, tree: str(tree, "sha"), parents: parent === undefined ? [] : [parent] },
        }),
        "sha",
      );
      // A ref moved by another attach since it was read refuses the fast-forward (kind conflict) instead of dropping it.
      if (parent === undefined) await gh.rest("POST", `repos/${r.full}/git/refs`, { body: { ref: assetsRef, sha: commit } });
      else await gh.rest("PATCH", `repos/${r.full}/git/refs/${assetsRef.slice("refs/".length)}`, { body: { sha: commit, force: false } });
      const assets = uploaded.map(({ image, path }) => {
        const url = `https://github.com/${r.full}/raw/${commit}/${path}`;
        return { name: image.name, url, markdown: `![${image.alt.replace(/[[\]]/g, "")}](${url})` };
      });
      const markdown = assets.map((a) => a.markdown).join("\n\n");
      if (appendToBody === true) {
        const body = optStr(pull, "body") ?? "";
        await gh.rest("PATCH", `repos/${r.full}/pulls/${number}`, { body: { body: body === "" ? markdown : `${body}\n\n${markdown}` } });
      }
      return { repo: r.full, number, ref: assetsRef, commit, assets, markdown, appendedToBody: appendToBody === true };
    },
  }),
});
