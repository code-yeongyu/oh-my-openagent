// Blocking waits for CI: poll on the injected clock until checks or a run settle, then return one verdict.
// Each poll of pr.wait is a single GraphQL call; run.wait is one REST GET (plus one jobs read at the end).
import { op, s } from "../vendor/surface/index.ts";
import { runJobs, runSummary } from "./actions.ts";
import { fetchChecks, requiredContexts, type Check } from "./checks.ts";
import { numberField, reads, repoField } from "./fields.ts";
import type { GitHub } from "./http.ts";

const MIN_INTERVAL_S = 10;
const interval = s.optional(
  s.integer({
    description: `Seconds between polls (default 30, min ${MIN_INTERVAL_S}).`,
  }),
);
const timeout = s.optional(
  s.integer({
    description:
      "Give up after this many minutes and return verdict timeout (default 60).",
  }),
);
const pace = (seconds: number | undefined) =>
  Math.max(seconds ?? 30, MIN_INTERVAL_S) * 1000;

type PrVerdict = "pass" | "fail" | "timeout" | "no_checks" | "head_moved";

/** A required context the base branch names that has not reported on the head yet. */
const notReported = (name: string): Check => ({
  name,
  key: `missing\u0000${name}`,
  bucket: "pending",
  state: "EXPECTED",
  required: true,
  url: null,
  workflow: null,
  runId: null,
  startedAt: null,
  completedAt: null,
});

/** The checks a poll saw, by name; two equal polls in a row mean CI has finished registering. */
const registered = (checks: readonly Check[]) =>
  checks
    .map((c) => c.key)
    .sort()
    .join("\n");

// Run conclusions the way `gh run watch --exit-status` reads them: these pass, every other one fails.
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

// CLI exit status of a verdict, gh's contract: 0 passed, 8 still pending at the deadline, 1 anything else.
const verdictStatus = ({ verdict }: { readonly verdict: string }) =>
  verdict === "pass" ? 0 : verdict === "timeout" ? 8 : 1;
const EXIT_NOTE =
  " On the CLI the exit status is 0 for pass, 8 for timeout and 1 for every other verdict, so `&&` never continues past a red wait.";

export const waitOps = (gh: GitHub) => ({
  pr: op({
    description:
      "Block until a PR's checks settle and return verdict pass | fail | timeout | no_checks | head_moved with the failing checks. Fails fast on the first failure unless failFast is false. A check re-run on the same head counts once, by its newest run. Required checks of the base branch that have not reported yet count as pending, and inside graceSeconds a pass needs the same set of checks on two polls in a row, so a wait right after a push does not pass before CI registers. Replaces `gh pr checks --watch`. For waits longer than a few minutes, run it from a monitor (references/waiting.md)." +
      EXIT_NOTE,
    input: s.object({
      repo: repoField,
      number: numberField,
      headSha: s.optional(
        s.string({
          description:
            "Expected head; returns head_moved when the PR head still differs after graceSeconds (a just-pushed head takes a moment to show on the PR).",
        }),
      ),
      requiredOnly: s.optional(
        s.boolean({
          description:
            "Judge only required checks (default false: every check).",
        }),
      ),
      failFast: s.optional(
        s.boolean({
          description: "Return on the first failed check (default true).",
        }),
      ),
      graceSeconds: s.optional(
        s.integer({
          description:
            "How long CI counts as still starting (default 120): zero checks, a head not yet matching headSha, or a set of checks still growing.",
        }),
      ),
      intervalSeconds: interval,
      timeoutMinutes: timeout,
    }),
    annotations: reads,
    run: async ({
      repo,
      number,
      headSha,
      requiredOnly,
      failFast,
      graceSeconds,
      intervalSeconds,
      timeoutMinutes,
    }) => {
      const r = await gh.repo(repo);
      const started = gh.now();
      const deadline = started + (timeoutMinutes ?? 60) * 60_000;
      let required: Awaited<ReturnType<typeof requiredContexts>> | undefined;
      let previous: string | undefined;
      for (let polls = 1; ; polls++) {
        const state = await fetchChecks(gh, r, number);
        required ??= state.baseRef
          ? await requiredContexts(gh, r, state.baseRef)
          : { readable: false, contexts: [] };
        const reported = new Set(state.checks.map((c) => c.name));
        const missing = required.contexts
          .filter((name) => !reported.has(name))
          .map(notReported);
        const judged = [...state.checks, ...missing].filter(
          (c) => requiredOnly !== true || c.required,
        );
        const failing = judged.filter(
          (c) => c.bucket === "fail" || c.bucket === "cancel",
        );
        const pending = judged.filter((c) => c.bucket === "pending");
        const elapsed = gh.now() - started;
        const done = (
          verdict: PrVerdict,
          extra: { readonly pending?: readonly Check[] } = {},
        ) => ({
          repo: r.full,
          number,
          verdict,
          headSha: state.headSha,
          counts: state.counts,
          superseded: state.superseded,
          requiredChecks: required?.readable === true ? required.contexts : null,
          failing: failing.map((c) => ({
            name: c.name,
            state: c.state,
            runId: c.runId,
            url: c.url,
          })),
          pending: (extra.pending ?? []).map((c) => c.name),
          polls,
          waitedSeconds: Math.round(elapsed / 1000),
        });
        const grace = (graceSeconds ?? 120) * 1000;
        if (headSha !== undefined && state.headSha !== headSha) {
          if (elapsed >= grace) return done("head_moved");
          await gh.sleep(pace(intervalSeconds));
          continue;
        }
        if (failing.length > 0 && (failFast !== false || pending.length === 0))
          return done("fail", { pending });
        if (judged.length === 0 && elapsed >= grace) return done("no_checks");
        const seen = registered(judged);
        const settled = elapsed >= grace || seen === previous;
        previous = seen;
        if (judged.length > 0 && pending.length === 0 && settled)
          return done("pass");
        if (gh.now() >= deadline) return done("timeout", { pending });
        await gh.sleep(pace(intervalSeconds));
      }
    },
    exitStatus: verdictStatus,
  }),
  run: op({
    description:
      "Block until one workflow run completes and return its conclusion and failed jobs. Verdict pass for success, neutral or skipped; fail for any other conclusion; timeout when it does not finish in time. Replaces `gh run watch --exit-status`." +
      EXIT_NOTE,
    input: s.object({
      repo: repoField,
      runId: s.integer({ description: "Workflow run id." }),
      attempt: s.optional(
        s.integer({
          description:
            "Wait for at least this run attempt (after run.rerun, pass the previous attempt + 1 so the old attempt's result is not read).",
        }),
      ),
      intervalSeconds: interval,
      timeoutMinutes: timeout,
    }),
    annotations: reads,
    run: async ({ repo, runId, attempt, intervalSeconds, timeoutMinutes }) => {
      const r = await gh.repo(repo);
      const started = gh.now();
      const deadline = started + (timeoutMinutes ?? 60) * 60_000;
      for (let polls = 1; ; polls++) {
        const run = runSummary(
          await gh.rest("GET", `repos/${r.full}/actions/runs/${runId}`),
        );
        const finished =
          run.status === "completed" && run.attempt >= (attempt ?? 1);
        if (finished || gh.now() >= deadline) {
          const jobs = finished
            ? (await runJobs(gh, r.full, runId)).filter(
                (j) => !PASSING_CONCLUSIONS.has(j.conclusion ?? ""),
              )
            : [];
          return {
            repo: r.full,
            verdict: finished
              ? PASSING_CONCLUSIONS.has(run.conclusion ?? "")
                ? "pass"
                : "fail"
              : "timeout",
            run,
            failedJobs: jobs.map((j) => ({
              id: j.id,
              name: j.name,
              conclusion: j.conclusion,
              failedSteps: j.failedSteps,
            })),
            polls,
            waitedSeconds: Math.round((gh.now() - started) / 1000),
          };
        }
        await gh.sleep(pace(intervalSeconds));
      }
    },
    exitStatus: verdictStatus,
  }),
});
