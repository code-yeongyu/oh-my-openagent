import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, irreversible, numberField, repoField } from "./fields.ts";
import type { GitHub, Repo } from "./http.ts";
import { enforceGuard } from "./merge-guard.ts";
import { pullNodeId } from "./pulls-read.ts";
import { at, optStr, str } from "./read.ts";

const METHOD = { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" } as const;
type Method = keyof typeof METHOD;
const SETTING: Record<Method, string> = {
  merge: "allow_merge_commit",
  squash: "allow_squash_merge",
  rebase: "allow_rebase_merge",
};

/** GitHub matches a head SHA only in full; an abbreviation reads as "head moved" on REST and as a type error on GraphQL. */
export const requireFullSha = (field: string, sha: string | undefined) => {
  if (sha !== undefined && !/^[0-9a-f]{40}$/i.test(sha))
    throw new SurfaceError(
      "usage",
      `${field} must be the full 40-character commit SHA, got "${sha}"`,
      "take headSha from pr view, or `git rev-parse HEAD` after your own push",
    );
};

export const deleteHead = async (
  gh: GitHub,
  r: Repo,
  head: string,
  headRepo: string | null,
): Promise<boolean> => {
  if (headRepo !== r.full) return false;
  await gh.rest(
    "DELETE",
    `repos/${r.full}/git/refs/heads/${head.split("/").map(enc).join("/")}`,
  );
  return true;
};

/** After a merge has landed nothing may throw: a branch already gone (auto-delete) counts as deleted. */
const deleteAfterMerge = async (
  gh: GitHub,
  r: Repo,
  pr: { readonly head: string; readonly headRepo: string | null },
) => {
  try {
    return { branchDeleted: await deleteHead(gh, r, pr.head, pr.headRepo) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const gone =
      error instanceof SurfaceError &&
      (error.kind === "not_found" ||
        /reference does not exist/i.test(error.message));
    return gone
      ? { branchDeleted: true }
      : { branchDeleted: false, branchDeleteError: message };
  }
};

const allowedMethods = async (gh: GitHub, r: Repo): Promise<Method[]> => {
  const settings = await gh.rest("GET", `repos/${r.full}`);
  return (Object.keys(METHOD) as Method[]).filter(
    (m) => at(settings, SETTING[m]) !== false,
  );
};

const enableAuto = async (
  gh: GitHub,
  id: string,
  how: Method,
  headSha: string | undefined,
  subject: string | undefined,
  body: string | undefined,
): Promise<"enabled" | "clean"> => {
  try {
    await gh.graphql(
      "mutation($id:ID!,$m:PullRequestMergeMethod!,$oid:GitObjectID,$h:String,$b:String){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$m,expectedHeadOid:$oid,commitHeadline:$h,commitBody:$b}){clientMutationId}}",
      {
        id,
        m: METHOD[how],
        oid: headSha ?? null,
        h: subject ?? null,
        b: body ?? null,
      },
    );
    return "enabled";
  } catch (error) {
    if (!(error instanceof SurfaceError)) throw error;
    // GitHub refuses auto-merge on a PR that can merge right now; the caller wants it merged, so merge it.
    if (/clean status/i.test(error.message)) return "clean";
    if (/auto.?merge is not allowed|not allowed for this repository/i.test(error.message))
      throw new SurfaceError(
        "forbidden",
        error.message,
        "auto-merge is off for this repository: enable it with repo.edit({ allowAutoMerge: true }), or merge now without auto",
      );
    throw error;
  }
};

export const mergeOp = (gh: GitHub) =>
  op({
    description:
      "Merge a PR now, or enable auto-merge. Pass matchHeadSha (the full SHA) so the merge refuses if the head moved since you verified it (kind conflict). Without method, the first method the repository allows (merge, squash, rebase). Before any merge or auto-merge the merge guard runs (see pr.guard): a frozen repository or a red default branch refuses with kind forbidden unless overrideGuard gives a reason, which is posted on the PR with your login. Calls the merge endpoint directly, so the token's own bypass rights apply: this is `gh pr merge --admin` as well as `gh pr merge --match-head-commit`. With auto, a PR that can already merge is merged now; deleteBranch does not apply to auto-merge (the repository's delete-branch-on-merge setting decides). Once merged it never throws: a failed branch delete comes back as branchDeleteError.",
    input: s.object({
      repo: repoField,
      number: numberField,
      method: s.optional(
        s.enum(["merge", "squash", "rebase"], {
          description:
            "Default: the first the repository allows of merge, squash, rebase.",
        }),
      ),
      matchHeadSha: s.optional(
        s.string({
          description:
            "Expected head commit SHA, all 40 characters; strongly recommended.",
        }),
      ),
      subject: s.optional(s.string()),
      body: s.optional(s.string()),
      auto: s.optional(
        s.boolean({ description: "Enable auto-merge instead of merging now." }),
      ),
      deleteBranch: s.optional(
        s.boolean({
          description:
            "Delete the head branch after a merge (same-repo heads only).",
        }),
      ),
      overrideGuard: s.optional(
        s.string({
          description:
            "Merge although the merge guard refuses; the reason is recorded on the PR with your login. Only when you are authorized to override a freeze or a red default branch.",
        }),
      ),
    }),
    annotations: irreversible,
    run: async ({
      repo,
      number,
      method,
      matchHeadSha,
      subject,
      body,
      auto,
      deleteBranch,
      overrideGuard,
    }) => {
      requireFullSha("matchHeadSha", matchHeadSha);
      const r = await gh.repo(repo);
      const guard = await enforceGuard(gh, r.full, number, matchHeadSha, overrideGuard);
      const allowed = method === undefined ? await allowedMethods(gh, r) : [];
      const how: Method = method ?? allowed[0] ?? "merge";
      const pr =
        deleteBranch === true || auto === true
          ? await pullNodeId(gh, r.full, number)
          : undefined;
      let note: string | undefined;
      if (auto === true && pr !== undefined) {
        const outcome = await enableAuto(gh, pr.id, how, matchHeadSha, subject, body);
        if (outcome === "enabled")
          return {
            repo: r.full,
            number,
            merged: false,
            autoMerge: true,
            method: how,
            sha: null,
            branchDeleted: false,
            guard,
            ...(deleteBranch === true
              ? { note: "deleteBranch does not apply to auto-merge; the repository's delete-branch-on-merge setting decides" }
              : {}),
          };
        note = "the PR could already merge, so it was merged now instead of enabling auto-merge";
      }
      const res = await gh
        .rest("PUT", `repos/${r.full}/pulls/${number}/merge`, {
          body: {
            merge_method: how,
            ...(matchHeadSha === undefined ? {} : { sha: matchHeadSha }),
            ...(subject === undefined ? {} : { commit_title: subject }),
            ...(body === undefined ? {} : { commit_message: body }),
          },
        })
        .catch(async (error: unknown) => {
          if (
            error instanceof SurfaceError &&
            error.kind === "conflict" &&
            /not allowed/i.test(error.message)
          ) {
            const can = method === undefined ? allowed : await allowedMethods(gh, r);
            throw new SurfaceError(
              "conflict",
              error.message,
              `this repository allows: ${can.join(", ") || "no method this token can see"}; pass one as method`,
            );
          }
          throw error;
        });
      if (at(res, "merged") !== true)
        throw new SurfaceError(
          "conflict",
          optStr(res, "message") ?? "not merged",
          "read `pr view` mergeState and checks",
        );
      const deleted =
        deleteBranch === true && pr !== undefined
          ? await deleteAfterMerge(gh, r, pr)
          : { branchDeleted: false };
      return {
        repo: r.full,
        number,
        merged: true,
        autoMerge: false,
        method: how,
        sha: str(res, "sha"),
        ...deleted,
        guard,
        ...(note === undefined ? {} : { note }),
      };
    },
  });
