# @croco/meta-vite

Croco-native Vite buffered SSR meta-framework. Croco의 유일한 SSR 엔진입니다. 모든 서버 렌더링 페이지는 `@croco/meta-vite`를 통해 제공됩니다.

## Installation

```bash
pnpm add @croco/meta-vite
```

Requires Vite `>=6.4.3 <7` and React 19+.

Redis-backed ISR is an optional integration:

```bash
pnpm add ioredis
```

## Features

- **SSR**: Server-side rendering with React 19, head metadata injection, XSS-safe HTML shell
- **`rsc` mode (real React Flight)**: two render paths share one negotiation contract.
  - **Production build (recommended on Node)**: `loadRscBuild()` loads a
    `@vitejs/plugin-rsc` build into a worker thread of its own, and `RenderServer`
    renders through the built `rsc` and `ssr` entries there. One worker serves every
    request for that build; no process is spawned per request. Client islands
    hydrate from the Flight bytes streamed into the document, before late
    Suspense boundaries resolve, and both
    representations are sent with `cache-control: private, no-store`. See
    [Node RSC production build](#node-rsc-production-build).
  - **Isolated encoder (routes with `componentRef`, no build passed)**: the official encoder
    (`react-server-dom-webpack/server.node`) runs in a `react-server` child
    process **per request**; `RenderServer.handleRsc()` decodes with
    `react-server-dom-webpack/client` and renders HTML with `react-dom/server`.
    It cannot decode client islands (unresolved client references fail with 400)
    and refuses host context beyond `{ platform: "node" }`.

  HTML (`/page`) and Flight (`/page.rsc` or
  `Accept: text/x-component`) are negotiated on one path with distinct
  representations (`text/html` vs `text/x-component`) and manifest-version
  headers; mismatched client manifests fail with
  `RscClientManifestMismatchProblem` (400) instead of mixing
  representations. Unsupported Flight server references fail with
  `RscServerReferenceNotSupportedProblem` (501). `examples/rsc-node-example`
  and the `node-meta-vite-rsc` create-croco-app profile use the production build path.

- **SSG**: Static site generation at build time (`prerenderSsgRoutes`)
- **ISR**: TTL-only incremental static regeneration via CacheStore. `InMemoryCacheStore` for local/single-process, `RedisCacheStoreAdapter` for production durable caching (extends `AbstractCacheStoreAdapter`), and runtime support diagnostics for durable production claims
- **API Co-location**: Define API routes alongside page routes with `defineApiRoute()`. Compose pages and APIs under a single fetch handler using `createMetaFetchHandler`'s `apiRoutes` option
- **Server Actions**: `createServerAction()` for form POST handling with Zod validation. `createServerActionRegistry()` scopes actions for tests, HMR, and multi-app runtimes, while `createServerActionHandler()` integrates with the `apiRoutes` dispatch pipeline
- **Route Manifest**: `createMetaViteRouteManifestFromRegistry()` emits deterministic build artifacts for page routes, API routes, server actions, component references, revalidation, and runtime capability requirements
- **Frontend Action Manifest**: `createMetaViteFrontendActionManifestFromRegistry()` emits the shared action manifest for registered server actions, declared Problems, schema references, and invalidation hints
- **Provider adapters**: Cloudflare Workers, AWS Lambda, Node.js with API-first/page-fallback composition
- **Vite 6 plugin**: `crocoMetaVitePlugin` with client/ssr environment configuration (`rsc` opt-in via `{ rsc: true }` + optional `@vitejs/plugin-rsc` peer)

## Quick Start

### 1. Define routes

```typescript
import { defineRoute, RouteRegistry } from "@croco/meta-vite";
import { RenderServer } from "@croco/meta-vite";

const registry = new RouteRegistry();
registry.register(
  defineRoute({
    path: "/",
    component: HomePage,
    mode: "ssr",
  }),
);
```

### 2. Compile and render

```typescript
const server = new RenderServer(registry.compile());
const response = await server.handle(new Request("https://example.com/"));
```

### 3. Deploy

```typescript
import { createMetaFetchHandler } from "@croco/meta-vite";

const handler = createMetaFetchHandler({
  pageHandler: server,
});

// Node: serve({ fetch: handler })
// Cloudflare: export default { fetch: handler }
// Lambda: createLambdaComposedHandler(...)
```

### 4. SSR Page + API Route (combined)

The `apiRoutes` option accepts `/api` and paths under `/api/`. Registration, route manifest
creation, and fetch handler creation reject other paths with
`CROCO_META_VITE_API_ROUTE_PREFIX_REQUIRED`, including the route path and HTTP method.
A route registered at `/api` can handle `/api/*`; a request to exactly `/api` still follows
the page handler flow. For paths outside this namespace, use the legacy `apiHandler` or
provider adapter `apiHandlers.match`.

```typescript
import {
  defineRoute,
  defineApiRoute,
  RouteRegistry,
  RenderServer,
  createMetaFetchHandler,
} from "@croco/meta-vite";

// Page route
const registry = new RouteRegistry();
registry.register(
  defineRoute({
    path: "/",
    component: HomePage,
    mode: "ssr",
  }),
);

// API routes
const apiRoutes = [
  defineApiRoute({
    path: "/api/hello",
    method: "GET",
    handler: async (request: Request): Promise<Response> => {
      return new Response(JSON.stringify({ message: "Hello from API!" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  }),
  defineApiRoute({
    path: "/api/users",
    method: "POST",
    handler: async (request: Request): Promise<Response> => {
      const body = await request.json();
      return new Response(JSON.stringify({ created: body }), { status: 201 });
    },
  }),
];

// Compose pages and APIs under a single handler
const server = new RenderServer(registry.compile());
const handler = createMetaFetchHandler({
  apiRoutes,
  pageHandler: server,
});

// /api/* → API routes, /* → SSR pages
const response = await handler(new Request("https://example.com/api/hello"));
```

### Shell-First Streaming SSR

Critical shells stream first; deferred regions resolve later through React Suspense:

```typescript no-check
import { defineRoute, RenderServer, RouteRegistry } from "@croco/meta-vite";

const registry = new RouteRegistry();
registry.register(
  defineRoute({
    path: "/pdp",
    component: ProductPage,
    mode: "ssr",
    // Decided before headers commit: 404/redirect/critical 5xx.
    resolveShell: async ({ request }) => {
      const product = await lookupProduct(request);
      if (!product) {
        return { kind: "notFound" };
      }
      return { kind: "render" };
    },
    // Non-critical regions render behind Suspense after the shell flushes.
    // Loaders receive the per-request `{ request, context, signal }` input so
    // parallel fetches and cancellation never mix tenant/auth data.
    regions: [{ id: "recommendations", loader: ({ signal }) => fetchRecommendations(signal) }],
    stream: { deadlineMs: 10_000, regionTimeoutMs: 5_000, maxBufferedBytes: 65_536 },
  }),
);

const server = new RenderServer(registry.compile());
```

Node and Cloudflare Workers pipe the shell-first stream. Lambda buffers the
complete HTML before returning. The `x-croco-delivery` header reports the delivery
mode and host. After headers commit, a region error keeps the fallback in the
body and is reported through `console.error`.

See [Place a typed region inside the page](#place-a-typed-region-inside-the-page) for a page-defined layout and fallback.

For shell-first routes, `Server-Timing` reports `shell;dur=<milliseconds>, regions`.
The shell measurement starts before `resolveShell` and ends when React's shell
is ready. It includes the shell decision and component loader on all three hosts.
Lambda samples the same milestone before buffering the rest of the HTML. The
renderer appends these metrics to any existing timing entries. When the clock
cannot provide a usable measurement, the `shell` entry omits `dur`. In deployed
Workers, the clock advances on I/O. A zero delta there leaves the duration
unmeasured, and a positive delta reflects the I/O-observable interval.
[Cloudflare Workers timing documentation](https://developers.cloudflare.com/workers/runtime-apis/performance/)

The `regions` header entry does not carry a duration. The server-side
`stream.onSettle` callback can report `regionsDurationMs` from the first region
load to final settlement. If delivery fails after all regions settle, the
callback can still report that measurement alongside the outcome. A callback
failure is logged and the response continues.

`streaming-response` is reported in the route manifest only for SSR pages with
declared regions. Plain SSR pages remain on the buffered render path.

Buffered and shell-first SSR share the same `head()` projection. A head callback
is evaluated once per rendered request, before the shell commits, and its
validated `publicPage` metadata preserves language, robots, revision, alternates
and JSON-LD alongside title, description, OpenGraph title and canonical URL.
The initial streamed head does not wait for deferred regions; Lambda's buffered
delivery includes the same metadata. Keep metadata and critical body facts bound
to the same request-owned source snapshot. `createPublicPageHandler` continues to
resolve publication/access before buffered SSR with `private, no-store`; this
head projection does not add public-page handling to RSC, SSG or ISR caches.

## Route Manifest

Use the route manifest build helper when CI, docs, deployment tooling, or admin surfaces need a
stable artifact instead of runtime reflection:

```typescript
import {
  createMetaViteRouteManifestFromRegistry,
  serializeMetaViteRouteManifest,
} from "@croco/meta-vite";

const manifest = createMetaViteRouteManifestFromRegistry({
  routeRegistry: registry,
  serverActionRegistry,
});

const json = serializeMetaViteRouteManifest(manifest);
```

Stable public contract fields are `schemaVersion`, page `path`, `mode`, `componentRef`,
`revalidateMs`, page `runtimeCapabilities`, page `runtimeRequirements`, API route `path` and
`method`, and server action `name`, `path`, `method`, declared input/output schema presence, and
declared Problem contracts. `order` fields are diagnostic canonical-sort evidence and should not
be used as a routing API. Handler functions, React components, and Zod schema objects are not
serialized into the manifest. Page routes without `componentRef` fail manifest generation with
`CROCO_META_VITE_ROUTE_MANIFEST_COMPONENT_REF_REQUIRED`.

## Frontend Action Manifest

Use the frontend action manifest when generated apps, CI, or LLM tooling need to inspect what
server actions can do without importing runtime handlers:

```typescript
import {
  createMetaViteFrontendActionManifestFromRegistry,
  writeMetaViteFrontendActionManifest,
} from "@croco/meta-vite";

const manifest = createMetaViteFrontendActionManifestFromRegistry({
  serverActionRegistry,
});

await writeMetaViteFrontendActionManifest(manifest, "dist/frontend-action-manifest.json");
```

When the same workspace also generates REST RPC actions, pass this manifest through
`GenerateClientOptions.frontendActionManifestInputs` and let `@croco/rpc-codegen` write the one
combined artifact. The RPC codegen README contains the complete single-writer example.

Server actions can declare cache invalidation hints that are emitted to both the route manifest and
the shared `croco.frontend-action-manifest.v1` artifact:

```typescript
createServerAction({
  name: "signup",
  invalidates: [{ kind: "query-key-prefix", target: "session", reason: "signup accepted" }],
  handler: async () => ({ ok: true, data: { ok: true } }),
});
```

Use `checkMetaViteFrontendActionManifestFile()` in CI to compare a committed manifest with the
current server-action registry without rewriting the file.

## Route Modes

| Mode | Description                                                                                                         | Revalidate             |
| ---- | ------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| ssr  | Server-side render every request                                                                                    | N/A                    |
| ssg  | Static pre-render at build time                                                                                     | N/A                    |
| isr  | TTL-based revalidation with CacheStore                                                                              | `revalidate` (seconds) |
| rsc  | Real React Flight encode → SSR decode → HTML stream; negotiated Flight bytes on `.rsc` / `Accept: text/x-component` | N/A                    |

`mode` records the requested route mode. `runtimeCapabilities` records the implementation's
capabilities; `rsc` routes report Flight-backed rendering (`react-server-components`
through the official encoder/decoder pair). Its
`runtimeRequirements` retains the requested React Server Components requirement, which the
Flight implementation satisfies via the supported `@vitejs/plugin-rsc@0.5.38` +
`react-server-dom-webpack@19.3.1` stack (React/ReactDOM 19.3.1; see the pinned
lockfile entries and `examples/rsc-node-example/scripts/check-versions.mjs`).
A `Response` body alone does not prove progressive rendering.

Profiles requiring page capabilities must pass `requiredCapabilities` to
`createMetaViteRouteManifest()` or `createMetaViteRouteManifestFromRegistry()`.
For example, `requiredCapabilities: ["react-server-components", "streaming-response"]`
fails before manifest emission with `MetaViteUnsupportedCapabilityProblem`
(`meta-vite/unsupported-render-capability`, status 501, route path and capability extensions).
Omitting requirements keeps the declared Flight implementation; it does not certify
streaming beyond the Flight→SSR decode path in `RenderServer`. The Node
production-build proof lives in `examples/rsc-node-example` (#2835); SSR
shell-first streaming shipped in #2836.
Adapter preservation of externally supplied streams is a separate capability from page rendering.

## Provider Adapters

- **Cloudflare**: `createCloudflareComposedHandler({ apiHandlers, pageHandler })` — API-first, page fallback. Uses `RuntimeContext.platform: 'cloudflare'`.
- **Lambda**: `createLambdaComposedHandler({ apiHandlers, pageHandler })` — API Gateway v2/v1 event conversion. Returns a buffered, JSON-serializable `LambdaProxyResponse` (no streaming).

Both `createLambdaHandler()` and `createLambdaComposedHandler()` return Lambda callbacks whose
result is `Promise<LambdaProxyResponse>`, rather than a Web `Response`. Read `statusCode`, `headers`
and `body` from the result; callers that previously used `.text()` or `.json()` must read `body`
(and decode base64 when `isBase64Encoded` is true). The callback consumes the complete body before
returning and rejects if that read fails. Payload 2.0 uses `cookies`; payload 1.0 and legacy events
without a version use `multiValueHeaders['set-cookie']`. Binary, compressed and invalid UTF-8 bodies
use base64 without changing their bytes. API Gateway REST APIs must configure binary media types
for binary delivery. This buffered contract does not provide Lambda response streaming or establish
live AWS deployment certification.

- **Node**: `createNodeComposedHandler({ apiHandlers, pageHandler, origin })` — Returns `{ fetch }` for `@hono/node-server` or Node.js `http.createServer`.
  Node HTTP servers build `request.url` from the client's `Host` header or an absolute request target.
  Pass the public `origin` (also accepted by `createNodeHandler(handler, { origin })`): a request for
  another host is refused with `meta-vite/node-request-origin-mismatch` (400) instead of reaching your
  components, and an accepted request is rewritten to that origin. Only the host is compared, because
  the server decides the scheme from its socket, so a proxy that ends TLS can forward plain HTTP while
  components still see `https://…`. Health probes must send the public host.

### Node RSC production build

Build with `crocoMetaVitePlugin({ rsc: true })` and `@vitejs/plugin-rsc`, keeping its default
`dist/rsc`, `dist/ssr` and `dist/client` layout and the root Vite `base`. Each entry uses a
meta-vite helper, and the official plugin functions are passed in because they only resolve inside
the Vite build:

```tsx no-check
// src/entry.rsc.tsx — bundled under the react-server condition
import { renderToReadableStream } from "@vitejs/plugin-rsc/rsc";
import { defineRscServerEntry } from "@croco/meta-vite/rsc/server";
export default defineRscServerEntry({
  renderToReadableStream,
  routes: [{ path: "/", component: HomePage, head: () => ({ title: "Home" }) }],
});

// src/entry.ssr.tsx
import { renderToReadableStream } from "react-dom/server";
import { createFromReadableStream, getClientEntryUrl } from "@vitejs/plugin-rsc/ssr";
import { defineRscSsrEntry } from "@croco/meta-vite/rsc/ssr";
export default defineRscSsrEntry({
  createFromReadableStream,
  getClientEntryUrl,
  renderToReadableStream,
});

// src/entry.browser.tsx — hydrate from the streamed payload, refresh with the handshake
import { createRscBrowserFlightHeaders, readRscInitialFlight } from "@croco/meta-vite/rsc/browser";
```

The server loads the build once and serves it with the existing adapters:

```ts no-check
import { serve } from "@hono/node-server";
import {
  RenderServer,
  createNodeComposedHandler,
  createRscAssetHandler,
  loadRscBuild,
} from "@croco/meta-vite";

const build = await loadRscBuild({ outDir: new URL("./dist/", import.meta.url) });
const renderServer = new RenderServer([...build.routes], { build });
const app = createNodeComposedHandler({
  origin: "https://shop.example",
  apiHandlers: [createRscAssetHandler(build)],
  pageHandler: (request, context) => renderServer.handle(request, context),
});
serve({ fetch: app.fetch, port: 3000 });
```

Each build runs in a worker thread of its own. plugin-rsc registers its module loaders on
`globalThis`, so builds of different apps loaded into one thread would resolve each other's client
components; separate workers keep apps apart, and one process can serve several builds. Values
cross that thread boundary as plain data:

- Pass server-validated values (tenant, user, experiment decisions) through the `RuntimeContext`
  argument of `renderServer.handle()`, never from client headers. The context must be plain data
  (primitives, arrays, plain objects); a function, class instance, getter or cycle is refused with
  `meta-vite/rsc-build-value-unsupported` instead of being cloned into something else.
- Server components receive the request URL, method and headers; the body is not carried.
- `head()` runs once when the build loads, so route metadata is static per build.
- The request's abort signal and a cancelled response body stop both the Flight and the HTML render
  in the worker. A worker that exits fails its in-flight renders and every later render with
  `meta-vite/rsc-build-worker-unavailable`; `build.close()` does the same and stops the worker.
  `build.closed` settles with that Problem, so a server can exit and let its supervisor restart it.
- A document request writes its Flight rows into the HTML as they arrive, as base64
  `<script type="application/json" data-croco-rsc-flight>` blocks placed only between whole React
  flushes and after the shell, and ends them with an `end` block. `defineRscSsrEntry()` passes the
  client entry to React as a bootstrap module, which React writes as an `async` script right after
  the shell. The browser entry therefore runs while late boundaries are still pending, and
  `readRscInitialFlight()` hands the decoder each block as the parser reaches it: the shell and its
  client islands hydrate and respond before a slow boundary resolves, and that boundary fills in
  later without remounting them. The reader tracks blocks by identity, so a hydration mismatch that
  makes React empty `#root` does not lose rows. A document that ends without the `end` block, or a
  block that cannot be decoded, fails the stream with `meta-vite/rsc-initial-flight-incomplete`. Base64 keeps binary rows (typed arrays, `ArrayBuffer`)
  unchanged and cannot close its script element. The blocks are data, not script, so they add no
  CSP requirement; React's own streaming Suspense still writes inline scripts. A Flight request
  streams one chunk per pull.
- The build path sets no render deadline of its own; the isolated encoder's 30-second timeout does not
  apply. Bound slow data sources inside server components.

Server work that must share module state with rendering (a cache the pages fill, an experiment
bridge) is declared as `actions` in `defineRscServerEntry()` and called with
`build.invokeAction(name, input, { request, context })`. Input must be plain data; the result is
structured-cloned without that check, so return plain data. Unknown names fail with `meta-vite/rsc-build-action-not-found`; a throwing action
or render fails with `meta-vite/rsc-build-worker-failed`, whose response carries only the code.

`loadRscBuild()` fails at startup with `meta-vite/rsc-build-invalid` when an entry or the client
build record is missing, an entry was not created by the helpers, the record does not match its
build id, or the SSR build references a client entry the client build does not contain (client and
server built separately). `RenderServer` refuses to start with `meta-vite/rsc-route-not-in-build`
when a host `rsc` route is not declared by the build.

The default isolated RSC encoder forwards the Node adapters' platform-only context
(`{ platform: "node" }`) to the server component alongside its request. URL, method and headers
remain request-specific. The payload copies the validated Node literal without invoking host
property getters or JSON serialization hooks. Additional context fields, including `env`,
`executionContext`, `event` and `lambdaContext`, are refused with
`meta-vite/rsc-flight-context-unsupported` before encoding. They are never serialized or silently
removed. This also applies to JSON-compatible host values.
Lambda and Workers RSC host integration remains unverified; the isolated encoder requires a Node
child process and does not accept those platforms' contexts.

## Production Runtime Matrix

Detailed promotion gates live in [Presentation Runtime Support](../docs/src/content/docs/en/reference/presentation-runtime-support.md). The package-level support contract is:

| Capability        | Node                                                                                                                                                                                                                                        | Lambda                                                                                                    | Cloudflare Workers                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| SSR pages         | Supported through `createNodeComposedHandler()` and `RenderServer`.                                                                                                                                                                         | Supported through `createLambdaComposedHandler()` with API Gateway event conversion.                      | Supported through `createCloudflareComposedHandler()` and `@croco/frontend-cloudflare`.                 |
| SSG routes        | Supported at build time through `prerenderSsgRoutes()`.                                                                                                                                                                                     | Supported before Lambda packaging as static output.                                                       | Supported before Worker asset upload as static output.                                                  |
| ISR routes        | v1 exact-key TTL. Use `RedisCacheStoreAdapter` or another durable `IsrCacheStore` for production persistence.                                                                                                                               | v1 exact-key TTL. In-memory cache is warm-container only; use durable storage for production persistence. | v1 exact-key TTL only when a Worker-safe `IsrCacheStore` is supplied. In-memory cache is isolate-local. |
| RSC routes        | Real React Flight (`@vitejs/plugin-rsc@0.5.38` + `react-server-dom-webpack@19.3.1`, React 19.3.1) on Node; `loadRscBuild()` renders in a worker thread per build, HTML/Flight negotiated per request. Example: `examples/rsc-node-example`. | Buffered RSC path not verified on Lambda — declare only after a real host-contract check.                 | Buffered RSC path not verified on Workers — declare only after a real host-contract check.              |
| Server actions    | Supported through `createServerActionHandler()`.                                                                                                                                                                                            | Supported after Lambda request conversion.                                                                | Supported with Cloudflare `RuntimeContext` propagation.                                                 |
| API routes        | API-first/page-fallback composition.                                                                                                                                                                                                        | API-first/page-fallback composition.                                                                      | API-first/page-fallback composition or Worker service bindings.                                         |
| Streaming         | Fetch `Response` streams are preserved by the fetch surface.                                                                                                                                                                                | Not supported by this adapter; responses are buffered.                                                    | Supported for streaming `Response` bodies.                                                              |
| Cache persistence | In-memory is local/single-process only; Redis is the shipped durable adapter.                                                                                                                                                               | In-memory is warm-container only; Redis is the shipped durable adapter.                                   | No shipped durable Worker cache adapter. Supply a Worker-safe store before claiming durable ISR.        |

Smoke evidence: `pnpm --filter @croco/meta-vite test` covers durable Node and Lambda ISR through
`RedisCacheStoreAdapter`, Workers durable-claim boundaries, in-memory local-only behavior, cacheable
request rules, `2xx`-only response caching, and `getOrSet()` singleflight behavior.

## ISR v1 Contract

`@croco/meta-vite` intentionally keeps ISR v1 as exact-key TTL caching:

- cacheable requests are `GET` or `HEAD` without `Authorization` or `Cookie`;
- only `2xx` responses are cached;
- concurrent same-key misses rely on the cache store's `getOrSet()` singleflight behavior;
- responses with any nonempty `Vary` token bypass storage and reuse, including entries from older
  writers. During an initial fill, concurrent waiters render their own negotiated response.
  Empty `Vary` retains TTL caching.
- responses with `Cache-Control: no-cache` (including field-qualified directives) are returned to
  the requesting caller and are never stored or reused by ISR. During an initial fill, concurrent
  waiters render independently. Previously stored entries are bypassed until they expire. ISR does
  not perform conditional revalidation.
- responses with `Set-Cookie` or `Cache-Control: private` or `no-store` also bypass shared storage
  and reuse. During an initial fill, concurrent waiters render their own responses.
- a response that ISR stores is returned only after its body has been read to the end, so a cache miss
  returns once the whole body is ready instead of streaming it. The body is held in memory while it is
  read. Responses that ISR does not store are returned without waiting for their bodies.
- nothing is stored when the body fails or the request that started the fill disconnects before the body
  ends. That request receives a 503 with `Cache-Control: no-store`.
- if the request that started the fill disconnects and the renderer returns 503, or the body of that fill
  does not complete, live waiters can join one replacement cache attempt. A live replacement owner
  retains its own response. Other callers can only share a cacheable replacement result; if it is
  cancelled or cannot be shared, they receive a 503 with `Cache-Control: no-store`.
- `InMemoryCacheStore` is for local, development, or single-process deployments only;
- `RedisCacheStoreAdapter` is the shipped durable adapter for Node and Lambda;
- `createDurableIsrCacheProfile()` only reports non-local stores as durable; known `InMemoryCacheStore`
  instances remain local and produce durable-claim diagnostics;
- `evaluateIsrRuntimeSupport()` returns deterministic diagnostics before a deployment claims durable ISR;
- pattern invalidation is available only through durable adapters that explicitly expose it, such as the Redis adapter.

The Redis adapter stores response bytes as base64 in a versioned JSON entry and preserves `null` bodies
separately from empty bodies, including `204`, `205`, and `304` responses. Status, status text, and headers
are restored with the body. Invalid JSON, malformed entries, and unknown format versions are cache misses;
Redis command failures still reject the operation.

Keys use `<prefix>response-v1:<key>` (default prefix `isr:`). Unversioned text entries are ignored because
their original bytes cannot be recovered reliably. Old and new deployments read and write separate keys;
single-key deletion and new-adapter pattern invalidation use the versioned namespace. A legacy broad pattern
such as `invalidatePattern("*")` also matches and evicts versioned keys beneath the same prefix. A rollout
starts with a cold cache, and legacy invalidation can cause additional cache misses.
Old entries expire under their existing TTL; entries written without a TTL remain until explicitly removed.
Rolling back uses the old namespace again and can reuse its remaining entries, so coordinate invalidation
across deployments or use a fresh caller-supplied prefix when old entries must not reappear. No data migration
or automatic legacy cleanup runs.

### Durable ISR Readiness

Use runtime support profiles before enabling production durable ISR:

```typescript
import { RedisCacheStoreAdapter } from "@croco/meta-vite/isr/adapters";
import { createDurableIsrCacheProfile, evaluateIsrRuntimeSupport } from "@croco/meta-vite";

const cache = createDurableIsrCacheProfile(new RedisCacheStoreAdapter(redis), {
  label: "RedisCacheStoreAdapter",
});
const report = evaluateIsrRuntimeSupport({
  runtime: "node",
  cache,
  requireDurable: true,
});

if (!report.supported) {
  throw new Error(report.diagnostics.map((diagnostic) => diagnostic.code).join(", "));
}
```

Recovery diagnostics:

| Code                                      | Meaning                                                                                | Recovery                                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `CROCO_META_VITE_ISR_LOCAL_CACHE_ONLY`    | The configured cache is local to one process, warm container, or Worker isolate.       | Use `RedisCacheStoreAdapter` on Node/Lambda, or a durable runtime-safe store for Workers.   |
| `CROCO_META_VITE_ISR_WORKER_STORE_UNSAFE` | A durable Workers ISR claim was requested with a store that is not marked Worker-safe. | Supply a Worker-safe `IsrCacheStore` backed by Worker-compatible bindings and mark it safe. |

## Limitations (v1)

- **React-only**: v1 supports React 19+ only. No Vue/Svelte support.
- **Vite >=6.4.3 <7**: Requires the Vite 6 Environment API and the patched Windows filesystem deny behavior.
- **ISR non-durable by default**: InMemoryCacheStore is local/dev/single-process. Production Redis ISR uses the optional `ioredis` peer and the `@croco/meta-vite/isr/adapters` entrypoint.
- **Cloudflare streaming**: Cloudflare Workers support streaming Response bodies, but InMemory ISR is not durable across Worker isolates.
- **RSC scope**: the Node production-build path (`loadRscBuild()`) is checked by a packed-tarball
  consumer that builds an app, serves it over HTTP and drives it in a production browser (async
  Suspense boundary, client island, Flight refresh, server-only value absent from the client build),
  and by a Node host test that serves two separately built apps from one process. The isolated
  encoder spawns one child process per request and stays the default only for routes rendered
  without a build. Workers/Lambda RSC support stays undeclared until verified against a real host
  contract. A custom Vite `base` and non-default environment output directories are not supported
  by `loadRscBuild()` yet.
- **RSC dev mode**: RSC routes require full reload during development. HMR-based RSC updates are deferred.

## Diagnostics

Common errors and their diagnostics:

- **Server-only leakage**: Importing `node:fs` or other server-only modules from a `'use client'` boundary produces an explicit error with the module path. This validation scans imported module specifiers and reports which server-only modules leaked across a client boundary.
- **Invalid route**: Registration rejects a missing or invalid `component` with `CROCO_META_VITE_ROUTE_COMPONENT_REQUIRED` and an unsupported mode with `CROCO_META_VITE_ROUTE_MODE_UNSUPPORTED`. Components must be functions or non-null objects (including React `memo` and `forwardRef` components). Both errors include the route path. Direct manifest creation also rejects unsupported modes.
- **Invalid ISR revalidate**: Registration rejects NaN, ±Infinity, negative `revalidate`, and values that overflow when converted to milliseconds with `CROCO_META_VITE_ROUTE_REVALIDATE_INVALID` and the route path. Zero and finite positive fractions are allowed. Direct manifest creation rejects non-finite or negative `revalidateMs`. `revalidate` without `mode: 'isr'` remains silently ignored by rendering.
- **Missing durable ISR configuration**: `evaluateIsrRuntimeSupport({ requireDurable: true })` reports `CROCO_META_VITE_ISR_LOCAL_CACHE_ONLY` for local-only stores and `CROCO_META_VITE_ISR_WORKER_STORE_UNSAFE` for Workers stores that are not explicitly Worker-safe.
- **RSC rendering failure**: Returns a JSON diagnostic with status 500. For a `Problem` the body is `{ error: 'RSC rendering failed', route: string, code: string }`: `code` is the Problem's stable code, and the Problem's message stays in the log because those codes are `operator-only` in the registry. For a plain `Error` the body is `{ error: 'RSC rendering failed', route: string, detail: string }`, where `detail` is redacted to `An internal server error occurred`. Distinct non-500 cases: missing encoder → 501 `RSC request not supported` (`meta-vite/rsc-flight-not-acceptable`); client-manifest mismatch → 400 `RSC client manifest mismatch` (`meta-vite/rsc-client-manifest-mismatch`); missing client reference → 400 `RSC client reference missing` (`meta-vite/rsc-client-reference-missing`); unsupported server reference → 501 `RSC request not supported` (`meta-vite/rsc-server-reference-unsupported`).
- **Render error (SSR)**: SSR rendering errors fall back to a generic `500 Internal Server Error` HTML response. Error details are not included in the HTML to prevent server-side information leakage.
- **Route not found**: Unmatched routes return a `404 Not Found` HTML response.

## Public API

### Route Definitions

| Export          | Type     | Description                                                                                      |
| --------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `defineRoute`   | function | Register a flat code-based page route. Returns the same definition for build plugin consumption. |
| `RouteRegistry` | class    | Stores route definitions and compiles them into render-ready intermediate representation.        |
| `head`          | function | Define page-level head metadata (title, description, canonical URL).                             |

### Render Core

| Export                   | Type     | Description                                                                                      |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------ |
| `RenderServer`           | class    | Core SSR/RSC render engine. Accepts compiled routes and a Web Fetch Request, returns a Response. |
| `createMetaFetchHandler` | function | Fetch-based handler factory with API-first fallback composition.                                 |
| `CrocoFetchHandler`      | type     | `(request: Request, context?: RuntimeContext) => Promise<Response>`                              |
| `RuntimeContext`         | type     | Provider-neutral context with `platform`, `env`, `executionContext`, `event`, `lambdaContext`.   |

### ISR

Redis adapter exports are published from `@croco/meta-vite/isr/adapters`:

```typescript
import { RedisCacheStoreAdapter } from "@croco/meta-vite/isr/adapters";
```

| Export                         | Type     | Description                                                                                                                          |
| ------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `createIsrMiddleware`          | function | CacheStore-backed ISR middleware wrapping a fetch-style render function.                                                             |
| `createIsrHandler`             | function | Legacy ISR handler with string-based API and `IsrCacheAdapter`.                                                                      |
| `createLocalIsrCacheProfile`   | function | Marks an `IsrCacheStore` as local-only for runtime support reporting.                                                                |
| `createDurableIsrCacheProfile` | function | Builds a durable profile for non-local stores; known in-memory stores remain local for runtime support reporting.                    |
| `evaluateIsrRuntimeSupport`    | function | Returns deterministic support diagnostics before a deployment claims durable ISR.                                                    |
| `IsrCacheAdapter`              | type     | Cache adapter contract with `getOrSet` and `invalidate`.                                                                             |
| `IsrCacheStore`                | type     | `CacheStore<string, Response>` subset for ISR middleware.                                                                            |
| `IsrCacheStoreProfile`         | type     | Runtime support profile for local or durable ISR cache stores.                                                                       |
| `IsrRuntimeSupportReport`      | type     | Runtime ISR support result with durable claim status and diagnostics.                                                                |
| `AbstractCacheStoreAdapter`    | class    | Subpath export. Abstract base class implementing `IsrCacheStore.getOrSet`. Subclasses implement `_get`, `_set`, `_delete`.           |
| `RedisCacheStoreAdapter`       | class    | Subpath export. Redis-backed ISR cache adapter extending `AbstractCacheStoreAdapter`. Requires `ioredis`, supports TTL and patterns. |

### API Routes

| Export               | Type     | Description                                                                                                                      |
| -------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `defineApiRoute`     | function | Register an API route with path, HTTP method, and fetch-style handler. Returns the same definition for build plugin consumption. |
| `ApiRouteDefinition` | type     | `{ path: string; method?: ApiMethod; handler: (request: Request, context?: RuntimeContext) => Promise<Response> }`               |
| `ApiRouteHandler`    | type     | `(request: Request, context?: RuntimeContext) => Promise<Response>`                                                              |
| `ApiMethod`          | type     | `'GET' \| 'POST' \| 'PUT' \| 'DELETE' \| 'PATCH'`                                                                                |

### Server Actions

| Export                              | Type     | Description                                                                                                                                                                                                                                 |
| ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ServerActionRegistry`              | class    | Isolated action registry with `register`, `unregister`, `clear`, and `dispatch` methods for app, test, or HMR lifecycle scoping.                                                                                                            |
| `createServerActionRegistry`        | function | Create an isolated `ServerActionRegistry` instance.                                                                                                                                                                                         |
| `createServerAction`                | function | Register a server action with name, optional Zod schema, and handler. Defaults to the global registry and throws on duplicate name.                                                                                                         |
| `createServerActionHandler`         | function | Returns an `{ path, method, handler }` object for `POST /api/action/:name`. Accepts a registry instance, optional `allowedOrigins` (mismatched `Origin` → 403 `meta-vite/server-action-forbidden-origin`), and integrates with `apiRoutes`. |
| `createServerActionSuccess`         | function | Build a typed success result body, `{ ok: true, data }`, for handlers that want the action result contract instead of a custom `Response`.                                                                                                  |
| `createServerActionSuccessResponse` | function | Build an `application/json` response containing a typed success result.                                                                                                                                                                     |
| `dispatchServerAction`              | function | Low-level dispatch by action name. Accepts `FormData` or plain object, validates against registered schema. Failures return Problem JSON.                                                                                                   |
| `resetServerActions`                | function | Clear all actions from the global registry by default, or from a supplied registry.                                                                                                                                                         |
| `unregisterServerAction`            | function | Remove one action from the global registry by default, or from a supplied registry.                                                                                                                                                         |
| `ServerActionConfig`                | type     | `{ name: string; schema?: ZodSchema<TInput>; output?: ServerActionOutputContract<TOutput>; problems?: ServerActionProblemContract[]; handler }`                                                                                             |
| `ServerActionContractIR`            | type     | Serializable server action contract used by the route manifest builder.                                                                                                                                                                     |
| `ServerActionResult`                | type     | Typed action result union: `{ ok: true, data }` or RFC 7807 Problem details with `{ ok: false, kind }`.                                                                                                                                     |

Server action failures use a stable action result contract. Missing actions, invalid paths, invalid
content types, validation failures, disallowed origins, and thrown Croco `Problem` instances return
`application/problem+json` with top-level RFC 7807 fields plus `ok: false` and `kind`. Server action
calls are multipart: send `FormData` (`multipart/form-data` or
`application/x-www-form-urlencoded`). JSON POST bodies are rejected with
`meta-vite/server-action-invalid-content-type` (415). Pass
`createServerActionHandler(registry, { allowedOrigins: ["https://app.example"] })` to enforce
per-call origin checks; mismatched origins fail with
`meta-vite/server-action-forbidden-origin` (403, `kind: "forbidden_origin"`) instead of
dispatching the registered action.

```typescript
import { createServerAction, createServerActionSuccess } from "@croco/meta-vite";
import { z } from "zod";

createServerAction({
  name: "signup",
  schema: z.object({ email: z.string().email() }),
  output: { description: "Signup result" },
  problems: [{ code: "auth/signup-closed", status: 422 }],
  handler: async (data) => createServerActionSuccess({ email: data.email }),
});
```

Migration note: handlers that already return `Response` still work for successful actions. Consumers that
previously read failure bodies as `{ code: "ACTION_NOT_FOUND" }` or `{ code: "VALIDATION_ERROR", fields }`
should now read the Problem result shape: `ok === false`, `kind`, RFC 7807 fields (`type`, `title`,
`status`, `code`, `detail`), and validation `fields` when `kind === "validation"`.

### SSG

| Export                | Type     | Description                                                          |
| --------------------- | -------- | -------------------------------------------------------------------- |
| `prerenderSsgRoutes`  | function | Filter and pre-render all `mode: 'ssg'` routes at build time.        |
| `renderRouteToString` | function | Default render function: loads component and calls `renderToString`. |

SSG maps `/` to `index.html` and other paths to `<path>/index.html`, trimming leading and trailing
slashes. Routes such as `/docs` and `/docs/` remain distinct URLs, but cannot both be prerendered
into the same output directory. `prerenderSsgRoutes` rejects duplicate static output paths before
rendering any component with `CROCO_META_VITE_SSG_OUTPUT_CONFLICT`; the diagnostic includes both
original route paths and the conflicting output path. Non-SSG routes are excluded from this check.

### Route Manifest

| Export                                    | Type     | Description                                                                                             |
| ----------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `createMetaViteRouteManifest`             | function | Build a deterministic manifest from explicit page, API, and server action IR arrays.                    |
| `createMetaViteRouteManifestFromRegistry` | function | Build a deterministic manifest from `RouteRegistry` and optional `ServerActionRegistry`.                |
| `serializeMetaViteRouteManifest`          | function | Serialize a route manifest as stable pretty JSON with a trailing newline.                               |
| `writeMetaViteRouteManifest`              | function | Write the serialized manifest to disk, creating parent directories when needed.                         |
| `MetaViteRouteManifestError`              | class    | Error thrown when route metadata cannot produce a stable manifest contract.                             |
| `MetaViteRouteManifest`                   | type     | Stable route manifest artifact shape.                                                                   |
| `MetaViteRuntimeCapability`               | type     | Implemented route capabilities; buffered pages report `react-ssr`, without Flight or streaming support. |
| `MetaViteRuntimeRequirement`              | type     | Build/runtime requirement codes for SSG, ISR, and RSC routes.                                           |

### Vite Plugin

| Export                | Type     | Description                                                                             |
| --------------------- | -------- | --------------------------------------------------------------------------------------- |
| `crocoMetaVitePlugin` | function | Vite 6 plugin that configures client/ssr environments (rsc opt-in) and virtual modules. |

### Output Contract

| Export                      | Type     | Description                                                   |
| --------------------------- | -------- | ------------------------------------------------------------- |
| `createMetaOutputContract`  | function | Create an output contract for meta-framework build artifacts. |
| `MetaDeployTarget`          | type     | Deploy target descriptor.                                     |
| `MetaOutputContractOptions` | type     | Options for output contract creation.                         |

### Provider Adapters

| Export                            | Type     | Description                                        |
| --------------------------------- | -------- | -------------------------------------------------- |
| `createCloudflareHandler`         | function | Cloudflare Workers adapter (single handler).       |
| `createCloudflareComposedHandler` | function | Cloudflare Workers adapter with API-first routing. |
| `createLambdaHandler`             | function | AWS Lambda adapter (single handler).               |
| `createLambdaComposedHandler`     | function | AWS Lambda adapter with API-first routing.         |
| `createNodeHandler`               | function | Node.js adapter returning `{ fetch }`.             |
| `createNodeComposedHandler`       | function | Node.js adapter with API-first routing.            |

## Development

```bash
pnpm build --filter=@croco/meta-vite
pnpm test --filter=@croco/meta-vite
pnpm typecheck --filter=@croco/meta-vite
```

## License

Apache-2.0

## Resource-backed sitemaps

Generate and publish dynamic public canonical URLs with `SitemapSource`, `generateSitemap`,
`FileSitemapPublisher` and `createSitemapHandler`. See [source mapping, publication and administrator contracts](./SITEMAPS.md)
for snapshot completion, query policy, atomicity, retention and infrastructure limitations.

## Public page source contracts

`createPublicPageHandler({ definition, component })` resolves an `@croco/seo-core` source before headers commit and renders the component with the same public snapshot used for initial metadata. Published pages use buffered SSR with escaped title/description/canonical/lang/hreflang/robots and Product or Article JSON-LD. Nonpublic snapshots return their declared 401/403/404/410 or redirect status without public facts. Invalid declarations return 422; unavailable sources return a redacted 503. GET and HEAD are supported; responses default to `private, no-store`.

This opt-in handler composes with `createMetaFetchHandler` and existing adapters; it does not change RSC/streaming/SSG/ISR behavior. See [the executable public-page application](../../examples/public-pages/README.md) for repository mapping, offer markers, CLI/admin inspection, browser verification and deployment limits.

## Personalized fragment revalidation

A `PersonalizedFragmentStore` can provide `refresh(key, factory, options)` to reload
without removing the retained stale value. The adapter must coalesce same-key fills
and prevent publication after its own exact-key invalidation. Back it with
`InMemoryCacheStore.refresh` and forward `preserveInvalidatedValue: true` to return
an already-loaded result to its caller without repopulating an invalidated key.
Use the same backing store for `invalidate`, `invalidatePersonalizedFragment`,
and refresh. `delete`, `clear`, and matching pattern invalidation fence pending
in-memory fills; a post-invalidation fill runs independently of an older loader.
The promotion-offers and RSC performance fixtures show this adapter wiring.

Foreground expiry and background SWR use this same reload boundary. Concurrent
readers can still receive the retained stale value within the policy window;
source errors retain bounded stale-if-error recovery. `inspect` callback failures
propagate and do not enable stale-if-error recovery. If a coalesced refresh fails
before a caller's own loader runs, a live caller retries its loader once locally
with its own cancellation signal. This result is never published and the inspect
reason is `refresh-request-local`; one caller's cancellation does not fail another.
Stores without `refresh`
remain compatible, but their revalidation results stay request-local and are never
published through an unsafe invalidate/getOrSet pair. Their retained entries can
remain until physical expiry or explicit invalidation.

In-memory coordination applies only to one `InMemoryCacheStore` instance in one
process. Custom and distributed adapters must implement their own atomic fencing
and invalidation semantics; neither Redis fencing nor cross-process guarantees
are inferred from the fragment interface. Cache key revision, representation and
variant separation, private request data and final response cache policy are unchanged.

## Place a typed region inside the page

Register the result of `defineDeferredRegion()` in the route and render its
`Outlet` where the content belongs. The outlet's render callback infers its
argument from the loader's return type.

```tsx typecheck
import { defineDeferredRegion, defineRoute } from "@croco/meta-vite";

const recommendations = defineDeferredRegion({
  id: "recommendations",
  loader: async () => [{ id: "trail-shoe", title: "Trail shoe" }],
});

export const productRoute = defineRoute({
  path: "/pdp",
  regions: [recommendations],
  component: ({ regions }) => (
    <main>
      <h1>Running shoe</h1>
      <section aria-label="Recommendations">
        <recommendations.Outlet
          reader={regions}
          fallback={<p>Loading recommendations</p>}
          errorFallback={<p>Recommendations unavailable</p>}
        >
          {(products) => (
            <ul>
              {products.map(({ id, title }) => (
                <li key={id}>{title}</li>
              ))}
            </ul>
          )}
        </recommendations.Outlet>
      </section>
    </main>
  ),
});
```

Pass the route's request-scoped `regions` reader to the outlet. Each request
starts an outlet region on its first read and shares that result across every
outlet for the same declaration. A region with no reads skips its loader.
Use the same declaration object for registration and rendering. Route
registration rejects blank or duplicate IDs, and an unregistered declaration
raises `meta-vite/deferred-region-unknown`.

The outlet uses `fallback` while the loader runs. A loader error or region
timeout renders `errorFallback` (defaulting to `fallback`) and reports the
failure server-side. Loaders receive the same request context and abort signal
as automatic regions. Plain region objects retain automatic placement after the
page and can coexist with outlets. Outlets are for SSR. Keep them outside any
client-hydrated React subtree, since the request reader and loader data live on
the server.
