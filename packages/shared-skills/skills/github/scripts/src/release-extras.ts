// Release reads beyond view and list: one release by id, and release notes generated without creating a release
// (P1 item 18 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, bool, num, optStr, str } from "./read.ts";

export const releaseExtraOps = (gh: GitHub) => ({
  get: op({
    description: "One release by its id (drafts included), with asset ids. Replaces `gh api .../releases/{id}`.",
    input: s.object({ repo: repoField, id: s.integer({ description: "Release id." }) }),
    annotations: reads,
    run: async ({ repo, id }) => {
      const r = await gh.repo(repo);
      const x = await gh.rest("GET", `repos/${r.full}/releases/${id}`);
      return {
        repo: r.full,
        id: num(x, "id"),
        tag: str(x, "tag_name"),
        name: optStr(x, "name"),
        draft: bool(x, "draft"),
        prerelease: bool(x, "prerelease"),
        url: str(x, "html_url"),
        body: optStr(x, "body") ?? "",
        assets: arr(at(x, "assets") ?? [], "assets").map((a) => ({ id: num(a, "id"), name: str(a, "name"), bytes: num(a, "size") })),
      };
    },
  }),
  notes: op({
    description:
      "Release notes GitHub would generate for a tag (since previousTag, or the last release), without creating anything: name and markdown body. Replaces `gh api .../releases/generate-notes`.",
    input: s.object({
      repo: repoField,
      tag: s.string({ description: "Tag the notes are for (need not exist yet)." }),
      previousTag: s.optional(s.string()),
      target: s.optional(s.string({ description: "Branch or SHA the tag would be created from." })),
    }),
    annotations: reads,
    run: async ({ repo, tag, previousTag, target }) => {
      const r = await gh.repo(repo);
      const g = await gh.rest("POST", `repos/${r.full}/releases/generate-notes`, {
        body: {
          tag_name: tag,
          ...(previousTag === undefined ? {} : { previous_tag_name: previousTag }),
          ...(target === undefined ? {} : { target_commitish: target }),
        },
      });
      return { repo: r.full, tag, name: str(g, "name"), body: str(g, "body") };
    },
  }),
});
