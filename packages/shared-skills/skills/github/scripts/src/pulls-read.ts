import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { fetchChecks } from "./checks.ts";
import { pullListOp } from "./pr-list.ts";
import { pullViewOp } from "./pr-view.ts";
import { enc, limitField, numberField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optStr, str } from "./read.ts";

export const pullReadOps = (gh: GitHub) => ({
  view: pullViewOp(gh),
  list: pullListOp(gh),
  checks: op({
    description:
      "Checks on a PR's head commit: each check run and commit status with bucket pass|fail|pending|skipping|cancel, required flag and Actions run id, plus counts. Replaces `gh pr checks`; on the CLI, like gh, the exit status is 1 when a returned check failed or was cancelled, 8 when one is pending, else 0.",
    input: s.object({
      repo: repoField,
      number: numberField,
      only: s.optional(
        s.array(s.enum(["pass", "fail", "pending", "skipping", "cancel"]), {
          description: "Return only checks in these buckets.",
        }),
      ),
      requiredOnly: s.optional(s.boolean()),
    }),
    annotations: reads,
    run: async ({ repo, number, only, requiredOnly }) => {
      const r = await gh.repo(repo);
      const all = await fetchChecks(gh, r, number);
      const checks = all.checks.filter(
        (c) =>
          (only === undefined || only.includes(c.bucket)) &&
          (requiredOnly !== true || c.required),
      );
      return { repo: r.full, number, ...all, checks };
    },
    exitStatus: ({ checks }) =>
      checks.some((c) => c.bucket === "fail" || c.bucket === "cancel")
        ? 1
        : checks.some((c) => c.bucket === "pending")
          ? 8
          : 0,
  }),
  diff: op({
    description:
      "Unified diff of a PR, cut at maxBytes on a file boundary (whole files only; files lists the ones left out). Use `files` first when you only need the changed paths; a diff too large for GitHub to render is kind too_large, read it per file with pr.files({ patch: true }). Replaces `gh pr diff`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      maxBytes: s.optional(s.integer({ description: "Default 200000." })),
    }),
    annotations: reads,
    run: async ({ repo, number, maxBytes }) => {
      const r = await gh.repo(repo);
      const diff = await gh
        .text(`repos/${r.full}/pulls/${number}`, "application/vnd.github.diff")
        .catch((error: unknown) => {
          if (error instanceof SurfaceError && / 406: /.test(error.message))
            throw new SurfaceError(
              "too_large",
              error.message,
              "read the changes per file with pr.files({ number, patch: true })",
            );
          throw error;
        });
      const cap = maxBytes ?? 200_000;
      const sections = diff.split(/(?=^diff --git )/m);
      const kept: string[] = [];
      let used = 0;
      for (const section of sections) {
        const size = Buffer.byteLength(section);
        if (used + size > cap) break;
        kept.push(section);
        used += size;
      }
      const omitted = sections
        .slice(kept.length)
        .map((sec) => /^diff --git a\/(.+?) b\//.exec(sec)?.[1] ?? "")
        .filter((name) => name !== "");
      return {
        repo: r.full,
        number,
        bytes: Buffer.byteLength(diff),
        truncated: omitted.length > 0,
        omitted,
        diff: kept.join(""),
      };
    },
  }),
  files: op({
    description:
      "Changed files of a PR with status and line counts; patches only when asked. Replaces `gh pr diff --name-only` / `gh pr view --json files`.",
    input: s.object({
      repo: repoField,
      number: numberField,
      patch: s.optional(s.boolean()),
      limit: limitField(300),
    }),
    annotations: reads,
    run: async ({ repo, number, patch, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 300;
      const raw = await gh.list(
        `repos/${r.full}/pulls/${number}/files`,
        max + 1,
      );
      return {
        repo: r.full,
        number,
        truncated: raw.length > max,
        items: raw.slice(0, max).map((f) => ({
          path: str(f, "filename"),
          status: str(f, "status"),
          additions: num(f, "additions"),
          deletions: num(f, "deletions"),
          previousPath: optStr(f, "previous_filename"),
          ...(patch === true ? { patch: optStr(f, "patch") } : {}),
        })),
      };
    },
  }),
});

export const pullNodeId = async (
  gh: GitHub,
  full: string,
  number: number,
): Promise<{ id: string; head: string; headRepo: string | null }> => {
  const p = await gh.rest("GET", `repos/${full}/pulls/${enc(String(number))}`);
  return {
    id: str(p, "node_id"),
    head: str(p, "head", "ref"),
    headRepo: optStr(p, "head", "repo", "full_name"),
  };
};
