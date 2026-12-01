// Where the transport's inputs come from by default: the token (GH_TOKEN, GITHUB_TOKEN, else the gh login read once
// in-process) and the repo (the git origin of the working directory).
import { SurfaceError } from "../vendor/surface/index.ts";
import { gitChildEnv } from "./git-auth.ts";
import type { Deps, GitResult, Repo } from "./http.ts";

const spawnResult = async (
  cmd: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ readonly out: string | undefined; readonly why: string }> => {
  try {
    const proc = Bun.spawn([...cmd], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return code === 0
      ? { out: out.trim(), why: "" }
      : { out: undefined, why: err.trim().split("\n")[0] ?? "" };
  } catch (error) {
    return { out: undefined, why: error instanceof Error ? error.message : String(error) };
  }
};

const spawnText = async (
  cmd: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
) => (await spawnResult(cmd, env)).out;

const runGit = async (
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<GitResult> => {
  try {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return {
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * The token: GH_TOKEN, else GITHUB_TOKEN (an empty one counts as unset), else `gh auth token` read once. Only a
 * success is kept; a failed lookup is retried on the next call, so a token that appears later is picked up.
 */
export const tokenSource = (
  env: () => Readonly<Record<string, string | undefined>> = () => process.env,
  gh: () => Promise<{ readonly out: string | undefined; readonly why: string }> = () =>
    spawnResult(["gh", "auth", "token", "--hostname", "github.com"]),
): (() => Promise<string>) & { readonly forget: () => void } => {
  let cached: Promise<string> | undefined;
  const read = () => {
    cached ??= (async () => {
      const fromEnv = env()["GH_TOKEN"] || env()["GITHUB_TOKEN"];
      if (fromEnv) return fromEnv;
      const fromGh = await gh();
      if (fromGh.out) return fromGh.out;
      throw new SurfaceError(
        "auth",
        fromGh.why === "" ? "no GitHub token" : `no GitHub token (gh auth token: ${fromGh.why})`,
        "set GH_TOKEN, or log in once with `gh auth login`",
      );
    })().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
    return cached;
  };
  return Object.assign(read, {
    forget: () => {
      cached = undefined;
    },
  });
};

const NAME = /^[\w.-]+$/;
// The GitHub hosts a remote or a link can name: the site, its www and ssh aliases.
const GITHUB_HOST = /^(?:www\.|ssh\.)?github\.com$/i;

const ownerName = (owner: string | undefined, repo: string | undefined): Repo | undefined => {
  const name = repo?.replace(/\.git$/, "");
  if (!owner || !name || !NAME.test(owner) || !NAME.test(name)) return undefined;
  return { owner, name, full: `${owner}/${name}` };
};

/**
 * owner/name from what a user or a git remote names a repository by: owner/name, an https, ssh or git URL (with
 * credentials, a port, www., or no scheme), an scp-style remote (any host alias, since ~/.ssh/config can map one
 * to github.com), and a PR, issue or tree link.
 */
export const parseRepo = (text: string): Repo | undefined => {
  const t = text.trim();
  const scp = /^[\w.-]+@([\w.-]+):([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(t);
  // A dotless host is an ~/.ssh/config alias (github-work); a host with dots must be GitHub's.
  if (scp) return /github|^[\w-]+$/i.test(scp[1] ?? "") ? ownerName(scp[2], scp[3]) : undefined;
  const bare = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(t);
  if (bare && !GITHUB_HOST.test(bare[1] ?? "")) return ownerName(bare[1], bare[2]);
  const url = URL.parse(/^[a-z][a-z+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  if (url === null || !GITHUB_HOST.test(url.hostname)) return undefined;
  const [owner, repo] = url.pathname.split("/").filter(Boolean);
  return ownerName(owner, repo);
};

export const defaultDeps = (): Deps => ({
  fetch: (url, init) => fetch(url, init),
  git: runGit,
  env: () => process.env,
  ...(() => {
    const token = tokenSource();
    return { token, forgetToken: token.forget };
  })(),
  originRepo: () =>
    spawnText(
      ["git", "remote", "get-url", "origin"],
      gitChildEnv(process.env, {}),
    ),
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  apiUrl: "https://api.github.com/",
});
