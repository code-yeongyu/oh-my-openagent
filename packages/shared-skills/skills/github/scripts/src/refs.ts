// Branches, tags and comparing two refs: the git refs agents reach today through `gh api .../branches`,
// `.../git/refs`, `.../tags` and `.../compare/{base}...{head}`.
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, irreversible, limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub, Repo } from "./http.ts";
import { arr, at, bool, num, optNum, optStr, str } from "./read.ts";

const refPath = (name: string) => name.split("/").map(enc).join("/");
/** A ref name or SHA as GitHub's `refs/...` starting point: a full SHA as is, anything else resolved to its commit. */
const commitOf = async (gh: GitHub, r: Repo, from: string) =>
  /^[0-9a-f]{40}$/i.test(from) ? from : str(await gh.rest("GET", `repos/${r.full}/commits/${enc(from)}`), "sha");

const confirmField = s.optional(
  s.string({ description: "Must equal the branch or tag name; deleting cannot be undone." }),
);

const refOps = (gh: GitHub, kind: "branch" | "tag") => {
  const prefix = kind === "branch" ? "heads" : "tags";
  return {
    create: op({
      description: `Create a ${kind} at a commit, branch or tag (default: the default branch). Replaces \`gh api -X POST .../git/refs\`.`,
      input: s.object({
        repo: repoField,
        name: s.string({ description: `New ${kind} name.` }),
        from: s.optional(s.string({ description: "Commit SHA, branch or tag to start from." })),
      }),
      annotations: writes,
      run: async ({ repo, name, from }) => {
        const r = await gh.repo(repo);
        const start = from ?? str(await gh.rest("GET", `repos/${r.full}`), "default_branch");
        const sha = await commitOf(gh, r, start);
        await gh.rest("POST", `repos/${r.full}/git/refs`, { body: { ref: `refs/${prefix}/${name}`, sha } });
        return { repo: r.full, name, sha };
      },
    }),
    delete: op({
      description: `Delete a ${kind}; confirm must repeat its name. Replaces \`gh api -X DELETE .../git/refs/${prefix}/{name}\`.`,
      input: s.object({ repo: repoField, name: s.string(), confirm: confirmField }),
      annotations: irreversible,
      run: async ({ repo, name, confirm }) => {
        if (confirm !== name)
          throw new SurfaceError("usage", `deleting ${kind} ${name} needs confirm: "${name}"`, "repeat the name to confirm");
        const r = await gh.repo(repo);
        await gh.rest("DELETE", `repos/${r.full}/git/refs/${prefix}/${refPath(name)}`);
        return { repo: r.full, name, deleted: true };
      },
    }),
  };
};

export const branchOps = (gh: GitHub) => ({
  list: op({
    description:
      "Branches with their head SHA and protection flag; prefix keeps only names starting with it (through matching refs). truncated says the limit cut the list. Replaces `gh api .../branches` and `.../git/matching-refs/heads/...`.",
    input: s.object({
      repo: repoField,
      prefix: s.optional(s.string({ description: "Only branches whose name starts with this." })),
      protected: s.optional(s.boolean({ description: "Only protected (true) or unprotected (false) branches." })),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, prefix, protected: guarded, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw =
        prefix === undefined
          ? (
              await gh.list(`repos/${r.full}/branches`, max + 1, {
                query: { protected: guarded === undefined ? undefined : String(guarded) },
              })
            ).map((b) => ({ name: str(b, "name"), sha: str(b, "commit", "sha"), protected: bool(b, "protected") }))
          : (await gh.list(`repos/${r.full}/git/matching-refs/heads/${refPath(prefix)}`, max + 1)).map((ref) => ({
              name: str(ref, "ref").replace(/^refs\/heads\//, ""),
              sha: str(ref, "object", "sha"),
              protected: null,
            }));
      return { repo: r.full, items: raw.slice(0, max), truncated: raw.length > max };
    },
  }),
  view: op({
    description: "One branch: head commit, protection flag and required status checks. Replaces `gh api .../branches/{name}`.",
    input: s.object({ repo: repoField, name: s.string() }),
    annotations: reads,
    run: async ({ repo, name }) => {
      const r = await gh.repo(repo);
      const b = await gh.rest("GET", `repos/${r.full}/branches/${refPath(name)}`);
      return {
        repo: r.full,
        name: str(b, "name"),
        sha: str(b, "commit", "sha"),
        subject: (optStr(b, "commit", "commit", "message") ?? "").split("\n", 1)[0] ?? "",
        committedAt: optStr(b, "commit", "commit", "committer", "date"),
        protected: bool(b, "protected"),
        requiredChecks: arr(at(b, "protection", "required_status_checks", "contexts") ?? [], "contexts").filter(
          (c): c is string => typeof c === "string",
        ),
      };
    },
  }),
  ...refOps(gh, "branch"),
});

export const tagOps = (gh: GitHub) => ({
  list: op({
    description:
      "Tags with the commit each points to, newest created first as GitHub orders them; prefix keeps only names starting with it. Replaces `gh api .../tags` and `.../git/matching-refs/tags/...`.",
    input: s.object({ repo: repoField, prefix: s.optional(s.string()), limit: limitField(100) }),
    annotations: reads,
    run: async ({ repo, prefix, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw =
        prefix === undefined
          ? (await gh.list(`repos/${r.full}/tags`, max + 1)).map((t) => ({ name: str(t, "name"), sha: str(t, "commit", "sha") }))
          : (await gh.list(`repos/${r.full}/git/matching-refs/tags/${refPath(prefix)}`, max + 1)).map((ref) => ({
              name: str(ref, "ref").replace(/^refs\/tags\//, ""),
              sha: str(ref, "object", "sha"),
            }));
      return { repo: r.full, items: raw.slice(0, max), truncated: raw.length > max };
    },
  }),
  view: op({
    description:
      "One tag: the commit it points to, and for an annotated tag its message and tagger. Replaces `gh api .../git/ref/tags/{name}` plus `.../git/tags/{sha}`.",
    input: s.object({ repo: repoField, name: s.string() }),
    annotations: reads,
    run: async ({ repo, name }) => {
      const r = await gh.repo(repo);
      const ref = await gh.rest("GET", `repos/${r.full}/git/ref/tags/${refPath(name)}`);
      const object = str(ref, "object", "sha");
      if (str(ref, "object", "type") !== "tag") return { repo: r.full, name, sha: object, annotated: false };
      const tag = await gh.rest("GET", `repos/${r.full}/git/tags/${object}`);
      return {
        repo: r.full,
        name,
        sha: str(tag, "object", "sha"),
        annotated: true,
        message: optStr(tag, "message"),
        tagger: optStr(tag, "tagger", "name"),
        taggedAt: optStr(tag, "tagger", "date"),
      };
    },
  }),
  ...refOps(gh, "tag"),
});

export const compareOp = (gh: GitHub) =>
  op({
    description:
      "Compare two refs (branch, tag or SHA): status (ahead, behind, diverged, identical), ahead and behind counts, merge base, the commits in head not in base and the changed files. Replaces `gh api .../compare/{base}...{head}`.",
    input: s.object({
      repo: repoField,
      base: s.string(),
      head: s.string({ description: "Ref to compare; owner:branch for a fork." }),
      files: s.optional(s.boolean({ description: "Include changed files (default true)." })),
      limit: limitField(250),
    }),
    annotations: reads,
    run: async ({ repo, base, head, files, limit }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("GET", `repos/${r.full}/compare/${enc(base)}...${enc(head)}`, {
        query: { per_page: Math.min(limit ?? 250, 250) },
      });
      const commits = arr(at(res, "commits") ?? [], "commits");
      const changed = arr(at(res, "files") ?? [], "files");
      return {
        repo: r.full,
        base,
        head,
        status: str(res, "status"),
        ahead: num(res, "ahead_by"),
        behind: num(res, "behind_by"),
        mergeBase: optStr(res, "merge_base_commit", "sha"),
        totalCommits: optNum(res, "total_commits") ?? commits.length,
        commits: commits.map((c) => ({
          sha: str(c, "sha"),
          subject: str(c, "commit", "message").split("\n", 1)[0] ?? "",
          author: optStr(c, "author", "login") ?? optStr(c, "commit", "author", "name"),
        })),
        ...(files === false
          ? {}
          : {
              files: changed.map((f) => ({
                path: str(f, "filename"),
                status: str(f, "status"),
                additions: num(f, "additions"),
                deletions: num(f, "deletions"),
              })),
            }),
        truncated: (optNum(res, "total_commits") ?? commits.length) > commits.length,
      };
    },
  });

