// The merge guard: before pr.merge calls the merge API, it refuses a merge into a frozen repository. The freeze flag lives
// in a repository Actions variable so every lane on every machine reads the same state; a `merge-guard` commit status set
// server-side on the PR head is honored too. A red default branch alone refuses nothing: it is fixed forward.
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { numberField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, isObj, optStr, str } from "./read.ts";

export const FREEZE_VARIABLE = "MERGE_FREEZE";
export const GUARD_CONTEXT = "merge-guard";

export type Freeze = {
  readonly allow: readonly number[];
  readonly owner: string | null;
  readonly reason: string | null;
  readonly expires: string | null;
};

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

export type Verdict = {
  readonly ok: boolean;
  readonly refusals: readonly string[];
  readonly freeze: Freeze | null;
  readonly fixForward: boolean;
};

export const evaluateGuard = async (
  gh: GitHub,
  full: string,
  number: number,
  headSha: string | undefined,
): Promise<Verdict> => {
  const [freezeRaw, prHead] = await Promise.all([
    readVariable(gh, full, FREEZE_VARIABLE),
    headSha === undefined
      ? gh.rest("GET", `repos/${full}/pulls/${number}`).then((p) => str(p, "head", "sha"))
      : Promise.resolve(headSha),
  ]);
  const freeze = parseFreeze(freezeRaw, Date.now());
  const fixForward = freeze !== null && freeze.allow.includes(number);
  const refusals: string[] = [];
  if (freeze !== null && !fixForward)
    refusals.push(
      `${full} is frozen${freeze.owner === null ? "" : ` by ${freeze.owner}`}${freeze.reason === null ? "" : ` (${freeze.reason})`}; allowed PRs: ${freeze.allow.length === 0 ? "none" : freeze.allow.map((n) => `#${n}`).join(", ")}${freeze.expires === null ? "" : `; until ${freeze.expires}`}`,
    );
  const prStatus = await gh.rest("GET", `repos/${full}/commits/${prHead}/status`);
  const server = arr(at(prStatus, "statuses") ?? [], "statuses").find(
    (st) => str(st, "context") === GUARD_CONTEXT,
  );
  if (server !== undefined && str(server, "state") !== "success" && str(server, "state") !== "pending")
    refusals.push(`the server-side ${GUARD_CONTEXT} status refuses: ${optStr(server, "description") ?? "no description"}`);
  return { ok: refusals.length === 0, refusals, freeze, fixForward };
};

export const guardHint =
  `the repository owner declares the PRs that may merge during a freeze in the ${FREEZE_VARIABLE} variable's "allow". ` +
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
      `Would pr.merge's guard let this PR merge now? Reads the ${FREEZE_VARIABLE} freeze flag ({"allow":[numbers],"owner","reason","expires"}) ` +
      `and a server-side ${GUARD_CONTEXT} status on the PR head. While frozen, only a PR listed in allow may merge; a red default branch alone refuses nothing.`,
    input: s.object({ repo: repoField, number: numberField }),
    annotations: reads,
    run: async ({ repo, number }) => {
      const r = await gh.repo(repo);
      return { repo: r.full, number, ...(await evaluateGuard(gh, r.full, number, undefined)) };
    },
  });
