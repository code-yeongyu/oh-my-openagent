// GraphQL over the shared wire. A query is a read and is retried like a GET; a mutation is not. GitHub reports a
// primary GraphQL rate limit inside a 200 answer (type RATE_LIMITED), so it is waited out here like a REST limit.
import { SurfaceError } from "../vendor/surface/index.ts";
import { at, isObj, optStr, type Json } from "./read.ts";
import type { Deps } from "./types.ts";
import type { Wire } from "./wire.ts";

const MAX_RATE_WAIT_MS = 60_000;
const RETRIES = 3;
const isQuery = (query: string) => /^\s*(?:#[^\n]*\n\s*)*(?:query\b|\{)/.test(query);

const describe = (e: unknown) => {
  const message = optStr(e, "message") ?? "";
  const path = at(e, "path");
  return Array.isArray(path) && path.length > 0 ? `${message} (at ${path.join(".")})` : message;
};

const HINTS: Record<string, string> = {
  not_found: "check owner/name and number",
  forbidden:
    "the token cannot read one of the requested fields (fine-grained and App tokens lack some); drop that field, or call api.graphql with partial: true to keep the rest",
  graphql: "fix the query or its variables",
};

export const createGraphql = (deps: Deps, wire: Wire) => {
  const answer = async (query: string, variables: Json) => {
    const target = wire.url("graphql", undefined);
    const req = { body: { query, variables }, idempotent: isQuery(query) };
    for (let attempt = 0; ; attempt++) {
      const { body, headers } = await wire.exchange("POST", target, req, async (res) => ({
        body: await wire.decode(res),
        headers: res.headers,
      }));
      const raw = at(body, "errors");
      const errors: readonly unknown[] = Array.isArray(raw) ? raw : [];
      if (errors.some((e) => optStr(e, "type") === "RATE_LIMITED")) {
        const reset = Number(headers.get("x-ratelimit-reset") ?? "NaN") * 1000;
        const waitMs = Number.isFinite(reset) ? reset - deps.now() : MAX_RATE_WAIT_MS;
        if (waitMs <= MAX_RATE_WAIT_MS && attempt < RETRIES) {
          await deps.sleep(Math.max(waitMs, 1000));
          continue;
        }
        throw new SurfaceError(
          "rate_limited",
          "GitHub GraphQL rate limit hit",
          `resets ${Number.isFinite(reset) ? new Date(reset).toISOString() : "within the hour"}; check with \`api rate\``,
        );
      }
      const data = at(body, "data");
      return { data: isObj(data) ? data : null, errors };
    }
  };

  const graphql = async (query: string, variables: Json): Promise<Json> => {
    const { data, errors } = await answer(query, variables);
    if (errors.length > 0) {
      const type = optStr(errors[0], "type") ?? "";
      const kind = type === "NOT_FOUND" ? "not_found" : type === "FORBIDDEN" ? "forbidden" : "graphql";
      throw new SurfaceError(kind, await wire.redact(errors.map(describe).join("; ")), HINTS[kind]);
    }
    if (data === null)
      throw new SurfaceError("invalid_response", "GraphQL response had no data", "inspect it with `api graphql`");
    return data;
  };

  return { graphql, graphqlPartial: answer };
};
