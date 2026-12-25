# packages/web/ - omo.dev (Next.js + Cloudflare Workers)

The public site for OmO: Next.js 16 (App Router), built with [@opennextjs/cloudflare](https://opennext.js.org/cloudflare) and deployed as a Cloudflare Worker. It is a private package outside the Bun workspaces, with its own `package.json`, `bun.lock` and `tsconfig.json`. Root `bun test` skips it.

## Where to look

- `app/[locale]/`: localized routes. `app/api/`: stats and download endpoints. `proxy.ts`: locale routing and canonical redirects.
- `components/ui/`: shadcn primitives. `components/home/` and `components/landing/`: the landing page.
- `messages/<locale>.json`: every user-facing string. `i18n/config.ts`: the locale list.
- `lib/docs-sections-data.mjs`: which files from the repository's `docs/` the site renders, and at which route.
- `app/styles/design-system.css`: design tokens. Only this file and `lib/og/palette.ts` may contain a raw color.
- `wrangler.toml`: Worker name, account and routes.

## Commands

Run them from `packages/web/`. Bun installs and runs the scripts; the deployed Worker does not run Bun.

```bash
bun install --frozen-lockfile
bun run dev              # next dev
bun run format:check     # bun fmt; bun run format rewrites
bun run lint             # bun lint; bun run lint:fix rewrites
bun run type-check       # regenerates the docs content, then tsc --noEmit
bun run test             # bun test lib
bun run build            # prebuild, then bun --bun next build
bun run preview          # OpenNext build and local Worker preview
bun run test:e2e         # flag-off build, then the main Playwright suite
bun run cf-typegen       # regenerate cloudflare-env.d.ts from Wrangler bindings
```

`prebuild` clears `.next/cache/fetch-cache` only with `OMO_WEB_CLEAR_FETCH_CACHE=1`, then regenerates the docs content.

## CI and deploys

- `.github/workflows/web-ci.yml` runs on pushes and pull requests that touch `packages/web/**`, `docs/**` or the workflow. One job runs format, lint, type-check, unit tests and the OpenNext build; the other runs Playwright.
- `playwright.flag-off.config.ts` tests the site with desktop downloads disabled. `playwright.config.ts` rebuilds with `OMO_WEB_DESKTOP_DOWNLOAD=1`; Firefox runs only `hero-visibility.spec.ts`.
- `.github/workflows/web-deploy.yml` deploys production from `dev` and skips `master`. The build job has no Cloudflare token; the hosted deploy job checks the archive digest and then runs Wrangler. A dispatch with `dry_run` checks the same path without uploading. A production deploy must also pass the live stats check.
- In CI the build id is the commit SHA, so `/_next/static/<sha>/` belongs to one commit. Redeploying the same commit rebuilds that directory, and the asset-retention guard stops the deploy with `Content-addressed asset changed bytes` if the manifests differ. Do not bypass the guard; deploy a new commit.

## Rules

- Never deploy to production from a local machine with `bun run deploy`. Use the GitHub Actions workflow, so Cloudflare credentials live in one place.
- Never run `npm install` here. Use `bun install` only.
- Never commit `.next/`, `.open-next/`, `.wrangler/` or `node_modules/`.
- Keep `@/*` import aliases inside this package; the rest of the repository has none.
- Put every user-facing string in `messages/<locale>.json` for all locales, using the terms in `docs/i18n-glossary.md`. Never hardcode strings in components.
- Use the primitives in `components/ui/` instead of adding a UI library.
- The stylesheet is the design source of truth, in light and dark. `DESIGN.md` still describes an earlier dark-only design (#12658); where they differ, the stylesheet wins.
- Animate only `transform` and `opacity`, with CSS keyframes or Tailwind. Do not add `framer-motion`; `DESIGN.md` allows `motion/react` only for a shared `layoutId` transition. Use `IntersectionObserver`, not scroll listeners. No serif typography.
- Edit documentation in the repository's `docs/`, never in the generated `lib/docs-content.generated.ts`. After adding a diagram, run `bun run docs:diagrams`; only the install hook tolerates missing renders.
- Known accepted debt: docs pages overflow horizontally at 390x844. Do not make it worse without the docs-shell design work.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
