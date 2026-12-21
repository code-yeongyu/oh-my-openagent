// The request loop every GitHub call goes through: the bearer token, rate-limit waits, GET retries and error kinds.
// The token lives only in this process; every error message passes through `redact` before it leaves.
import { SurfaceError } from "../vendor/surface/index.ts";
import { errorMessage, kindFor, rateLimit } from "./errors.ts";
import type { Deps, Method, Request } from "./types.ts";

const MAX_RATE_WAIT_MS = 60_000;
const RETRIES = 3;
const MAX_REDIRECTS = 3;
// A stalled connection must not outlive a wait's deadline: every request gets one, an upload a longer one.
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 600_000;
const SECONDARY_WAIT_MS = 60_000;
const backoff = (attempt: number) => 1000 * 2 ** attempt;
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Reads and GraphQL queries can be sent again safely; a write that failed mid-flight may have landed. */
const retryable = (method: Method, req: Request) =>
  method === "GET" || req.idempotent === true;
export const UPLOAD_ORIGIN = "https://uploads.github.com";

export type Wire = ReturnType<typeof createWire>;

export const createWire = (deps: Deps) => {
  const redact = async (text: string): Promise<string> => {
    const token = await deps.token().catch(() => "");
    return token ? text.split(token).join("[redacted]") : text;
  };

  const api = new URL(
    deps.apiUrl.endsWith("/") ? deps.apiUrl : `${deps.apiUrl}/`,
  );
  // Parsed origins are compared, never string prefixes: api.github.com.evil.example begins with api.github.com.
  const inApi = (u: URL): boolean =>
    u.origin === api.origin && u.pathname.startsWith(api.pathname);

  const url = (path: string, query: Request["query"]): URL => {
    const u = new URL(path.replace(/^\/+/, ""), api);
    if (!inApi(u))
      throw new SurfaceError(
        "usage",
        `path leaves the API: ${path}`,
        "pass a path like repos/owner/name/pulls",
      );
    for (const [k, v] of Object.entries(query ?? {}))
      if (v !== undefined) u.searchParams.set(k, String(v));
    return u;
  };

  const payload = (
    req: Request,
  ): {
    readonly type: Readonly<Record<string, string>>;
    readonly body: { readonly body?: string | Uint8Array };
  } => {
    if (req.raw !== undefined)
      return {
        type: { "content-type": req.raw.contentType },
        body: { body: req.raw.bytes },
      };
    if (req.body === undefined) return { type: {}, body: {} };
    return {
      type: { "content-type": "application/json" },
      body: { body: JSON.stringify(req.body) },
    };
  };

  // GitHub answers a secondary limit with 403 and often without retry-after: only the message says so.
  const secondaryLimit = async (res: Response) => {
    if (res.status !== 403 && res.status !== 429) return undefined;
    const text = await res
      .clone()
      .text()
      .catch(() => "");
    return /secondary rate limit|abuse detection/i.test(text)
      ? { waitMs: SECONDARY_WAIT_MS, when: `in ${SECONDARY_WAIT_MS / 1000} s` }
      : undefined;
  };

  const send = async (
    method: Method,
    target: URL,
    req: Request,
  ): Promise<Response> => {
    let token = await deps.token();
    let reauthed = false;
    const { type, body } = payload(req);
    let at = target;
    let redirects = 0;
    for (let attempt = 0; ; attempt++) {
      // The one place the token is attached. A page link or redirect GitHub hands back is not trusted to
      // name the destination: the token goes to the API and the upload host, and nowhere else.
      if (!inApi(at) && at.origin !== UPLOAD_ORIGIN)
        throw new SurfaceError(
          "invalid_response",
          `refusing to send the token to ${at.origin}`,
          "a page link or redirect pointed outside the GitHub API; inspect the response with `api rest`",
        );
      let res: Response;
      try {
        res = await deps.fetch(at.href, {
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(
            req.raw === undefined ? REQUEST_TIMEOUT_MS : UPLOAD_TIMEOUT_MS,
          ),
          headers: {
            authorization: `Bearer ${token}`,
            accept: req.accept ?? "application/vnd.github+json",
            // Pinned on purpose, supported until 2028-03-10. Moving to 2026-03-10 is a migration, not a bump:
            // it drops merge_commit_sha from pull request responses (read by pr.list) and the singular
            // assignee, and changes the run.dispatch and attestation responses.
            "x-github-api-version": "2022-11-28",
            "user-agent": "github-skill",
            ...type,
          },
          ...body,
        });
      } catch (error) {
        if (retryable(method, req) && attempt < RETRIES) {
          await deps.sleep(backoff(attempt));
          continue;
        }
        throw new SurfaceError(
          "network",
          await redact(`${method} ${target.pathname}: ${messageOf(error)}`),
          retryable(method, req)
            ? "check connectivity and retry"
            : "a write may have landed before the connection failed; read the target back before sending it again",
        );
      }
      // A token rotated or refreshed while this process kept the old one: read it again once and resend.
      if (res.status === 401 && !reauthed && deps.forgetToken !== undefined) {
        deps.forgetToken();
        const fresh = await deps.token().catch(() => token);
        reauthed = true;
        if (fresh !== token) {
          token = fresh;
          continue;
        }
      }
      const limit = rateLimit(res, deps.now()) ?? (await secondaryLimit(res));
      if (limit) {
        if (limit.waitMs <= MAX_RATE_WAIT_MS && attempt < RETRIES) {
          await deps.sleep(Math.max(limit.waitMs, 1000));
          continue;
        }
        throw new SurfaceError(
          "rate_limited",
          `GitHub rate limit hit on ${method} ${target.pathname}`,
          `resets ${limit.when}; check with \`api rate\``,
        );
      }
      // A renamed or transferred repo answers with a redirect to another API path. Only that is followed:
      // a redirect that leaves the API (a log or asset download) goes back to the caller, who drops the token.
      const location = res.headers.get("location");
      const next = location === null ? null : URL.parse(location);
      if (
        res.status >= 300 &&
        res.status < 400 &&
        next !== null &&
        inApi(next) &&
        (method === "GET" || res.status === 307 || res.status === 308) &&
        redirects < MAX_REDIRECTS
      ) {
        at = next;
        redirects++;
        continue;
      }
      if (res.status >= 500 && retryable(method, req) && attempt < RETRIES) {
        await deps.sleep(backoff(attempt));
        continue;
      }
      return res;
    }
  };

  const fail = async (
    method: Method,
    target: URL,
    res: Response,
  ): Promise<never> => {
    const message = errorMessage(await res.text().catch(() => ""));
    const [kind, hint] = kindFor(res.status, message);
    throw new SurfaceError(
      kind,
      await redact(`${method} ${target.pathname} ${res.status}: ${message}`),
      hint,
    );
  };

  /**
   * Send, then read the body with `consume`. A body that breaks off mid-read is retried like a failed
   * request when the call is safe to repeat, and reported as kind network otherwise.
   */
  const exchange = async <T>(
    method: Method,
    target: URL,
    req: Request,
    consume: (res: Response) => Promise<T>,
  ): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const res = await send(method, target, req);
      if (!res.ok) return fail(method, target, res);
      try {
        return await consume(res);
      } catch (error) {
        if (error instanceof SurfaceError) throw error;
        if (retryable(method, req) && attempt < RETRIES) {
          await deps.sleep(backoff(attempt));
          continue;
        }
        throw new SurfaceError(
          "network",
          await redact(
            `reading the answer to ${method} ${target.pathname} failed: ${messageOf(error)}`,
          ),
          retryable(method, req)
            ? "check connectivity and retry"
            : "a write may have landed; read the target back before sending it again",
        );
      }
    }
  };

  const decode = async (res: Response): Promise<unknown> => {
    const text = await res.text();
    if (text === "") return {};
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };

  return { redact, url, send, fail, decode, exchange };
};
