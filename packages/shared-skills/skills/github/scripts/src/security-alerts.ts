// Dependabot, code scanning and secret scanning alerts, and security advisories (P1 items 4-7 of #16013): list,
// read one, and dismiss or resolve, each in the shape agents read across the three alert kinds.
import { op, s } from "../vendor/surface/index.ts";
import { limitField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { num, optNum, optStr, str } from "./read.ts";

type Kind = "dependabot" | "codeScanning" | "secretScanning";
const ROUTE: Record<Kind, string> = {
  dependabot: "dependabot/alerts",
  codeScanning: "code-scanning/alerts",
  secretScanning: "secret-scanning/alerts",
};

const alert = (kind: Kind, a: unknown) => ({
  number: num(a, "number"),
  state: str(a, "state"),
  url: optStr(a, "html_url"),
  createdAt: optStr(a, "created_at"),
  ...(kind === "dependabot"
    ? {
        severity: optStr(a, "security_advisory", "severity"),
        package: optStr(a, "dependency", "package", "name"),
        ecosystem: optStr(a, "dependency", "package", "ecosystem"),
        manifest: optStr(a, "dependency", "manifest_path"),
        summary: optStr(a, "security_advisory", "summary"),
        ghsa: optStr(a, "security_advisory", "ghsa_id"),
        fixedIn: optStr(a, "security_vulnerability", "first_patched_version", "identifier"),
      }
    : kind === "codeScanning"
      ? {
          severity: optStr(a, "rule", "security_severity_level") ?? optStr(a, "rule", "severity"),
          rule: optStr(a, "rule", "id"),
          summary: optStr(a, "rule", "description"),
          tool: optStr(a, "tool", "name"),
          path: optStr(a, "most_recent_instance", "location", "path"),
          line: optNum(a, "most_recent_instance", "location", "start_line"),
        }
      : {
          secretType: optStr(a, "secret_type_display_name") ?? optStr(a, "secret_type"),
          resolution: optStr(a, "resolution"),
          validity: optStr(a, "validity"),
        }),
});

const kindField = s.enum(["dependabot", "codeScanning", "secretScanning"], {
  description: "Which alerts: Dependabot (dependencies), code scanning (CodeQL and others) or secret scanning.",
});

export const alertOps = (gh: GitHub) => ({
  list: op({
    description:
      "Security alerts of a repository of one kind, open by default: number, state, severity and what each kind reports (package and fixed version; rule, path and line; secret type and validity). Secret values are never returned. Replaces `gh api .../dependabot/alerts`, `.../code-scanning/alerts`, `.../secret-scanning/alerts`.",
    input: s.object({
      repo: repoField,
      kind: kindField,
      state: s.optional(s.string({ description: "open (default), closed, dismissed, fixed, resolved or auto_dismissed." })),
      severity: s.optional(s.string({ description: "Dependabot and code scanning: critical, high, medium, low." })),
      limit: limitField(100),
    }),
    annotations: reads,
    run: async ({ repo, kind, state, severity, limit }) => {
      const r = await gh.repo(repo);
      const max = limit ?? 100;
      const raw = await gh.list(`repos/${r.full}/${ROUTE[kind]}`, max + 1, {
        query: { state: state ?? "open", severity: kind === "secretScanning" ? undefined : severity },
      });
      return { repo: r.full, kind, items: raw.slice(0, max).map((a) => alert(kind, a)), truncated: raw.length > max };
    },
  }),
  view: op({
    description: "One security alert by number, in the same shape as alert.list. Secret values are never returned.",
    input: s.object({ repo: repoField, kind: kindField, number: s.integer() }),
    annotations: reads,
    run: async ({ repo, kind, number }) => {
      const r = await gh.repo(repo);
      return { repo: r.full, kind, ...alert(kind, await gh.rest("GET", `repos/${r.full}/${ROUTE[kind]}/${number}`)) };
    },
  }),
  update: op({
    description:
      "Dismiss or reopen a Dependabot or code scanning alert (state dismissed with a reason, or open), or resolve or reopen a secret scanning alert (state resolved with a resolution, or open). Replaces `gh api -X PATCH .../alerts/{n}`.",
    input: s.object({
      repo: repoField,
      kind: kindField,
      number: s.integer(),
      state: s.enum(["open", "dismissed", "resolved"]),
      reason: s.optional(
        s.string({
          description:
            "Dependabot: fix_started, inaccurate, no_bandwidth, not_used, tolerable_risk. Code scanning: false positive, won't fix, used in tests. Secret scanning: false_positive, wont_fix, revoked, used_in_tests.",
        }),
      ),
      comment: s.optional(s.string()),
    }),
    annotations: writes,
    run: async ({ repo, kind, number, state, reason, comment }) => {
      const r = await gh.repo(repo);
      // Secret scanning names its fields resolution / resolution_comment; the other two dismissed_reason / dismissed_comment.
      const [reasonKey, commentKey] =
        kind === "secretScanning" ? ["resolution", "resolution_comment"] : ["dismissed_reason", "dismissed_comment"];
      const body = {
        state,
        ...(reason === undefined ? {} : { [reasonKey]: reason }),
        ...(comment === undefined ? {} : { [commentKey]: comment }),
      };
      return { repo: r.full, kind, ...alert(kind, await gh.rest("PATCH", `repos/${r.full}/${ROUTE[kind]}/${number}`, { body })) };
    },
  }),
  advisories: op({
    description:
      "Security advisories: a repository's own (draft, published) when repo is given, else the global GitHub advisory database filtered by ecosystem, package or GHSA/CVE id. Replaces `gh api .../security-advisories` and `gh api advisories`.",
    input: s.object({
      repo: s.optional(s.string({ description: "owner/name for its repository advisories." })),
      id: s.optional(s.string({ description: "GHSA or CVE id (global database)." })),
      ecosystem: s.optional(s.string({ description: "npm, pip, go, maven, rubygems, nuget, rust, ... (global database)." })),
      affects: s.optional(s.string({ description: "Package name, optionally name@version (global database)." })),
      limit: limitField(30),
    }),
    annotations: reads,
    run: async ({ repo, id, ecosystem, affects, limit }) => {
      const max = limit ?? 30;
      const path = repo === undefined ? "advisories" : `repos/${(await gh.repo(repo)).full}/security-advisories`;
      const query =
        repo === undefined
          ? { ghsa_id: id?.startsWith("GHSA") ? id : undefined, cve_id: id?.startsWith("CVE") ? id : undefined, ecosystem, affects }
          : {};
      const raw = await gh.list(path, max + 1, { query });
      return {
        items: raw.slice(0, max).map((a) => ({
          ghsa: str(a, "ghsa_id"),
          cve: optStr(a, "cve_id"),
          severity: optStr(a, "severity"),
          state: optStr(a, "state"),
          summary: str(a, "summary"),
          publishedAt: optStr(a, "published_at"),
          url: optStr(a, "html_url"),
        })),
        truncated: raw.length > max,
      };
    },
  }),
});

