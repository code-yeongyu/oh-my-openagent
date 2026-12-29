// One GitHub transport for every operation: JSON calls, pagination, GraphQL, downloads, uploads and local git.
import { SurfaceError } from "../vendor/surface/index.ts";
import { parseRepo } from "./env.ts";
import { gitAuthEnv, gitChildEnv } from "./git-auth.ts";
import { createGraphql } from "./graphql.ts";
import { at } from "./read.ts";
import { createTransfer } from "./transfer.ts";
import type { Deps, GitHub } from "./types.ts";
import { createWire } from "./wire.ts";

export type {
  Deps,
  Fetch,
  GitHub,
  GitResult,
  Method,
  Repo,
  Request,
} from "./types.ts";

// Only these git commands talk to the remote. Every other one (checkout, merge, config) can run the
// checkout's hooks and filter drivers, so it gets no token.
const REMOTE_COMMANDS: ReadonlySet<string> = new Set(["clone", "fetch"]);

const nextLink = (link: string | null): string | undefined =>
  link
    ?.split(",")
    .find((part) => /rel="next"/.test(part))
    ?.match(/<([^>]+)>/)?.[1];

export const createGitHub = (deps: Deps): GitHub => {
  const wire = createWire(deps);
  const { url, exchange, decode, redact } = wire;

  const rest: GitHub["rest"] = async (method, path, req = {}) => {
    const target = url(path, req.query);
    return exchange(method, target, req, decode);
  };

  const list: GitHub["list"] = async (path, limit, req = {}) => {
    const out: unknown[] = [];
    let target: URL | undefined = url(path, {
      ...req.query,
      per_page: Math.min(100, Math.max(1, limit)),
    });
    while (target && out.length < limit) {
      const { body, link } = await exchange<{ body: unknown; link: string | null }>("GET", target, req, async (res) => ({
        body: await decode(res),
        link: res.headers.get("link"),
      }));
      const page: unknown = req.key === undefined ? body : at(body, req.key);
      if (!Array.isArray(page))
        throw new SurfaceError(
          "invalid_response",
          `${target.pathname} did not return a list`,
          "inspect it with `api rest`",
        );
      req.onPage?.(body);
      out.push(...(req.keep === undefined ? page : page.filter(req.keep)));
      const next = nextLink(link);
      target =
        next === undefined || page.length === 0 ? undefined : new URL(next);
    }
    return out.slice(0, limit);
  };

  const text: GitHub["text"] = async (path, accept) => {
    const target = url(path, undefined);
    return exchange("GET", target, { accept }, (res) => res.text());
  };

  const headers: GitHub["headers"] = async (path) => {
    const target = url(path, undefined);
    return exchange("GET", target, {}, async (res) => res.headers);
  };

  const { graphql, graphqlPartial } = createGraphql(deps, wire);

  const repo: GitHub["repo"] = async (given) => {
    const source = given ?? (await deps.originRepo());
    const parsed = source === undefined ? undefined : parseRepo(source);
    if (parsed) return parsed;
    throw new SurfaceError(
      "usage",
      given === undefined
        ? "no repo given and the current directory has no GitHub origin"
        : `not a GitHub repo: ${given}`,
      "pass repo as owner/name",
    );
  };

  const git: GitHub["git"] = async (args, cwd) => {
    const res = await deps.git(
      args,
      cwd,
      gitChildEnv(
        deps.env(),
        REMOTE_COMMANDS.has(args[0] ?? "")
          ? gitAuthEnv(await deps.token())
          : {},
      ),
    );
    if (res.code !== 0)
      throw new SurfaceError(
        "git",
        await redact(
          `git ${args[0] ?? ""} exited ${res.code}: ${res.stderr.trim().slice(-400)}`,
        ),
        "run the same git command in that directory to see the cause",
      );
    return res.stdout;
  };

  return {
    rest,
    list,
    text,
    headers,
    graphql,
    graphqlPartial,
    repo,
    git,
    redact,
    ...createTransfer(deps, wire),
    now: deps.now,
    sleep: deps.sleep,
  };
};
