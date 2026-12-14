// Repository and organization webhooks: list, create, update, delete, ping and recent deliveries (P1 item 21 of
// #16013). A hook's secret is write-only: it is sent, never read back.
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { enc, irreversible, limitField, reads, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { arr, at, bool, num, optNum, optStr, str } from "./read.ts";

const ownerField = s.optional(s.string({ description: "owner/name for a repository hook." }));
const orgField = s.optional(s.string({ description: "Organization login for an organization hook (instead of repo)." }));

const base = async (gh: GitHub, repo: string | undefined, org: string | undefined) => {
  if ((repo === undefined) === (org === undefined))
    throw new SurfaceError("usage", "pass exactly one of repo or org", "repo for a repository hook, org for an organization hook");
  return repo !== undefined ? `repos/${(await gh.repo(repo)).full}/hooks` : `orgs/${enc(org ?? "")}/hooks`;
};

const hook = (h: unknown) => ({
  id: num(h, "id"),
  url: optStr(h, "config", "url"),
  contentType: optStr(h, "config", "content_type"),
  events: arr(at(h, "events") ?? [], "events").filter((e): e is string => typeof e === "string"),
  active: bool(h, "active"),
  lastResponse: optNum(h, "last_response", "code"),
});

export const webhookOps = (gh: GitHub) => ({
  list: op({
    description: "Webhooks of a repository or organization: id, URL, events, active, last response code.",
    input: s.object({ repo: ownerField, org: orgField }),
    annotations: reads,
    run: async ({ repo, org }) => {
      const max = 100;
      const raw = await gh.list(await base(gh, repo, org), max + 1);
      return { items: raw.slice(0, max).map(hook), truncated: raw.length > max };
    },
  }),
  create: op({
    description:
      "Create a webhook delivering JSON to url for events (default push). secret is write-only: pass it through --input on the CLI. Replaces `gh api -X POST .../hooks`.",
    input: s.object({
      repo: ownerField,
      org: orgField,
      url: s.string(),
      events: s.optional(s.array(s.string())),
      secret: s.optional(s.string({ secret: true })),
      active: s.optional(s.boolean()),
    }),
    annotations: writes,
    run: async ({ repo, org, url, events, secret, active }) => {
      const h = await gh.rest("POST", await base(gh, repo, org), {
        body: {
          name: "web",
          active: active ?? true,
          events: events ?? ["push"],
          config: { url, content_type: "json", ...(secret === undefined ? {} : { secret }) },
        },
      });
      return hook(h);
    },
  }),
  edit: op({
    description: "Change a webhook's URL, events or active flag (or set a new secret).",
    input: s.object({
      repo: ownerField,
      org: orgField,
      id: s.integer(),
      url: s.optional(s.string()),
      events: s.optional(s.array(s.string())),
      secret: s.optional(s.string({ secret: true })),
      active: s.optional(s.boolean()),
    }),
    annotations: writes,
    run: async ({ repo, org, id, url, events, secret, active }) => {
      const config = { ...(url === undefined ? {} : { url, content_type: "json" }), ...(secret === undefined ? {} : { secret }) };
      const h = await gh.rest("PATCH", `${await base(gh, repo, org)}/${id}`, {
        body: {
          ...(events === undefined ? {} : { events }),
          ...(active === undefined ? {} : { active }),
          ...(Object.keys(config).length === 0 ? {} : { config }),
        },
      });
      return hook(h);
    },
  }),
  delete: op({
    description: "Delete a webhook.",
    input: s.object({ repo: ownerField, org: orgField, id: s.integer() }),
    annotations: irreversible,
    run: async ({ repo, org, id }) => {
      await gh.rest("DELETE", `${await base(gh, repo, org)}/${id}`);
      return { id, deleted: true };
    },
  }),
  ping: op({
    description: "Send a ping event to a webhook, then read its deliveries to see the response.",
    input: s.object({ repo: ownerField, org: orgField, id: s.integer() }),
    annotations: writes,
    run: async ({ repo, org, id }) => {
      await gh.rest("POST", `${await base(gh, repo, org)}/${id}/pings`);
      return { id, pinged: true };
    },
  }),
  deliveries: op({
    description: "Recent deliveries of a webhook: event, status code, redelivery flag and time, newest first.",
    input: s.object({ repo: ownerField, org: orgField, id: s.integer(), limit: limitField(30) }),
    annotations: reads,
    run: async ({ repo, org, id, limit }) => {
      const max = limit ?? 30;
      const raw = await gh.list(`${await base(gh, repo, org)}/${id}/deliveries`, max + 1);
      return {
        id,
        truncated: raw.length > max,
        items: raw.slice(0, max).map((x) => ({
          id: num(x, "id"),
          event: str(x, "event"),
          status: optNum(x, "status_code"),
          redelivery: bool(x, "redelivery"),
          at: optStr(x, "delivered_at"),
        })),
      };
    },
  }),
});
