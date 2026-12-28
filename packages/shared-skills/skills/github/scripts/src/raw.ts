import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { reads } from "./fields.ts";
import type { GitHub, Method, Request } from "./http.ts";
import { at, isObj, num } from "./read.ts";

const withQuery = (
  path: string,
  query: Readonly<Record<string, string | number | boolean>> | undefined,
) =>
  query === undefined
    ? path
    : `${path}?${new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)])).toString()}`;

// GitHub answers a download endpoint with a 302 to blob storage, which the JSON path refuses to follow with the token.
const isDownloadRedirect = (error: unknown) =>
  error instanceof SurfaceError &&
  error.kind === "http" &&
  / 30[1278]: /.test(error.message);

/** The array field of a wrapped first page ({ total_count, workflow_runs: [...] }), when there is exactly one. */
const wrappedKey = async (
  gh: GitHub,
  path: string,
  req: Request,
): Promise<string | undefined> => {
  const first = await gh.rest("GET", path, {
    ...req,
    query: { ...req.query, per_page: 1 },
  });
  if (Array.isArray(first) || !isObj(first)) return undefined;
  const arrays = Object.keys(first).filter((k) => Array.isArray(first[k]));
  if (arrays.length === 1) return arrays[0];
  throw new SurfaceError(
    "usage",
    `${path} returns an object, not a list${arrays.length > 1 ? ` (array fields: ${arrays.join(", ")})` : ""}`,
    arrays.length > 1 ? "pass key with the field to page through" : "call it without paginate",
  );
};

const bucket = (x: unknown) => ({
  limit: num(x, "limit"),
  remaining: num(x, "remaining"),
  used: num(x, "used"),
  resetsAt: new Date(num(x, "reset") * 1000).toISOString(),
});

export const rawOps = (gh: GitHub) => ({
  rest: op({
    description:
      "Any REST call for what the typed operations do not cover. Path is relative to api.github.com (repos/o/n/...); query values may be strings, numbers or booleans. `paginate` follows Link headers up to limit and returns { items, key, truncated }; for a wrapped page ({ total_count, workflow_runs: [...] }) the list is the one array field unless `key` names it. A GET that GitHub answers with a redirect to a download (job log, artifact zip, tarball) is followed without the token: the text comes back as { text }, or the bytes are written to `output` and { file, bytes } returned. Replaces `gh api`.",
    input: s.object({
      path: s.string(),
      method: s.optional(s.enum(["GET", "POST", "PATCH", "PUT", "DELETE"])),
      query: s.optional(
        s.record(
          s.json<string | number | boolean>({
            type: ["string", "number", "boolean"],
          }),
        ),
      ),
      body: s.optional(s.unknown({ description: "JSON request body." })),
      accept: s.optional(s.string()),
      paginate: s.optional(s.boolean()),
      key: s.optional(s.string()),
      limit: s.optional(
        s.integer({ description: "Max items when paginating (default 1000)." }),
      ),
      output: s.optional(
        s.string({
          description:
            "File to write a download to (a redirect to blob storage, or a non-JSON body), instead of returning it.",
        }),
      ),
    }),
    annotations: { destructive: true, openWorld: true },
    run: async ({
      path,
      method,
      query,
      body,
      accept,
      paginate,
      key,
      limit,
      output,
    }) => {
      const verb: Method = method ?? "GET";
      const req = {
        ...(query === undefined ? {} : { query }),
        ...(body === undefined ? {} : { body }),
        ...(accept === undefined ? {} : { accept }),
      };
      if (verb === "GET" && output !== undefined) {
        const bytes = await gh.bytes(withQuery(path, query), accept);
        await Bun.write(output, bytes);
        return { file: output, bytes: bytes.length };
      }
      if (paginate === true && verb === "GET") {
        const max = limit ?? 1000;
        const listKey = key ?? (await wrappedKey(gh, path, req));
        const items = await gh.list(path, max + 1, {
          ...req,
          ...(listKey === undefined ? {} : { key: listKey }),
        });
        return {
          items: items.slice(0, max),
          ...(listKey === undefined ? {} : { key: listKey }),
          truncated: items.length > max,
        };
      }
      try {
        return await gh.rest(verb, path, req);
      } catch (error) {
        if (verb !== "GET" || !isDownloadRedirect(error)) throw error;
        return { text: await gh.logs(withQuery(path, query)) };
      }
    },
  }),
  graphql: op({
    description:
      "Any GraphQL query or mutation; returns `data`. Errors come back as kinds (not_found, forbidden, graphql) naming the path of the field that failed. With partial: true the answer is { data, errors } and field errors do not throw, so the fields the token can read are kept. Replaces `gh api graphql`.",
    input: s.object({
      query: s.string(),
      variables: s.optional(s.record(s.unknown())),
      partial: s.optional(
        s.boolean({
          description:
            "Return { data, errors } instead of throwing on field errors (default false).",
        }),
      ),
    }),
    annotations: { destructive: true, openWorld: true },
    run: ({ query, variables, partial }) =>
      partial === true
        ? gh.graphqlPartial(query, variables ?? {})
        : gh.graphql(query, variables ?? {}),
  }),
  rate: op({
    description:
      "Remaining quota for core REST, GraphQL and search, with reset times. Replaces `gh api rate_limit`.",
    input: s.object({}),
    annotations: reads,
    run: async () => {
      const res = at(await gh.rest("GET", "rate_limit"), "resources");
      return Object.fromEntries(
        ["core", "graphql", "search", "code_search"].flatMap((k) =>
          isObj(at(res, k)) ? [[k, bucket(at(res, k))]] : [],
        ),
      );
    },
  }),
});
