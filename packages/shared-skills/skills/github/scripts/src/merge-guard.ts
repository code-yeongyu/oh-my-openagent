// The merge guard: before pr.merge calls the merge API, it refuses a merge onto a red default branch and a merge
// into a frozen repository. The freeze flag and the required-check list live in repository Actions variables so every
// lane on every machine reads the same state; a `merge-guard` commit status set server-side on the PR head is honored too.
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, numberField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, isObj, optStr, str } from "./read.ts";

export const FREEZE_VARIABLE = "MERGE_FREEZE";
export const CHECKS_VARIABLE = "MERGE_GUARD_CHECKS";
export const GUARD_CONTEXT = "merge-guard";

export type Freeze = {
  readonly allow: readonly number[];
  readonly owner: string | null;
  readonly reason: string | null;
  readonly expires: string | null;
};
type State = "success" | "failure" | "pending" | "cancelled" | "neutral";
type Signal = { readonly name: string; readonly state: State };

const readVariable = async (gh: GitHub, full: string, name: string) => {
  try {
    return str(await gh.rest("GET", `repos/${full}/actions/variables/${name}`), "value");
  } catch (error) {
    if (error instanceof SurfaceError && error.kind === "not_found") return undefined;
    throw error;
  }
};

/** An unreadable flag still means frozen: a typo in the JSON must never reopen the repository. */
export const parseFreeze = (raw: string | undefined, now: number): Freeze | null => {
  if (raw === undefined || raw.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { allow: [], owner: null, reason: `${FREEZE_VARIABLE} is not valid JSON, so it is read as a full freeze`, expires: null };
  }
  if (!isObj(value))
    return { allow: [], owner: null, reason: `${FREEZE_VARIABLE} is not a JSON object, so it is read as a full freeze`, expires: null };
  const expires = optStr(value, "expires");
  if (expires !== null && Date.parse(expires) <= now) return null;
  const allow = Array.isArray(value.allow)
    ? value.allow.filter((n): n is number => Number.isInteger(n))
    : [];
  return { allow, owner: optStr(value, "owner"), reason: optStr(value, "reason"), expires };
};

const runState = (status: string | null, conclusion: string | null): State => {
  if (status !== null && status !== "completed") return "pending";
  if (conclusion === "success") return "success";
  if (conclusion === "neutral" || conclusion === "skipped") return "neutral";
  if (conclusion === "cancelled") return "cancelled";
  return "failure";
};

const statusState = (state: string): State =>
  state === "success" ? "success" : state === "pending" ? "pending" : "failure";

/** Every check run, commit status and workflow run on a commit, the latest attempt of each name. */
const signals = async (gh: GitHub, full: string, sha: string): Promise<Signal[]> => {
  const [runs, combined, workflows] = await Promise.all([
    gh.list(`repos/${full}/commits/${sha}/check-runs`, 300, { key: "check_runs" }),
    gh.rest("GET", `repos/${full}/commits/${sha}/status`),
    gh.list(`repos/${full}/actions/runs`, 300, { key: "workflow_runs", query: { head_sha: sha } }),
  ]);
  const latestWorkflow = new Map<string, unknown>();
  for (const w of workflows) {
    const name = str(w, "name");
    const seen = latestWorkflow.get(name);
    if (seen === undefined || Number(at(w, "id")) > Number(at(seen, "id"))) latestWorkflow.set(name, w);
  }
  return [
    ...runs.map((c) => ({ name: str(c, "name"), state: runState(optStr(c, "status"), optStr(c, "conclusion")) })),
    ...arr(at(combined, "statuses") ?? [], "statuses")
      .map((st) => ({ name: str(st, "context"), state: statusState(str(st, "state")) }))
      .filter((st) => st.name !== GUARD_CONTEXT),
    ...[...latestWorkflow.values()].map((w) => ({
      name: str(w, "name"),
      state: runState(optStr(w, "status"), optStr(w, "conclusion")),
    })),
  ];
};

const listed = (configured: string | undefined) =>
  (configured ?? "").split(",").map((n) => n.trim()).filter((n) => n !== "");

/** Why the default branch is not green: every required check must be success; with none required, nothing may fail. */
export const redReasons = (required: readonly string[], seen: readonly Signal[]): string[] => {
  if (required.length === 0)
    return seen.filter((x) => x.state === "failure").map((x) => `${x.name} failed`);
  return required.flatMap((name) => {
    const mine = seen.filter((x) => x.name === name);
    if (mine.length === 0) return [`${name} has not reported`];
    const bad = mine.find((x) => x.state !== "success" && x.state !== "neutral");
    return bad === undefined ? [] : [`${name} is ${bad.state}`];
  });
};

export type Verdict = {
  readonly ok: boolean;
  readonly refusals: readonly string[];
  readonly defaultBranch: string;
  readonly defaultHead: string;
  readonly freeze: Freeze | null;
  readonly fixForward: boolean;
};

export const evaluateGuard = async (
  gh: GitHub,
  full: string,
  number: number,
  headSha: string | undefined,
): Promise<Verdict> => {
  const settings = await gh.rest("GET", `repos/${full}`);
  const defaultBranch = str(settings, "default_branch");
  const [freezeRaw, checksRaw, branch, prHead] = await Promise.all([
    readVariable(gh, full, FREEZE_VARIABLE),
    readVariable(gh, full, CHECKS_VARIABLE),
    gh.rest("GET", `repos/${full}/branches/${enc(defaultBranch)}`),
    headSha === undefined
      ? gh.rest("GET", `repos/${full}/pulls/${number}`).then((p) => str(p, "head", "sha"))
      : Promise.resolve(headSha),
  ]);
  const freeze = parseFreeze(freezeRaw, Date.now());
  const fixForward = freeze !== null && freeze.allow.includes(number);
  const defaultHead = str(branch, "commit", "sha");
  const refusals: string[] = [];
  if (freeze !== null && !fixForward)
    refusals.push(
      `${full} is frozen${freeze.owner === null ? "" : ` by ${freeze.owner}`}${freeze.reason === null ? "" : ` (${freeze.reason})`}; allowed PRs: ${freeze.allow.length === 0 ? "none" : freeze.allow.map((n) => `#${n}`).join(", ")}${freeze.expires === null ? "" : `; until ${freeze.expires}`}`,
    );
  if (!fixForward) {
    const red = redReasons(listed(checksRaw), await signals(gh, full, defaultHead));
    if (red.length > 0)
      refusals.push(`${defaultBranch} is not green at ${defaultHead.slice(0, 12)}: ${red.join("; ")}`);
  }
  const prStatus = await gh.rest("GET", `repos/${full}/commits/${prHead}/status`);
  const server = arr(at(prStatus, "statuses") ?? [], "statuses").find(
    (st) => str(st, "context") === GUARD_CONTEXT,
  );
  if (server !== undefined && str(server, "state") !== "success" && str(server, "state") !== "pending")
    refusals.push(`the server-side ${GUARD_CONTEXT} status refuses: ${optStr(server, "description") ?? "no description"}`);
  return { ok: refusals.length === 0, refusals, defaultBranch, defaultHead, freeze, fixForward };
};

export const guardHint =
  `fix the default branch first; a fix-forward PR is declared by listing it in the ${FREEZE_VARIABLE} variable's "allow". ` +
  "Only when you are authorized to merge anyway, pass overrideGuard with the reason: it is recorded on the PR with your login";

export type GuardRecord = { readonly refusals: readonly string[]; readonly overriddenBy: string | null; readonly reason: string | null };

/** Refuses the merge, or, with an override reason, records who overrode which refusals on the PR before it merges. */
export const enforceGuard = async (
  gh: GitHub,
  full: string,
  number: number,
  headSha: string | undefined,
  overrideReason: string | undefined,
): Promise<GuardRecord> => {
  const verdict = await evaluateGuard(gh, full, number, headSha);
  if (verdict.ok) return { refusals: [], overriddenBy: null, reason: null };
  const reason = overrideReason?.trim() ?? "";
  if (reason === "")
    throw new SurfaceError("forbidden", `merge guard refused #${number}: ${verdict.refusals.join(" | ")}`, guardHint);
  const by = str(await gh.rest("GET", "user"), "login");
  await gh.rest("POST", `repos/${full}/issues/${number}/comments`, {
    body: {
      body: [
        `Merge guard overridden by @${by}.`,
        `Reason: ${reason}`,
        "Refusals overridden:",
        ...verdict.refusals.map((x) => `- ${x}`),
      ].join("\n"),
    },
  });
  return { refusals: verdict.refusals, overriddenBy: by, reason };
};

export const guardOp = (gh: GitHub) =>
  op({
    description:
      `Would pr.merge's guard let this PR merge now? Reads the ${FREEZE_VARIABLE} freeze flag ({"allow":[numbers],"owner","reason","expires"}), ` +
      `the default branch head's checks (each name in the comma-separated ${CHECKS_VARIABLE} variable must be green; without it, no check may fail) ` +
      `and a server-side ${GUARD_CONTEXT} status on the PR head. A PR listed in allow is the declared fix-forward and skips the red-branch check.`,
    input: s.object({ repo: repoField, number: numberField }),
    annotations: reads,
    run: async ({ repo, number }) => {
      const r = await gh.repo(repo);
      return { repo: r.full, number, ...(await evaluateGuard(gh, r.full, number, undefined)) };
    },
  });
