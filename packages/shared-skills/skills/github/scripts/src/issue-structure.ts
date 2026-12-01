// Sub-issues, the parent issue, and milestones (P1 item 10 of #16013).
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { irreversible, limitField, numberField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optNum, optStr, str } from "./read.ts";

const brief = (i: unknown) => ({ number: num(i, "number"), title: str(i, "title"), state: str(i, "state"), url: str(i, "html_url") });
const issueId = async (gh: GitHub, full: string, number: number) => num(await gh.rest("GET", `repos/${full}/issues/${number}`), "id");

export const subIssueOps = (gh: GitHub) => ({
  subIssues: op({
    description: "Sub-issues of an issue, in their order. Replaces `gh api .../issues/{n}/sub_issues`.",
    input: s.object({ repo: repoField, number: numberField, limit: limitField(100) }),
    annotations: reads,
    run: async ({ repo, number, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(`repos/${r.full}/issues/${number}/sub_issues`, max + 1);
      return { repo: r.full, number, items: raw.slice(0, max).map(brief), truncated: raw.length > max };
    },
  }),
  parent: op({
    description: "The parent issue of a sub-issue, or null.",
    input: s.object({ repo: repoField, number: numberField }),
    annotations: reads,
    run: async ({ repo, number }) => {
      const r = await gh.repo(repo);
      const p = await gh.rest("GET", `repos/${r.full}/issues/${number}/parent`).catch((e: unknown) => {
        if (e instanceof SurfaceError && e.kind === "not_found") return null;
        throw e;
      });
      return { repo: r.full, number, parent: p === null ? null : brief(p) };
    },
  }),
  addSubIssue: op({
    description: "Make issue child a sub-issue of number (same repository), or with remove detach it.",
    input: s.object({ repo: repoField, number: numberField, child: s.integer(), remove: s.optional(s.boolean()) }),
    annotations: writes,
    run: async ({ repo, number, child, remove }) => {
      const r = await gh.repo(repo);
      const id = await issueId(gh, r.full, child);
      if (remove === true) await gh.rest("DELETE", `repos/${r.full}/issues/${number}/sub_issue`, { body: { sub_issue_id: id } });
      else await gh.rest("POST", `repos/${r.full}/issues/${number}/sub_issues`, { body: { sub_issue_id: id } });
      return { repo: r.full, parent: number, child, attached: remove !== true };
    },
  }),
});

const milestone = (m: unknown) => ({
  number: num(m, "number"),
  title: str(m, "title"),
  state: str(m, "state"),
  open: optNum(m, "open_issues") ?? 0,
  closed: optNum(m, "closed_issues") ?? 0,
  dueOn: optStr(m, "due_on"),
  description: optStr(m, "description"),
  url: str(m, "html_url"),
});

export const milestoneOps = (gh: GitHub) => ({
  list: op({
    description: "Milestones with open and closed issue counts and due dates. Replaces `gh api .../milestones`.",
    input: s.object({ repo: repoField, state: s.optional(s.enum(["open", "closed", "all"])) }),
    annotations: reads,
    run: async ({ repo, state }) => {
      const r = await gh.repo(repo);
      const max = 300;
      const raw = await gh.list(`repos/${r.full}/milestones`, max + 1, { query: { state: state ?? "open" } });
      return { repo: r.full, items: raw.slice(0, max).map(milestone), truncated: raw.length > max };
    },
  }),
  create: op({
    description: "Create a milestone.",
    input: s.object({ repo: repoField, title: s.string(), description: s.optional(s.string()), dueOn: s.optional(s.string({ description: "ISO 8601 date." })) }),
    annotations: writes,
    run: async ({ repo, title, description, dueOn }) => {
      const r = await gh.repo(repo);
      return milestone(await gh.rest("POST", `repos/${r.full}/milestones`, { body: { title, ...(description === undefined ? {} : { description }), ...(dueOn === undefined ? {} : { due_on: dueOn }) } }));
    },
  }),
  edit: op({
    description: "Change a milestone's title, description, due date or state (closed closes it).",
    input: s.object({ repo: repoField, number: s.integer(), title: s.optional(s.string()), description: s.optional(s.string()), dueOn: s.optional(s.string()), state: s.optional(s.enum(["open", "closed"])) }),
    annotations: writes,
    run: async ({ repo, number, title, description, dueOn, state }) => {
      const r = await gh.repo(repo);
      const body = Object.fromEntries(Object.entries({ title, description, due_on: dueOn, state }).filter(([, v]) => v !== undefined));
      return milestone(await gh.rest("PATCH", `repos/${r.full}/milestones/${number}`, { body }));
    },
  }),
  delete: op({
    description: "Delete a milestone; its issues keep existing without it.",
    input: s.object({ repo: repoField, number: s.integer() }),
    annotations: irreversible,
    run: async ({ repo, number }) => {
      const r = await gh.repo(repo);
      await gh.rest("DELETE", `repos/${r.full}/milestones/${number}`);
      return { repo: r.full, number, deleted: true };
    },
  }),
});

