# packages/web/ — Marketing Site (Next.js + Cloudflare Workers)

## OVERVIEW

Public-facing marketing site for OmO (omo.dev). Next.js 16 (App Router) deployed to Cloudflare Workers via [@opennextjs/cloudflare](https://opennext.js.org/cloudflare). Independent of the npm plugin — its own `package.json`, `bun.lock`, and `tsconfig.json`.

## STACK

| Layer          | Choice                                                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework      | Next.js 16 (App Router, RSC, Turbopack)                                                                                                                       |
| Runtime target | Cloudflare Workers (`compatibility_flags: ["nodejs_compat"]`)                                                                                                 |
| Adapter        | `@opennextjs/cloudflare` (build → `.open-next/worker.js`)                                                                                                     |
| Styling        | Tailwind v4 (`@tailwindcss/postcss`) + shadcn/ui (`components.json`)                                                                                          |
| i18n           | `next-intl` with `app/[locale]/...` routing; `i18n/config.ts` lists the locales in `messages/`                                                                |
| Animation      | CSS keyframes + Tailwind `animate-*`; **no motion library dep** (`motion/react` only for shared layout transitions — never full framer-motion, per DESIGN.md) |
| E2E            | Playwright (`e2e/*.spec.ts`)                                                                                                                                  |
| Lint/Format    | Bun lint (`.oxlintrc.json`) + Bun fmt (`--sort-tailwindcss`)                                                                                                  |

## STRUCTURE

```
packages/web/
├── app/[locale]/         # localized routes (App Router)
├── components/           # shared UI primitives + shadcn-generated
├── lib/                  # utility helpers (cn, etc.)
├── messages/<locale>.json # i18n strings
├── i18n/                 # next-intl request/routing config
├── proxy.ts              # next-intl routing and canonical redirects
├── public/               # static assets
├── e2e/                  # Playwright tests
├── scripts/prepare-build.mjs    # generates docs and optionally clears the fetch cache
├── next.config.ts
├── open-next.config.ts
├── wrangler.toml         # worker name + compatibility settings
├── playwright.flag-off.config.ts
├── playwright.config.ts
├── eslint.config.mjs
├── postcss.config.mjs
├── tsconfig.json
├── components.json       # shadcn config
└── package.json
```

## SCRIPTS

Run from `packages/web/`. Bun installs and runs the package scripts. The Next.js CLI uses Node for `dev`, but `build` explicitly uses Bun. OpenNext adapts the build for Cloudflare Workers. The deployed Worker does not run Bun.

```bash
bun install --frozen-lockfile
bun run dev              # next dev
bun run lint             # bun lint
bun run lint:fix         # bun lint --fix
bun run format           # bun fmt --sort-tailwindcss
bun run format:check     # bun fmt --sort-tailwindcss --check
bun run type-check       # node ./scripts/generate-docs-content.mjs, then tsc --noEmit
bun run test             # bun test lib
bun run build            # prebuild, then bun --bun next build
bun run preview          # OpenNext build and local Worker preview
bun run test:e2e         # flag-off build, then main suite
bun run cf-typegen       # regenerate cloudflare-env.d.ts from Wrangler bindings
```

`prebuild` runs `scripts/prepare-build.mjs`. It clears `.next/cache/fetch-cache` only with `OMO_WEB_CLEAR_FETCH_CACHE=1`, then regenerates the docs.

## CI/CD

`.github/workflows/web-ci.yml` covers pushes and pull requests to `master` and `dev` that touch `packages/web/**`, `docs/**` or the workflow itself. Two jobs run in parallel. Each installs from the lockfile and generates docs first:

- **Checks and build:** run `format:check`, `lint`, `type-check`, `test` and `bunx opennextjs-cloudflare build`, in that order.
- **Playwright:** install Chromium and Firefox, then run `bun run test:e2e`. `playwright.flag-off.config.ts` tests `download-flag-off.spec.ts` in Chromium with desktop downloads disabled. `playwright.config.ts` rebuilds with `OMO_WEB_DESKTOP_DOWNLOAD=1` and excludes the flag-off spec. Chromium runs the main suite. Firefox runs only `hero-visibility.spec.ts`.

`.github/workflows/web-deploy.yml` adds `.github/scripts/cloudflare-worker-bundle.sh` to the web and docs paths and watches its own workflow file. It accepts pushes to `dev` and `master` or manual dispatch. Production deploys from `dev`: the build and deploy jobs skip `master`. The build retains predecessor assets and packs the Worker. The hosted job verifies the archive digest before running Wrangler. A manual `dry_run` checks the bundle without uploading. A default-environment deployment must also pass the live stats check.

**Build id and static assets:** in CI the build id is the commit SHA (`lib/build-id.mjs`), so `/_next/static/<sha>/` belongs to one commit. Re-deploying the same commit (a re-run, or a `workflow_dispatch` on the same sha) rebuilds that directory; if the rebuilt manifests are not byte-identical, the asset-retention guard stops the deploy with `Content-addressed asset changed bytes`. That is the guard failing safe, not a bug to bypass: deploy a new commit instead.

## RELATIONSHIP TO npm PACKAGE

`packages/web/` is private. The root `package.json` files list excludes it from `oh-my-opencode`. Deploy it separately as a Worker.

Root `bun test` ignores `packages/web/**` through `bunfig.toml` so `packages/web/e2e/*.spec.ts` does not pollute plugin tests.

## CONVENTIONS

- **No path aliases globally** in the omo project, but `packages/web/` is a Next.js app where `@/*` aliases are the framework default. Keep `@/*` confined to packages/web/.
- Use the existing shadcn primitives in `components/ui/` rather than installing new UI libs.
- All user-facing copy goes through `messages/{locale}.json`; never hardcode strings in components.
- **Design source of truth:** the tokens in `app/styles/design-system.css` (doriterm.com's Night and Day palettes, light and dark, Timeless Sans + JetBrains Mono) and the landing system in `components/home/styles`. `DESIGN.md` still describes the earlier dark-only Geist design and is being rewritten (#12658); where they differ, the stylesheet wins. Keep: IntersectionObserver over scroll listeners, only `transform`/`opacity` animated.
- Edit the source docs in the repository root’s `docs/` directory. `scripts/generate-docs-content.mjs` writes `lib/docs-content.generated.ts`. For new diagrams run `bun run docs:diagrams`: only the install hook tolerates missing renders.
- Format with prettier before commit — `web-ci.yml` enforces `format:check`.

## ANTI-PATTERNS

- Never run `npm install` in `packages/web/`. Use `bun install` only. (Root `.gitignore` already blocks `package-lock.json`.)
- Never commit `.next/`, `.open-next/`, `.wrangler/`, `node_modules/` (covered by `packages/web/.gitignore`).
- Never deploy locally with `bun run deploy` against production — use the GitHub Actions workflow so Cloudflare credentials live in one place.
- Do not add `framer-motion`; CSS keyframes/Tailwind animation only (narrow `motion/react layoutId` exception in DESIGN.md). No serif typography; no layout-property animation (`width`/`height`/`top`/`left`/margin/padding).
- Known accepted debt: docs pages overflow horizontally at 390×844 — do not worsen without the docs-shell design work.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
