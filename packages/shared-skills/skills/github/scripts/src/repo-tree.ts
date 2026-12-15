// A repository's file tree in one request, the whole tree or under one path (P1 item 9 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { enc, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, optNum, str } from "./read.ts";

export const repoTreeOps = (gh: GitHub) => ({
  tree: op({
    description:
      "Every file and directory of a ref (default branch when omitted) in one request, recursive by default; path keeps only entries under it. truncated is GitHub's flag for trees over its limit (then read directories with repo.readDir). Replaces `gh api .../git/trees/{ref}?recursive=1`.",
    input: s.object({
      repo: repoField,
      ref: s.optional(s.string({ description: "Branch, tag or commit SHA." })),
      path: s.optional(s.string({ description: "Only entries under this directory." })),
      recursive: s.optional(s.boolean({ description: "Default true." })),
    }),
    annotations: reads,
    run: async ({ repo, ref, path, recursive }) => {
      const r = await gh.repo(repo);
      const target = ref ?? str(await gh.rest("GET", `repos/${r.full}`), "default_branch");
      const t = await gh.rest("GET", `repos/${r.full}/git/trees/${enc(target)}`, {
        query: recursive === false ? {} : { recursive: 1 },
      });
      const prefix = path === undefined ? "" : `${path.replace(/\/+$/, "")}/`;
      return {
        repo: r.full,
        ref: target,
        sha: str(t, "sha"),
        truncated: at(t, "truncated") === true,
        items: arr(at(t, "tree"), "tree")
          .map((e) => ({
            path: str(e, "path"),
            type: str(e, "type"),
            sha: str(e, "sha"),
            bytes: optNum(e, "size"),
          }))
          .filter((e) => prefix === "" || e.path.startsWith(prefix)),
      };
    },
  }),
});
