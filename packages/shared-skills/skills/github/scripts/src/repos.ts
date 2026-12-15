import { op, s } from "../vendor/surface/index.ts";
import { enc, limitField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, bool, num, optNum, optStr, str } from "./read.ts";
import { findRelease } from "./release-download.ts";

const release = (x: unknown) => ({
  tag: str(x, "tag_name"),
  name: optStr(x, "name"),
  draft: bool(x, "draft"),
  prerelease: bool(x, "prerelease"),
  target: optStr(x, "target_commitish"),
  publishedAt: optStr(x, "published_at"),
  url: str(x, "html_url"),
});

export const repoOps = (gh: GitHub) => ({
  view: op({
    description:
      "Repository facts: default branch, visibility, archived, description, fork parent and root source (owner/name), counts, topics, and the merge settings (allowed merge methods, auto-merge, delete branch on merge, update branch). Replaces `gh repo view --json` including squashMergeAllowed, deleteBranchOnMerge and autoMergeAllowed.",
    input: s.object({ repo: repoField }),
    annotations: reads,
    run: async ({ repo }) => {
      const r = await gh.repo(repo);
      const x = await gh.rest("GET", `repos/${r.full}`);
      return {
        repo: str(x, "full_name"),
        description: optStr(x, "description"),
        defaultBranch: str(x, "default_branch"),
        visibility: optStr(x, "visibility"),
        private: bool(x, "private"),
        archived: bool(x, "archived"),
        fork: bool(x, "fork"),
        parent: optStr(x, "parent", "full_name"),
        source: optStr(x, "source", "full_name"),
        stars: optNum(x, "stargazers_count"),
        openIssues: optNum(x, "open_issues_count"),
        topics: arr(at(x, "topics") ?? [], "topics").filter(
          (t) => typeof t === "string",
        ),
        pushedAt: optStr(x, "pushed_at"),
        url: str(x, "html_url"),
        merge: {
          mergeCommit: at(x, "allow_merge_commit") !== false,
          squash: at(x, "allow_squash_merge") !== false,
          rebase: at(x, "allow_rebase_merge") !== false,
          autoMerge: at(x, "allow_auto_merge") === true,
          deleteBranchOnMerge: at(x, "delete_branch_on_merge") === true,
          updateBranch: at(x, "allow_update_branch") === true,
        },
      };
    },
  }),
});

export const releaseOps = (gh: GitHub) => ({
  list: op({
    description:
      "Releases, newest first, drafts included when the token can see them. Replaces `gh release list`.",
    input: s.object({ repo: repoField, limit: limitField(20) }),
    annotations: reads,
    run: async ({ repo, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 20;
      const raw = await gh.list(`repos/${r.full}/releases`, max + 1);
      return { repo: r.full, items: raw.slice(0, max).map(release), truncated: raw.length > max };
    },
  }),
  view: op({
    description:
      "One release by tag (latest when omitted), drafts included, with its id, notes and assets (with ids). Replaces `gh release view`.",
    input: s.object({ repo: repoField, tag: s.optional(s.string()) }),
    annotations: reads,
    run: async ({ repo, tag }) => {
      const r = await gh.repo(repo);
      const x =
        tag === undefined
          ? await gh.rest("GET", `repos/${r.full}/releases/latest`)
          : await findRelease(gh, r.full, tag);
      return {
        repo: r.full,
        ...release(x),
        body: optStr(x, "body") ?? "",
        id: num(x, "id"),
        assets: arr(at(x, "assets") ?? [], "assets").map((a) => ({
          id: num(a, "id"),
          name: str(a, "name"),
          size: num(a, "size"),
          downloads: num(a, "download_count"),
          url: str(a, "browser_download_url"),
        })),
      };
    },
  }),
});
