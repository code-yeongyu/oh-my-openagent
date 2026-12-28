// Writing repository files through the API, no checkout: one file (create or update, with the blob SHA as a guard),
// delete a file, or several changes as one commit on a branch (P1 item 8 of #16013).
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, irreversible, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { optStr, str } from "./read.ts";

const contents = (full: string, path: string) => `repos/${full}/contents/${path.split("/").map(enc).join("/")}`;

export const fileWriteOps = (gh: GitHub) => ({
  putFile: op({
    description:
      "Create or update one file on a branch as a commit. To update, pass the file's current blob sha (from repo.readFile) so a file changed since you read it is refused (kind conflict). Replaces `gh api -X PUT .../contents/{path}`.",
    input: s.object({
      repo: repoField,
      path: s.string(),
      content: s.string({ description: "The new file content (text)." }),
      message: s.string({ description: "Commit message." }),
      branch: s.optional(s.string({ description: "Default branch when omitted." })),
      sha: s.optional(s.string({ description: "Current blob SHA; required to update an existing file." })),
    }),
    annotations: writes,
    run: async ({ repo, path, content, message, branch, sha }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("PUT", contents(r.full, path), {
        body: { message, content: Buffer.from(content).toString("base64"), ...(branch === undefined ? {} : { branch }), ...(sha === undefined ? {} : { sha }) },
      });
      return { repo: r.full, path, blobSha: str(res, "content", "sha"), commit: str(res, "commit", "sha"), url: optStr(res, "commit", "html_url") };
    },
  }),
  deleteFile: op({
    description: "Delete one file on a branch as a commit; sha is its current blob SHA (from repo.readFile). Replaces `gh api -X DELETE .../contents/{path}`.",
    input: s.object({ repo: repoField, path: s.string(), sha: s.string(), message: s.string(), branch: s.optional(s.string()) }),
    annotations: irreversible,
    run: async ({ repo, path, sha, message, branch }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest("DELETE", contents(r.full, path), { body: { message, sha, ...(branch === undefined ? {} : { branch }) } });
      return { repo: r.full, path, deleted: true, commit: str(res, "commit", "sha") };
    },
  }),
  commitFiles: op({
    description:
      "Commit several file additions, changes and deletions to a branch as one commit (a signed, verified commit by the token's identity). expectedHeadSha (the branch's current head, all 40 characters) refuses the commit if the branch moved. Replaces a clone, edit, commit and push for small changes, and `gh api graphql createCommitOnBranch`.",
    input: s.object({
      repo: repoField,
      branch: s.string(),
      expectedHeadSha: s.string({ description: "The branch's current head commit SHA." }),
      message: s.string(),
      body: s.optional(s.string({ description: "Commit message body." })),
      files: s.optional(s.array(s.object({ path: s.string(), content: s.string() }), { description: "Files to add or replace (text)." })),
      deletions: s.optional(s.array(s.string(), { description: "Paths to delete." })),
    }),
    annotations: writes,
    run: async ({ repo, branch, expectedHeadSha, message, body, files, deletions }) => {
      if (!/^[0-9a-f]{40}$/i.test(expectedHeadSha))
        throw new SurfaceError("usage", "expectedHeadSha must be the full 40-character SHA", "read it with branch.view");
      if ((files ?? []).length === 0 && (deletions ?? []).length === 0)
        throw new SurfaceError("usage", "nothing to commit", "pass files or deletions");
      const r = await gh.repo(repo);
      const data = await gh.graphql(
        "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url}}}",
        {
          input: {
            branch: { repositoryNameWithOwner: r.full, branchName: branch },
            expectedHeadOid: expectedHeadSha,
            message: { headline: message, ...(body === undefined ? {} : { body }) },
            fileChanges: {
              additions: (files ?? []).map((f) => ({ path: f.path, contents: Buffer.from(f.content).toString("base64") })),
              deletions: (deletions ?? []).map((path) => ({ path })),
            },
          },
        },
      );
      return { repo: r.full, branch, commit: str(data, "createCommitOnBranch", "commit", "oid"), url: optStr(data, "createCommitOnBranch", "commit", "url") };
    },
  }),
});
