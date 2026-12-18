# Hono Backend Stack Reference (v5, 2026)

> **Canonical stack**: `hono` (`v5.0.3`) + `hono-openapi` (`1.6.0`) + `@scalar/hono-api-reference` (`0.12.33`) + `@hono/swagger-ui` (`0.6.3`)
> **Runtime**: Bun (TypeScript-first, ESM-only)
> **Validator**: Zod v4 (Standard Schema compliant, zero extra deps for OpenAPI)

---

## 1. Package Versions (Verified Stable)

| Package | Version | `hono` Peer Range | Source |
|---------|---------|-------------------|--------|
| `hono` | `^5.0.3` | — | [`honojs/hono@v5.0.3`](https://github.com/honojs/hono/releases/tag/v5.0.3) (`0466006`, Dec 14, 2026) |
| `hono-openapi` | `^1.6.0` | `^4.11.2` *(see note below)* | [`rhinobase/hono-openapi@1.6.0`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/package.json#L58-L60) (Nov 14, 2026) |
| `@scalar/hono-api-reference` | `^0.12.33` | `^4.12.5 \|\| ^5.0.0` | [`scalar/scalar` `integrations/hono/package.json`](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/integrations/hono/package.json#L65-L67) |
| `@hono/swagger-ui` | `^0.6.3` | `>=4.0.0` | [`honojs/middleware` `packages/swagger-ui/package.json`](https://github.com/honojs/middleware/blob/49b931c7f143e24c5879ae9ab8cf8f613999d0fc/packages/swagger-ui/package.json#L42-L44) (Dec 4, 2026) |
| `zod` | `^4.6.7` | — | [`colinhacks/zod@v4.6.7`](https://github.com/colinhacks/zod/releases/tag/v4.6.7) (Oct 12, 2026) |

> **Hono v5 peer-dependency note for `hono-openapi@1.6.0`**:
> - `@scalar/hono-api-reference@0.12.33` (`^4.12.5 || ^5.0.0`) and `@hono/swagger-ui@0.6.3` (`>=4.0.0`) explicitly allow Hono v5.
> - `hono-openapi@1.6.0` was published before Hono v5.0.0 and still declares `"peerDependencies": { "hono": "^4.11.2" }` in [`package.json`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/package.json#L58-L60). Every Hono subpath it imports (`hono`, `hono/types`, `hono/utils/handler`, `hono/utils/http-status`, `hono/utils/types`, `hono/validator`) remains exported in `hono@5.0.3`, so it works at runtime; however, strict package managers (npm/pnpm) may warn or require a peer-dependency override until `hono-openapi` widens its peer range to include `^5`. If your project cannot carry a peer override, stay on `hono@^4.13.x` (security-fixed on the `v4` branch through April 2027).

### `package.json` dependency block

```json
{
  "type": "module",
  "dependencies": {
    "hono": "^5.0.3",
    "hono-openapi": "^1.6.0",
    "@scalar/hono-api-reference": "^0.12.33",
    "@hono/swagger-ui": "^0.6.3",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "typescript": "^5.8.0",
    "@types/bun": "latest"
  }
}
```

> **Direct dependencies bundled by `hono-openapi@1.6.0`** (moved to regular `dependencies` in [`package.json#L50-L57`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/package.json#L50-L57)):
> - `@hono/standard-validator@^0.4.0`
> - `@standard-community/standard-json@^0.4.1`
> - `@standard-community/standard-openapi@^0.2.12`
> - `@standard-schema/spec@^1.0.0`
> - `openapi-types@^12.1.3`

---

## 2. Hono v5 Breaking Changes, Security Fixes & New Features

Reference: [`honojs/hono@v5.0.0`](https://github.com/honojs/hono/releases/tag/v5.0.0), [`v5.0.3`](https://github.com/honojs/hono/releases/tag/v5.0.3), and [`docs/MIGRATION.md`](https://github.com/honojs/hono/blob/046600606d8022e313104beba4afcc04a25ec2d3/docs/MIGRATION.md).

### Breaking changes in v5.0.0

1. **ESM-only**: CommonJS output is removed (`"type": "module"`). Node.js requires **>= 22.12** (where `require('hono')` loads ESM). TypeScript requires `moduleResolution` set to `"bundler"`, `"node16"`, or `"nodenext"` (`"node"` / `node10` cannot resolve subpaths like `hono/cookie`).
2. **Runtime adapters moved to separate `@hono/*` packages**:

| v4 Import (Removed) | v5 Package |
|---------------------|------------|
| `hono/bun` | `@hono/bun` |
| `hono/deno` | `@hono/deno` |
| `hono/cloudflare-workers` | `@hono/cloudflare-workers` |
| `hono/aws-lambda` | `@hono/aws-lambda` |
| `hono/lambda-edge` | `@hono/lambda-edge` |
| `hono/netlify` | `@hono/netlify` |
| `hono/service-worker` | `@hono/service-worker` |
| `hono/vercel` | `@hono/vercel` |

- Node.js continues to use `@hono/node-server`. New Ant runtime adapter: `@hono/ant`.
- `hono/cloudflare-pages` is removed with no replacement (use Workers with static assets).
- `hono/adapter` (`env()`, `getRuntimeKey()`) stays in `hono`.

3. **Removed deprecated APIs**:
   - `app.fire()` → `fire()` from `@hono/service-worker`
   - `app.mount()` → `mount()` from `hono/mount`
   - `c.req.matchedRoutes` / `c.req.routePath` → `matchedRoutes()` / `routePath()` from `hono/route`
   - `getColorEnabledAsync()` → `getColorEnabled(c.env)` from `hono/utils/color`
   - `toSSG()` legacy hooks (`beforeRequestHook` / `afterResponseHook` / `afterGenerateHook`) → `plugins` option (add `defaultPlugin()` explicitly when passing `plugins`)
   - `timingSafeEqual()` in `hono/utils/buffer` is now string-only.
4. **Safer defaults & stricter routing**:
   - `c.req.json()` returns `Promise<unknown>` (not `any`) — pass a generic type or use `c.req.valid('json')`.
   - `c.req.query()` / `c.req.queries()` without a key return `Record<string, string | undefined>` / `Record<string, string[] | undefined>`.
   - `c.json()` throws `TypeError` on non-JSON-serializable values (such as `undefined`, functions, symbols), matching `Response.json()`.
   - Non-`Error` throws route to `onError` wrapped in an `Error` (original value on `err.cause`).
   - Signed cookies now include the cookie name in the signature (v4 signed cookies fail verification in v5).
   - Route params named `__proto__` and optional params immediately after a wildcard (e.g. `/files/*/:name?`) are rejected.

### Security fixes in v5.0.3 (Dec 14, 2026)

- **GHSA-4g8q-x826-x59j (`TrieRouter` middleware bypass)**: Fixed `TrieRouter` failing to match middleware registered on a route ending with a constrained regexp parameter that can match `/` followed by a trailing slash.
- **GHSA-j3r2-rrfw-mq2r (`validator()` multi-media-type bypass)**: `validator('json')` / `validator('form')` now responds `400` instead of skipping body parsing when `Content-Type` contains more than one media type.
- **Path & SSG hardening**: `serveStatic()` rejects `..` segments and backslashes returned by `rewriteRequestPath` with `404`; `toSSG()` refuses to write through symlinks escaping the output directory.

### Notable new v5 features

- **`hono/handler` (experimental)**: `defineHandler()`, `defineMiddleware()`, and `composeHandlers()`. `defineHandler()` accepts Standard Schema targets (`param`, `query`, `json`, `form`, `header`, `cookie`, `body`, `response`) and returns JSON/HTML from plain return values.
- **Signals for Hono JSX (`hono/jsx/signal`, experimental)**: Fine-grained reactivity (`signal`, `computed`, `effect`, `batch`, `untracked`) in `hono/jsx/dom` and HonoX islands. Note that `JSX.IntrinsicElements` attributes are now typed as `T | SignalLike<T>`, so narrow `typeof props.href === 'string'` before calling string methods.
- **Hono CLI 1.0 (`@hono/cli`)**: Agent-first CLI that invokes your Hono app directly without starting a dev server and emits JSON (`npx @hono/cli agent-init`, `hono request /path`, `hono batch`, `hono routes`, `hono snapshot`, `hono diff`, `hono browse`).

---

## 3. Complete `app.ts` — Copy-Pasteable

```typescript
import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler, resolver, validator } from 'hono-openapi'
import { Scalar } from '@scalar/hono-api-reference'
import { swaggerUI } from '@hono/swagger-ui'
import { z } from 'zod'

// ───────────────────────────────────────────────────────────────
// 1. Schema definitions (Zod v4 — Standard Schema native)
// ───────────────────────────────────────────────────────────────

const QuerySchema = z.object({
  name: z.string().optional(),
})

const ResponseSchema = z.object({
  message: z.string(),
})

const JsonBodySchema = z.object({
  name: z.string(),
  age: z.number().int().min(0),
})

// ───────────────────────────────────────────────────────────────
// 2. Hono app with described routes
// ───────────────────────────────────────────────────────────────

const app = new Hono()

// Health check (no validation)
app.get('/health', (c) => c.json({ status: 'ok' }))

// A fully-documented route
app.get(
  '/hello',
  describeRoute({
    tags: ['Greetings'],
    summary: 'Say hello',
    description: 'Returns a greeting message',
    responses: {
      200: {
        description: 'Successful greeting',
        headers: {
          'X-Request-Id': {
            description: 'Trace identifier',
            schema: resolver(z.string().uuid()),
          },
        },
        content: {
          'application/json': {
            schema: resolver(ResponseSchema),
          },
        },
      },
    },
  }),
  validator('query', QuerySchema),
  (c) => {
    const query = c.req.valid('query')
    return c.json({ message: `Hello ${query.name ?? 'Hono'}!` })
  },
)

// A POST route with JSON body validation
app.post(
  '/users',
  describeRoute({
    tags: ['Users'],
    summary: 'Create a user',
    responses: {
      200: {
        description: 'User created',
        content: {
          'application/json': {
            schema: resolver(ResponseSchema),
          },
        },
      },
    },
  }),
  validator('json', JsonBodySchema),
  (c) => {
    const body = c.req.valid('json')
    return c.json({ message: `Created user ${body.name}` })
  },
)

// ───────────────────────────────────────────────────────────────
// 3. OpenAPI spec endpoint
// ───────────────────────────────────────────────────────────────

app.get(
  '/openapi.json',
  openAPIRouteHandler(app, {
    documentation: {
      info: {
        title: 'Hono API',
        version: '1.0.0',
        description: 'Example Hono API with OpenAPI',
      },
      servers: [
        { url: 'http://localhost:3000', description: 'Local server' },
      ],
    },
  }),
)

// ───────────────────────────────────────────────────────────────
// 4. Scalar API Reference UI
// ───────────────────────────────────────────────────────────────

app.get(
  '/scalar',
  Scalar({
    url: '/openapi.json',
    theme: 'saturn',
    pageTitle: 'Hono API Reference',
  }),
)

// ───────────────────────────────────────────────────────────────
// 5. Swagger UI (parallel mount)
// ───────────────────────────────────────────────────────────────

app.get(
  '/swagger',
  swaggerUI({
    url: '/openapi.json',
    title: 'Swagger UI',
  }),
)

// ───────────────────────────────────────────────────────────────
// 6. Bun canonical entrypoint
// ───────────────────────────────────────────────────────────────

export default app
```

---

## 4. `hono-openapi` (`1.6.0`) API Reference

### Import paths

**There is only one import path.** `hono-openapi` exports everything from its root:

```typescript
import {
  describeRoute,       // middleware to annotate a route with OpenAPI metadata
  describeResponse,    // attach response schemas directly to a handler
  validator,           // validation middleware (wraps @hono/standard-validator)
  resolver,            // wrap a Zod/Valibot/etc schema for responses, headers, webhooks
  openAPIRouteHandler, // serve the generated OpenAPI JSON document
  generateSpecs,       // programmatically generate the spec (for build-time caching)
  loadVendor,          // register a custom Standard Schema vendor converter
} from 'hono-openapi'
```

**Evidence** ([`src/index.ts#L1-L21`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/index.ts#L1-L21)):

```typescript
export { generateSpecs, openAPIRouteHandler } from "./handler.js";
export {
  describeResponse,
  describeRoute,
  loadVendor,
  resolver,
  validator,
} from "./middlewares.js";
export type * from "./types.js";
```

> **No subpath exports** such as `hono-openapi/zod` or `hono-openapi/valibot`. The package uses Standard Schema and auto-detects the validator vendor.

### `describeRoute()` middleware

Attach OpenAPI metadata to any Hono route. Use `resolver()` for response body schemas, response/encoding `headers` (added in `1.4.0`), `documentation.components.responses`, and `documentation.webhooks` (added in `1.6.0`).

```typescript
app.get(
  '/users/:id',
  describeRoute({
    tags: ['Users'],
    summary: 'Get user',
    description: 'Retrieve a single user by ID',
    responses: {
      200: {
        description: 'User found',
        headers: {
          'ETag': { schema: resolver(z.string()) },
        },
        content: {
          'application/json': {
            schema: resolver(UserSchema),
          },
        },
      },
      404: {
        description: 'User not found',
      },
    },
  }),
  handler,
)
```

**Evidence** ([`src/middlewares.ts#L300-L315`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/middlewares.ts#L300-L315), [`src/types.ts#L87-L128`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/types.ts#L87-L128)):

```typescript
export function describeRoute(spec: DescribeRouteOptions): MiddlewareHandler {
  const middleware: MiddlewareHandler = async (_c, next) => {
    await next();
  };
  Object.defineProperty(middleware, "name", {
    value: "describeRoute",
    configurable: true,
  });
  return Object.assign(middleware, {
    [uniqueSymbol]: { spec },
  });
}
```

### `validator()` middleware

Validates `query`, `json`, `param`, or `form` and **automatically** injects the request schema (and by default a `400` validation error response) into the OpenAPI document. No manual `requestBody` block in `describeRoute()` is required.

```typescript
validator('query', QuerySchema)     // ?name=foo
validator('json', JsonBodySchema)   // JSON body
validator('param', ParamSchema)     // /users/:id
validator('form', FormSchema)       // multipart/form-data or x-www-form-urlencoded
```

**Evidence** ([`src/middlewares.ts#L251-L293`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/middlewares.ts#L251-L293)).

### `openAPIRouteHandler()` and `GenerateSpecOptions` (`1.6.0`)

```typescript
app.get(
  '/openapi.json',
  openAPIRouteHandler(app, {
    documentation: {
      info: { title: 'Hono API', version: '1.0.0' },
      servers: [{ url: 'http://localhost:3000' }],
    },
    // 1.6.0 component & route options:
    ignoreClosedOutputs: true,        // share request component when output only adds additionalProperties: false
    composeOutputComponents: false,   // emit <Name>Output as allOf: [$ref: <Name>, patch] when output only narrows
    includeHiddenRoutes: false,       // set true for an internal spec that includes `hide: true` routes
    defaultValidationErrorResponse: true, // false or custom ResponseObject to override auto 400 docs
  }),
)
```

**Evidence**:
- [`src/handler.ts#L93-L111`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/handler.ts#L93-L111) (`openAPIRouteHandler`)
- [`src/types.ts#L182-L269`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/types.ts#L182-L269) (`GenerateSpecOptions`)

> **Closed output component sharing (`1.6.0`)**: Zod v4 emits `additionalProperties: false` on output schemas for stripping objects, causing `hono-openapi` to emit a separate `<Name>Output` component by default. Enable `ignoreClosedOutputs: true` to reuse the input component name when closure is the only difference, or `composeOutputComponents: true` to express narrowed output components as `allOf: [{ $ref }, patch]`.

> **Mount path convention**: `/openapi.json` is the most common. Some projects use `/openapi/spec.json` (e.g. [NamesMT/starter-monorepo](https://github.com/NamesMT/starter-monorepo/blob/main/apps/backend/src/openAPI.ts)).

---

## 5. `@scalar/hono-api-reference` (`0.12.33`) Setup

### Import path and exports

```typescript
import { Scalar } from '@scalar/hono-api-reference'
import type { ApiReferenceConfiguration, ServeConfiguration } from '@scalar/hono-api-reference'
```

> **Deprecated**: `apiReference` is still exported as an alias for `Scalar` ([`integrations/hono/src/index.ts#L1-L11`](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/integrations/hono/src/index.ts#L1-L11)).

### Middleware usage vs `Scalar.serve()`

Use `Scalar(...)` as route middleware when the spec is served separately, or `Scalar.serve(...)` to mount both the UI and JSON document from a single `app.route(...)` call:

```typescript
// Option A: Middleware pointing to an existing spec endpoint
app.get('/scalar', Scalar({
  url: '/openapi.json',
  theme: 'saturn',
  pageTitle: 'My API Docs',
}))

// Option B: Mount UI + JSON document together (serves /scalar and /scalar/openapi.json)
app.route(
  '/scalar',
  Scalar.serve({
    document: (c) => generateSpecs(app, { documentation: { info: { title: 'My API', version: '1.0.0' } } }, c),
    documentPath: '/openapi.json', // default; use '/asyncapi.json' for AsyncAPI
    theme: 'saturn',
  }),
)
```

**Evidence**: [`integrations/hono/src/scalar.ts#L74-L192`](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/integrations/hono/src/scalar.ts#L74-L192) (`scalarMiddleware`, `Scalar.serve`).

### Configuration options

The Hono middleware accepts the **universal Scalar configuration** plus HTML rendering overrides (`pageTitle`, `cdn`, `nonce`).

```typescript
app.get('/scalar', Scalar({
  // ── Source (required for middleware) ──
  url: '/openapi.json',          // URL to the OpenAPI spec

  // ── Appearance ──
  theme: 'saturn',               // 'alternate' | 'default' | 'moon' | 'purple'
                                 // | 'solarized' | 'bluePlanet' | 'deepSpace'
                                 // | 'saturn' | 'kepler' | 'elysiajs' | 'fastify'
                                 // | 'mars' | 'laserwave' | 'none'
  pageTitle: 'My API Docs',      // HTML <title>
  customCss: '.sidebar { ... }', // injected <style> block
  metaData: { title: '...' },    // SEO meta tags (unhead format)
  favicon: '/favicon.svg',

  // ── Behavior ──
  layout: 'modern',              // 'modern' | 'classic'
  darkMode: true,
  forceDarkModeState: 'dark',    // 'dark' | 'light'
  hideDarkModeToggle: false,
  hideModels: false,
  hideSearch: false,
  hideTestRequestButton: false,
  showOperationId: false,
  showSidebar: true,

  // ── Proxy / Server ──
  proxyUrl: 'https://proxy.scalar.com',
  baseServerURL: 'http://localhost:3000',
  servers: [{ url: 'http://localhost:3000' }],

  // ── CDN & CSP ──
  cdn: 'https://cdn.jsdelivr.net/npm/@scalar/api-reference',
  nonce: '...',                  // CSP nonce passed to renderApiReference

  // ── Advanced ──
  authentication: { ... },
  hiddenClients: ['unirest'],
  defaultHttpClient: { targetKey: 'js', clientKey: 'fetch' },
  plugins: [...],
  pathRouting: { basePath: '/reference' },
  mcp: { name: 'My MCP', url: '...' },
}))
```

**Evidence** (at [`scalar/scalar@5031386`](https://github.com/scalar/scalar/tree/5031386a9c152358f4d974f3d7459274822ebecb)):
- [Base configuration (`theme`, `proxyUrl`, etc.)](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/packages/types/src/api-reference/base-configuration.ts#L18-L183)
- [HTML rendering configuration (`pageTitle`, `cdn`)](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/packages/types/src/api-reference/html-rendering-configuration.ts#L8-L23)
- [Source configuration (`url`, `content`)](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/packages/types/src/api-reference/source-configuration.ts#L9-L115)
- [Full API reference configuration](https://github.com/scalar/scalar/blob/5031386a9c152358f4d974f3d7459274822ebecb/packages/types/src/api-reference/api-reference-configuration.ts#L31-L573)

### Dynamic configuration (request-aware)

```typescript
app.get('/scalar', Scalar((c) => ({
  url: '/openapi.json',
  proxyUrl: c.env.ENVIRONMENT === 'development'
    ? 'https://proxy.scalar.com'
    : undefined,
})))
```

---

## 6. `@hono/swagger-ui` (`0.6.3`) Setup

### Import path and exports

```typescript
import { swaggerUI } from '@hono/swagger-ui'
import type { SwaggerUIOptions } from '@hono/swagger-ui'
```

**Evidence** ([`packages/swagger-ui/src/index.ts#L101-L102`](https://github.com/honojs/middleware/blob/49b931c7f143e24c5879ae9ab8cf8f613999d0fc/packages/swagger-ui/src/index.ts#L101-L102)):

```typescript
export { middleware as swaggerUI, SwaggerUI }
export type { SwaggerUIOptions }
```

### Mount path convention

- `/swagger` — explicit
- `/ui` — used in Hono official examples
- `/docs` — generic

### Configuration options

```typescript
app.get('/swagger', swaggerUI({
  url: '/openapi.json',          // URL to the OpenAPI spec
  title: 'Swagger UI',           // HTML page title
  version: 'latest',             // Swagger UI CDN version
  baseUrl: 'https://unpkg.com',  // optional custom CDN mirror
  // Multi-spec switcher (0.6.3 automatically loads SwaggerUIStandalonePreset + StandaloneLayout):
  // urls: [{ url: '/v1/openapi.json', name: 'v1' }, { url: '/v2/openapi.json', name: 'v2' }],
}))
```

**Evidence** ([`packages/swagger-ui/src/index.ts#L43-L99`](https://github.com/honojs/middleware/blob/49b931c7f143e24c5879ae9ab8cf8f613999d0fc/packages/swagger-ui/src/index.ts#L43-L99)). In `0.6.3`, passing `urls` automatically enables `SwaggerUIStandalonePreset` and `StandaloneLayout` so the top-bar definition selector works without manual `presets`/`layout` configuration.

---

## 7. Bun Runtime Entrypoint & Adapters

### Canonical shape for `bun run`

```typescript
import { Hono } from 'hono'

const app = new Hono()
// ... routes ...

export default app
```

### Custom port

```typescript
export default {
  port: 3000,
  fetch: app.fetch,
}
```

### Bun-specific helpers in Hono v5

Static file serving, WebSocket upgrades, and SSG helpers moved from `hono/bun` to `@hono/bun`:

```bash
bun add @hono/bun
```

```typescript
import { serveStatic } from '@hono/bun'
```

### `package.json` scripts for Bun

```json
{
  "scripts": {
    "dev": "bun run --hot src/index.ts",
    "start": "bun run src/index.ts",
    "build": "tsc --noEmit"
  }
}
```

---

## 8. OpenAPI Version (3.1.0 & Conditional 3.2.0)

In `hono-openapi@1.6.0`, `resolveOpenAPIVersion()` automatically selects the OpenAPI version based on the surviving operations:

- Defaults to **`3.1.0`** when no `QUERY` operations are present.
- Automatically upgrades to **`3.2.0`** when any HTTP `QUERY` operation exists in `paths`, `webhooks`, `components.pathItems`, or `callbacks`.
- Preserves an explicit `documentation.openapi` version, throwing an error if an explicit version below `3.2` is configured while a `QUERY` operation remains.

**Evidence** ([`src/version.ts#L1-L58`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/version.ts#L1-L58)):

```typescript
return explicit ?? (query ? "3.2.0" : "3.1.0");
```

> If you need OpenAPI 3.0.x, pass `documentation: { openapi: '3.0.3', ... }` and avoid 3.1/3.2-only schema features, or post-process the generated spec.

---

## 9. Zod v3 vs Zod v4

| Feature | Zod v3 | Zod v4 (`^4.6.7`) |
|---------|--------|-------------------|
| Standard Schema | ❌ No | ✅ Yes (native) |
| `hono-openapi` extra deps | `zod-openapi@4` | None |
| Import path | `import { z } from 'zod'` | `import { z } from 'zod'` (or `zod/v4` for explicit) |

**For Zod v3 users**, install the compatibility layer:

```bash
npm install zod-openapi@4
```

**For Zod v4 users** (recommended), no extra packages are needed. `z.date()` is automatically converted to `{ type: 'string', format: 'date-time' }` via `zodV4DateOverride` ([`src/middlewares.ts#L65-L73`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/middlewares.ts#L65-L73)). If Zod v4's closed output objects produce unwanted `<Name>Output` duplicate components, set `ignoreClosedOutputs: true` in `openAPIRouteHandler()`.

---

## 10. Real-World Example

**NamesMT/starter-monorepo** — a public monorepo starter using `hono-openapi` + `@scalar/hono-api-reference` together:

- File: [`apps/backend/src/openAPI.ts`](https://github.com/NamesMT/starter-monorepo/blob/main/apps/backend/src/openAPI.ts)
- Pattern: mounts spec at `/openapi/spec.json` and Scalar UI at `/openapi/ui`

```typescript
import type { Hono } from 'hono'
import { Scalar } from '@scalar/hono-api-reference'
import { openAPIRouteHandler } from 'hono-openapi'

export function setupOpenAPI(app: Hono<any, any>, prefix = '/openapi') {
  app.get(
    `${prefix}/spec.json`,
    openAPIRouteHandler(app, {
      documentation: {
        info: {
          title: `starter-monorepo's backend`,
          version: '1.0.0',
          description: 'My amazing API',
        },
      },
    }),
  )

  app.get(
    `${prefix}/ui`,
    Scalar({
      theme: 'deepSpace',
      url: `${prefix}/spec.json`,
    }),
  )
}
```

---

## 11. Common Pitfalls

1. **Importing runtime adapters from `hono/bun`, `hono/deno`, `hono/cloudflare-workers`, etc.**
   Removed in Hono v5. Install and import from `@hono/bun`, `@hono/deno`, `@hono/cloudflare-workers`, `@hono/vercel`, etc.
2. **Peer dependency mismatch between `hono@5` and `hono-openapi@1.6.0`**
   `hono-openapi@1.6.0` still declares `"peerDependencies": { "hono": "^4.11.2" }`. Expect a peer-dep warning (or configure a package-manager peer override) until `hono-openapi` widens its peer range.
3. **Treating `c.req.json()` as `any` or calling `c.json(undefined)` in Hono v5**
   `c.req.json()` now returns `Promise<unknown>` (use `validator('json', schema)` + `c.req.valid('json')` or pass an explicit generic), and `c.json(undefined)` throws `TypeError`.
4. **Using `openAPISpecs` instead of `openAPIRouteHandler`**
   Older guides use `openAPISpecs` — the current export name is `openAPIRouteHandler` ([`src/index.ts#L1`](https://github.com/rhinobase/hono-openapi/blob/d3bbbb3cc356ba202d31f3d7abd43239918be869/src/index.ts#L1)).
5. **Importing from `hono-openapi/zod`**
   There are **no subpath exports**. Always import from `hono-openapi` directly.
6. **Using `@hono/zod-openapi` when `hono-openapi` is intended**
   `hono-openapi` is the middleware-based Standard Schema package; `@hono/zod-openapi` is a separate wrapper class (`OpenAPIHono`).
7. **Swagger UI `spec` option**
   `@hono/swagger-ui` does **not** accept a `spec` option to embed a document inline — pass `url` or `urls`. For inline/programmatic documents, use `Scalar({ content })` or `Scalar.serve({ document })`.

---

## 12. Quick Start Commands

```bash
# 1. Create project
mkdir my-api && cd my-api
bun init -y

# 2. Install dependencies
bun add hono@^5.0.3 hono-openapi@^1.6.0 @scalar/hono-api-reference@^0.12.33 @hono/swagger-ui@^0.6.3 zod@^4.6.7

# 3. Add TypeScript (and @hono/bun if you need serveStatic / WebSocket helpers)
bun add -d typescript @types/bun

# 4. Write app.ts (copy from section 3 above)
# 5. Run (or test without starting a dev server via `npx @hono/cli request /health`)
bun run --hot app.ts
```

Endpoints after startup:
- `GET /health` — health check
- `GET /hello?name=world` — documented route with header + response schemas
- `POST /users` — validated JSON body route
- `GET /openapi.json` — raw OpenAPI 3.1.0 (or 3.2.0 when `QUERY` operations exist) spec
- `GET /scalar` — Scalar API Reference UI
- `GET /swagger` — Swagger UI
