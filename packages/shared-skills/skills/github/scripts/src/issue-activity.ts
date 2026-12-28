// Reactions and the timeline of an issue or PR (P1 item 15 of #16013).
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { limitField, numberField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optNum, optStr, str } from "./read.ts";

const target = (full: string, number: number | undefined, commentId: number | undefined) => {
  if (commentId !== undefined) return `repos/${full}/issues/comments/${commentId}/reactions`;
  if (number !== undefined) return `repos/${full}/issues/${number}/reactions`;
  throw new SurfaceError("usage", "pass number (the issue or PR) or commentId", "one of the two names what to react to");
};

const CONTENT = ["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"] as const;

export const issueActivityOps = (gh: GitHub) => ({
  react: op({
    description:
      "Add a reaction to an issue or PR, or to one of its comments (commentId). Returns the reaction id; adding the same reaction twice returns the existing one. Replaces `gh api .../reactions`.",
    input: s.object({
      repo: repoField,
      number: s.optional(numberField),
      commentId: s.optional(s.integer({ description: "Conversation comment id instead of the issue itself." })),
      content: s.enum(CONTENT),
    }),
    annotations: writes,
    run: async ({ repo, number, commentId, content }) => {
      const r = await gh.repo(repo);
      const path = target(r.full, number, commentId);
      const x = await gh.rest("POST", path, { body: { content } });
      return { repo: r.full, id: num(x, "id"), content: str(x, "content") };
    },
  }),
  reactions: op({
    description: "Reactions on an issue or PR (or one comment with commentId), with who reacted.",
    input: s.object({
      repo: repoField,
      number: s.optional(numberField),
      commentId: s.optional(s.integer()),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, number, commentId, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const path = target(r.full, number, commentId);
      const raw = await gh.list(path, max + 1);
      return {
        repo: r.full,
        items: raw.slice(0, max).map((x) => ({ id: num(x, "id"), content: str(x, "content"), user: optStr(x, "user", "login") })),
        truncated: raw.length > max,
      };
    },
  }),
  timeline: op({
    description:
      "The timeline of an issue or PR in order: each event with its type (labeled, assigned, cross-referenced, committed, reviewed, merged, closed ...), actor, time and the label, assignee, commit or source it names. Replaces `gh api .../issues/{n}/timeline`.",
    input: s.object({ repo: repoField, number: numberField, limit: limitField(300) }),
    annotations: reads,
    run: async ({ repo, number, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 300;
      const raw = await gh.list(`repos/${r.full}/issues/${number}/timeline`, max + 1);
      return {
        repo: r.full,
        number,
        items: raw.slice(0, max).map((e) => ({
          event: optStr(e, "event") ?? "unknown",
          actor: optStr(e, "actor", "login") ?? optStr(e, "user", "login") ?? optStr(e, "author", "name"),
          at: optStr(e, "created_at") ?? optStr(e, "submitted_at") ?? optStr(e, "committer", "date"),
          label: optStr(e, "label", "name"),
          assignee: optStr(e, "assignee", "login"),
          commit: optStr(e, "commit_id") ?? optStr(e, "sha"),
          source: optNum(e, "source", "issue", "number"),
          state: optStr(e, "state"),
        })),
        truncated: raw.length > max,
      };
    },
  }),
});
