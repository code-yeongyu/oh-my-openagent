// `pr checks`: one GraphQL rollup of check runs and commit statuses, bucketed the way `gh pr checks` buckets them.
// A check that ran more than once on the head (a re-run, a cancelled run replaced by a newer one) counts once: its newest run.
import { SurfaceError } from "../vendor/surface/index.ts";
import type { GitHub, Repo } from "./http.ts";
import { at, nodes, optNum, optStr, str } from "./read.ts";
import { enc } from "./fields.ts";

export type Bucket = "pass" | "fail" | "pending" | "skipping" | "cancel";
export type Check = {
  readonly name: string;
  readonly bucket: Bucket;
  readonly state: string;
  readonly required: boolean;
  readonly url: string | null;
  readonly workflow: string | null;
  readonly runId: number | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  /** What makes two rows the same check: app or workflow and event, plus the name. */
  readonly key: string;
};

const QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
headRefOid baseRefName commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100,after:$after){pageInfo{hasNextPage endCursor}
nodes{__typename
... on CheckRun{name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber:$number) checkSuite{app{slug} workflowRun{databaseId event workflow{name}}}}
... on StatusContext{context state targetUrl createdAt isRequired(pullRequestNumber:$number)}}}}}}}}}}`;

const runBucket = (status: string, conclusion: string): Bucket => {
  if (status !== "COMPLETED") return "pending";
  if (conclusion === "SUCCESS") return "pass";
  if (conclusion === "CANCELLED") return "cancel";
  if (conclusion === "SKIPPED" || conclusion === "NEUTRAL") return "skipping";
  return "fail";
};

const statusBucket = (state: string): Bucket =>
  state === "SUCCESS"
    ? "pass"
    : state === "PENDING" || state === "EXPECTED"
      ? "pending"
      : "fail";

const toCheck = (n: unknown): Check => {
  if (at(n, "__typename") === "CheckRun") {
    const status = str(n, "status");
    const conclusion = optStr(n, "conclusion") ?? "";
    const name = str(n, "name");
    const workflow = optStr(n, "checkSuite", "workflowRun", "workflow", "name");
    const event = optStr(n, "checkSuite", "workflowRun", "event");
    const app = optStr(n, "checkSuite", "app", "slug");
    return {
      name,
      key: `run\u0000${app ?? ""}\u0000${workflow ?? ""}\u0000${event ?? ""}\u0000${name}`,
      bucket: runBucket(status, conclusion),
      state: conclusion || status,
      required: at(n, "isRequired") === true,
      url: optStr(n, "detailsUrl"),
      workflow,
      runId: optNum(n, "checkSuite", "workflowRun", "databaseId"),
      startedAt: optStr(n, "startedAt"),
      completedAt: optStr(n, "completedAt"),
    };
  }
  const state = str(n, "state");
  const name = str(n, "context");
  return {
    name,
    key: `status\u0000${name}`,
    bucket: statusBucket(state),
    state,
    required: at(n, "isRequired") === true,
    url: optStr(n, "targetUrl"),
    workflow: null,
    runId: null,
    startedAt: optStr(n, "createdAt"),
    completedAt: null,
  };
};

/** A run that has not started yet (a queued re-run) is the newest. */
const startedMs = (c: Check) =>
  c.startedAt === null ? Number.POSITIVE_INFINITY : Date.parse(c.startedAt);

/** Keep the newest row per check key, in first-seen order. On a tie the later row wins. */
export const newestRuns = (rows: readonly Check[]): Check[] => {
  const newest = new Map<string, Check>();
  for (const row of rows) {
    const seen = newest.get(row.key);
    if (seen === undefined || startedMs(row) >= startedMs(seen))
      newest.set(row.key, row);
  }
  return [...newest.values()];
};

const contextsOf = (protection: unknown): string[] => [
  ...((at(protection, "contexts") as unknown[] | undefined) ?? []).filter(
    (c): c is string => typeof c === "string",
  ),
  ...((at(protection, "checks") as unknown[] | undefined) ?? []).flatMap((c) =>
    typeof at(c, "context") === "string" ? [at(c, "context") as string] : [],
  ),
];

/**
 * The status-check contexts a branch requires, from classic protection and from rulesets.
 * `readable` is false when the token cannot read them; the caller says so instead of guessing.
 */
export const requiredContexts = async (
  gh: GitHub,
  repo: Repo,
  branch: string,
): Promise<{ readonly readable: boolean; readonly contexts: string[] }> => {
  const unreadable = (e: unknown) =>
    e instanceof SurfaceError && (e.kind === "forbidden" || e.kind === "not_found");
  // Settle both reads before judging, so which one fails first never decides the outcome.
  const [branchRead, rulesRead] = await Promise.allSettled([
    gh.rest("GET", `repos/${repo.full}/branches/${enc(branch)}`),
    gh.rest("GET", `repos/${repo.full}/rules/branches/${enc(branch)}`),
  ]);
  for (const read of [branchRead, rulesRead])
    if (read.status === "rejected" && !unreadable(read.reason)) throw read.reason;
  if (branchRead.status === "rejected" || rulesRead.status === "rejected")
    return { readable: false, contexts: [] };
  const b = branchRead.value;
    const rules = rulesRead.value;
    const fromRules = (Array.isArray(rules) ? rules : []).flatMap((rule) =>
      at(rule, "type") === "required_status_checks"
        ? (
            (at(rule, "parameters", "required_status_checks") as
              | unknown[]
              | undefined) ?? []
          ).flatMap((c) =>
            typeof at(c, "context") === "string"
              ? [at(c, "context") as string]
              : [],
          )
        : [],
    );
    const fromProtection = contextsOf(
      at(b, "protection", "required_status_checks"),
    );
    return {
      readable: true,
      contexts: [...new Set([...fromProtection, ...fromRules])],
    };
};

export const fetchChecks = async (gh: GitHub, repo: Repo, number: number) => {
  const rows: Check[] = [];
  let after: string | null = null;
  let headSha = "";
  let baseRef = "";
  let rollup: string | null = null;
  do {
    const data = await gh.graphql(QUERY, {
      owner: repo.owner,
      name: repo.name,
      number,
      after,
    });
    const pr = at(data, "repository", "pullRequest");
    if (pr === null || pr === undefined)
      throw new SurfaceError(
        "not_found",
        `no pull request #${number} in ${repo.full}`,
        "check the number",
      );
    headSha = str(pr, "headRefOid");
    baseRef = optStr(pr, "baseRefName") ?? "";
    const commit = at(nodes(pr, "commits")[0], "commit", "statusCheckRollup");
    rollup = optStr(commit, "state");
    rows.push(...nodes(commit, "contexts").map(toCheck));
    after =
      at(commit, "contexts", "pageInfo", "hasNextPage") === true
        ? optStr(commit, "contexts", "pageInfo", "endCursor")
        : null;
  } while (after !== null);
  const checks = newestRuns(rows);
  const counts: Record<Bucket, number> = {
    pass: 0,
    fail: 0,
    pending: 0,
    skipping: 0,
    cancel: 0,
  };
  for (const c of checks) counts[c.bucket] += 1;
  return {
    headSha,
    baseRef,
    rollup,
    counts,
    superseded: rows.length - checks.length,
    checks,
  };
};
