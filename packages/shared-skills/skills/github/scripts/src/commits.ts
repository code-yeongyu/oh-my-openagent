// Reads by commit or ref, not by PR: one commit with its files, a commit list, the combined commit status, check runs
// and a check run's annotations. Replaces the `gh api repos/{o}/{r}/commits/...` and `check-runs/...` calls.
import { op, s } from "../vendor/surface/index.ts";
import { enc, limitField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, num, optNum, optStr, str } from "./read.ts";

const refField = s.string({
  description: "Commit SHA, branch or tag.",
});

const commitItem = (c: unknown) => ({
  sha: str(c, "sha"),
  subject: str(c, "commit", "message").split("\n", 1)[0] ?? "",
  message: str(c, "commit", "message"),
  author: optStr(c, "author", "login") ?? optStr(c, "commit", "author", "name"),
  authoredAt: optStr(c, "commit", "author", "date"),
  committer:
    optStr(c, "committer", "login") ?? optStr(c, "commit", "committer", "name"),
  committedAt: optStr(c, "commit", "committer", "date"),
  parents: arr(at(c, "parents") ?? [], "parents").map((p) => str(p, "sha")),
  url: str(c, "html_url"),
});

const checkRun = (c: unknown) => ({
  id: num(c, "id"),
  name: str(c, "name"),
  status: str(c, "status"),
  conclusion: optStr(c, "conclusion"),
  app: optStr(c, "app", "slug"),
  startedAt: optStr(c, "started_at"),
  completedAt: optStr(c, "completed_at"),
  url: optStr(c, "html_url") ?? optStr(c, "details_url"),
  output: {
    title: optStr(c, "output", "title"),
    summary: optStr(c, "output", "summary"),
    annotations: optNum(c, "output", "annotations_count") ?? 0,
  },
});

export const commitOps = (gh: GitHub) => ({
  view: op({
    description:
      "One commit: message, author, committer, parents, stats and the changed files (with patches when patch is true). Replaces `gh api repos/{o}/{r}/commits/{ref}`.",
    input: s.object({
      repo: repoField,
      ref: refField,
      patch: s.optional(
        s.boolean({ description: "Include each file's patch (default false)." }),
      ),
    }),
    annotations: reads,
    run: async ({ repo, ref, patch }) => {
      const r = await gh.repo(repo);
      const c = await gh.rest("GET", `repos/${r.full}/commits/${enc(ref)}`);
      return {
        repo: r.full,
        ...commitItem(c),
        stats: {
          additions: optNum(c, "stats", "additions") ?? 0,
          deletions: optNum(c, "stats", "deletions") ?? 0,
          total: optNum(c, "stats", "total") ?? 0,
        },
        files: arr(at(c, "files") ?? [], "files").map((f) => ({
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
  list: op({
    description:
      "Commits reachable from a ref (default branch when omitted), newest first, optionally only those touching a path or by an author, within since/until. truncated says the limit cut the list. Replaces `gh api repos/{o}/{r}/commits`.",
    input: s.object({
      repo: repoField,
      ref: s.optional(refField),
      path: s.optional(s.string({ description: "Only commits touching this path." })),
      author: s.optional(s.string({ description: "Login or email." })),
      since: s.optional(s.string({ description: "ISO 8601 timestamp." })),
      until: s.optional(s.string({ description: "ISO 8601 timestamp." })),
      limit: limitField(30),
    }),
    annotations: reads,
    run: async ({ repo, ref, path, author, since, until, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 30;
      const raw = await gh.list(`repos/${r.full}/commits`, max + 1, {
        query: { sha: ref, path, author, since, until },
      });
      return {
        repo: r.full,
        items: raw.slice(0, max).map(commitItem),
        truncated: raw.length > max,
      };
    },
  }),
  status: op({
    description:
      "The combined commit status of a ref (statuses posted by bots and CI that are not check runs): state success | failure | pending, and each context. Check runs are commit.checks. Replaces `gh api repos/{o}/{r}/commits/{ref}/status`.",
    input: s.object({ repo: repoField, ref: refField }),
    annotations: reads,
    run: async ({ repo, ref }) => {
      const r = await gh.repo(repo);
      const res = await gh.rest(
        "GET",
        `repos/${r.full}/commits/${enc(ref)}/status`,
        { query: { per_page: 100 } },
      );
      return {
        repo: r.full,
        sha: str(res, "sha"),
        state: str(res, "state"),
        total: num(res, "total_count"),
        statuses: arr(at(res, "statuses"), "statuses").map((x) => ({
          context: str(x, "context"),
          state: str(x, "state"),
          description: optStr(x, "description"),
          url: optStr(x, "target_url"),
          updatedAt: optStr(x, "updated_at"),
        })),
      };
    },
  }),
  checks: op({
    description:
      "Check runs on a ref (not only a PR head): id, status, conclusion, app, output title and summary, and the annotation count; by default the latest run of each check. Then check.annotations({ checkRunId }) for the failure lines. Replaces `gh api repos/{o}/{r}/commits/{ref}/check-runs`.",
    input: s.object({
      repo: repoField,
      ref: refField,
      name: s.optional(s.string({ description: "Only check runs with this name." })),
      all: s.optional(
        s.boolean({
          description: "Every run, not only the latest of each check (default false).",
        }),
      ),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, ref, name, all, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(
        `repos/${r.full}/commits/${enc(ref)}/check-runs`,
        max + 1,
        {
          query: { check_name: name, filter: all === true ? "all" : "latest" },
          key: "check_runs",
        },
      );
      return {
        repo: r.full,
        ref,
        items: raw.slice(0, max).map(checkRun),
        truncated: raw.length > max,
      };
    },
  }),
});

export const checkOps = (gh: GitHub) => ({
  annotations: op({
    description:
      "A check run's annotations: path, line range, level (failure | warning | notice), title and message; where a failing test or lint error is located. Take checkRunId from commit.checks. Replaces `gh api repos/{o}/{r}/check-runs/{id}/annotations`.",
    input: s.object({
      repo: repoField,
      checkRunId: s.integer({ description: "Check run id." }),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, checkRunId, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(
        `repos/${r.full}/check-runs/${checkRunId}/annotations`,
        max + 1,
      );
      return {
        repo: r.full,
        checkRunId,
        items: raw.slice(0, max).map((a) => ({
          path: str(a, "path"),
          startLine: optNum(a, "start_line"),
          endLine: optNum(a, "end_line"),
          level: str(a, "annotation_level"),
          title: optStr(a, "title"),
          message: str(a, "message"),
          details: optStr(a, "raw_details"),
        })),
        truncated: raw.length > max,
      };
    },
  }),
});
