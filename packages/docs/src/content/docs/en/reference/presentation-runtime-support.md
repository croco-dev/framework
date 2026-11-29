---
title: Presentation Runtime Support
description: Production readiness matrix for Croco presentation packages and runtime adapters.
---

# Presentation Runtime Support

Presentation maturity is evidence-based. A package can have package tests and still remain alpha
when runtime-specific smoke, deployment output validation, diagnostics, or documented recovery
paths are incomplete.

## Development environment support

Native Windows CLI/scaffold development environments are currently outside Croco's official
support and verification scope. Windows developers can use a Linux toolchain inside WSL2;
see [Microsoft's WSL development environment guide](https://learn.microsoft.com/ko-kr/windows/wsl/setup/environment).
Croco has not verified WSL2 itself; passing Linux CI does not certify WSL2. Support for Windows
users accessing web applications through a browser is unchanged.

The runtime matrix below describes deployment capabilities. It does not extend CLI/scaffold
development environment support.

## Runtime Matrix

| Capability        | Node                                                                                                                                                                                       | Lambda                                                                                                                                                           | Cloudflare Workers                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSR pages         | Supported through `createNodeComposedHandler()` and `RenderServer`. Shell-first streaming for declared deferred regions.                                                                   | Supported through `createLambdaComposedHandler()` with API Gateway event conversion. Shell-first pages buffer before returning.                                  | Supported through `createCloudflareComposedHandler()` and `@croco/frontend-cloudflare`. Shell-first pages pipe the stream.                                                              |
| SSG routes        | Supported at build time through `prerenderSsgRoutes()`.                                                                                                                                    | Supported as static build output before Lambda packaging.                                                                                                        | Supported as static build output before Worker asset upload.                                                                                                                            |
| ISR routes        | Supported as v1 exact-key TTL caching. Durable ISR requires `RedisCacheStoreAdapter` or another durable `IsrCacheStore`.                                                                   | Supported as v1 exact-key TTL caching. In-memory cache is warm-container only; durable ISR requires `RedisCacheStoreAdapter` or another durable `IsrCacheStore`. | Supported as v1 exact-key TTL caching only when a Worker-safe `IsrCacheStore` is supplied. In-memory cache is isolate-local and not durable.                                            |
| RSC routes        | Real React Flight on Node (`@vitejs/plugin-rsc@0.5.38` + `react-server-dom-webpack@19.3.1`, React 19.3.1; HTML/Flight negotiated per request; proof: `examples/rsc-node-example`).         | Not verified on Lambda — declare only after a real host-contract check.                                                                                          | Not verified on Workers — declare only after a real host-contract check.                                                                                                                |
| Server actions    | Supported through `createServerActionHandler()` in the API route pipeline.                                                                                                                 | Supported through the same handler after Lambda event conversion.                                                                                                | Supported through the same handler with Cloudflare `RuntimeContext` propagation.                                                                                                        |
| API routes        | Supported through `defineApiRoute()` and API-first/page-fallback composition.                                                                                                              | Supported through API-first/page-fallback composition.                                                                                                           | Supported through API-first/page-fallback composition or Cloudflare service bindings.                                                                                                   |
| Streaming         | Fetch `Response` streams are preserved by the fetch-compatible Node surface. Shell-first SSR pages with declared regions report `streaming-response` and stream with bounded backpressure. | Not supported by this adapter; Lambda responses are buffered. Shell-first SSR pages report `streaming-response` in the manifest but use buffered delivery.       | Supported for fetch `Response` bodies; tested as a Worker-style stream preservation claim. Shell-first SSR pages with declared regions report `streaming-response` and pipe the stream. |
| Cache persistence | In-memory is local/single-process only. Redis is the shipped durable adapter.                                                                                                              | In-memory is warm-container only. Redis is the shipped durable adapter.                                                                                          | No shipped durable Worker cache adapter. Use a Worker-safe external `IsrCacheStore` before claiming durable ISR.                                                                        |

Runtime ISR smoke evidence lives in `packages/meta-vite/src/tests/isr-runtime-support.spec.ts`.
Run it through `pnpm --filter @croco/meta-vite test`; the smoke covers Redis-backed durable ISR on
Node and Lambda, Workers durable-claim rejection without a Worker-safe store, and local-only
in-memory cache isolation.

## ISR v1 Contract

`@croco/meta-vite` keeps ISR v1 as exact-key TTL caching. The stable contract is:

- cacheable requests are `GET` or `HEAD` without `Authorization` or `Cookie`;
- only `2xx` responses are cached;
- concurrent same-key misses use the cache store's `getOrSet()` singleflight semantics;
- a cache miss returns once the stored response's body is complete instead of streaming it; a body that fails, or
  that does not finish before the request that started the fill disconnects, is never stored;
- `InMemoryCacheStore` is local, development, or single-process only;
- `RedisCacheStoreAdapter` is the shipped durable adapter for Node and Lambda deployments;
- `createDurableIsrCacheProfile()` does not upgrade known `InMemoryCacheStore` instances into a durable profile;
- `evaluateIsrRuntimeSupport()` reports deterministic durable-claim diagnostics before runtime boot;
- pattern invalidation is available only through durable adapters that explicitly expose it, such as the Redis adapter.

## Durable ISR Recovery

Missing durable ISR configuration is not treated as a silent production success:

| Diagnostic code                           | Trigger                                                                                          | Recovery                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `CROCO_META_VITE_ISR_LOCAL_CACHE_ONLY`    | A deployment requires durable ISR while using a local process, warm-container, or isolate cache. | Use `RedisCacheStoreAdapter` on Node/Lambda, or a durable runtime-safe store for Workers.   |
| `CROCO_META_VITE_ISR_WORKER_STORE_UNSAFE` | A Cloudflare Workers durable ISR claim uses a store profile that is not marked Worker-safe.      | Supply a Worker-safe `IsrCacheStore` backed by Worker-compatible bindings and mark it safe. |

The `rsc` mode is real React Flight on Node. The recommended production path loads a
`@vitejs/plugin-rsc` build with `loadRscBuild()` and passes it to `RenderServer`: the built `rsc` and
`ssr` entries render in a worker thread per build, client islands hydrate from the Flight bytes
streamed into the document before late Suspense boundaries resolve, and plain-data `RuntimeContext`
values reach server components
(`examples/rsc-node-example` and the `node-meta-vite-rsc` create-croco-app profile). Routes rendered
without a build use the isolated encoder, which starts one `react-server` child process per request
and cannot decode client islands. Both paths negotiate HTML vs Flight on one path with distinct
representations and manifest-version headers.
Route manifests retain the requested mode and RSC requirement and report the Flight
implementation as a capability. SSR pages with declared deferred regions report
`streaming-response` and render through the shell-first streaming path; shell status decisions
(`resolveShell`) commit before header flush, region errors stay on a safe fallback without
status rewrites or stack exposure, and request cancellation propagates through the region signal.
Profiles must pass their page requirements through
`requiredCapabilities` when creating the route manifest; unsupported requirements fail with
`meta-vite/unsupported-render-capability` (501). Workers/Lambda RSC support stays
undeclared until verified against a real host contract (#2835); SSR shell-first
streaming shipped in #2836.

`rsc` development recovery remains conservative: render failures return controlled diagnostics, and
development reload recovery is a full page reload rather than an HMR-based RSC recovery claim.

## Promotion Criteria

Presentation packages move from alpha to beta only after all package-specific criteria are met:

| Package                                | Current result    | Beta gate                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@croco/frontend-react`                | Promoted to beta. | Package tests cover optional, required, and parsed page data access through `PageDataProvider`. Generated `meta-vite-web` and `meta-vite-fullstack-workers` smoke assert required page data, browser hydration, visible hydration mismatch failure, page data/meta flow, and preserved hydration roots. |
| `@croco/frontend-cloudflare`           | Promoted to beta. | Worker SSR is covered by package tests and `meta-vite-fullstack-workers` generated-app smoke for service-binding API routing, asset fallback, streaming response preservation, env/context propagation, and clear failure behavior.                                                                     |
| `@croco/frontend-vite`                 | Promoted to beta. | Package tests cover Vite config helpers and optional Cloudflare peer diagnostics. Generated smoke now loads Vite config and builds browser output for SPA, `meta-vite-web`, and fullstack Worker profiles.                                                                                              |
| `@croco/transports-cloudflare-workers` | Promoted to beta. | Package tests cover Worker fetch dispatch, explicit env injection, runtime context propagation, and published Worker type surface. Generated fullstack Worker smoke exercises the service-bound API Worker path with no Cloudflare credentials.                                                         |
| `@croco/meta-vite`                     | Remains beta.     | Durable ISR runtime smoke now covers Node/Lambda/Workers claim boundaries. Production-ready still requires generated-profile output contract validation across every supported profile and stronger RSC development recovery than the documented full reload path.                                      |
| `@croco/presentation-preset`           | Remains beta.     | Production-ready requires generated output contract validation for every supported runtime profile and no untested runtime capability claim in the package catalog.                                                                                                                                     |

No presentation package should be promoted in `docs/package-catalog.json` unless its gate evidence is named
in the relevant package README, package tests, generated-app smoke, and this page.

## Presentation Preset Evidence

`@croco/presentation-preset` keeps the current generated runtime profile contract in
`packages/presentation-preset/runtime-profiles.json`. The package test command validates each
profile's target metadata, output entries, artifacts, contract format, generated smoke case, and
the runtime claims currently listed in `docs/package-catalog.json`.

| Profile                   | Runtime              | Generated smoke case          |
| ------------------------- | -------------------- | ----------------------------- |
| `node-server`             | `node`               | `production-app-starter`      |
| `lambda-function`         | `lambda`             | `graphql-lambda-api`          |
| `cloudflare-worker`       | `cloudflare-workers` | `meta-vite-fullstack-workers` |
| `browser-vite-spa`        | `browser`            | `graphql-vite-spa-docker`     |
| `browser-vite-spa-astryx` | `browser`            | `graphql-vite-spa-astryx`     |

`browser-vite-spa-astryx` is a beta opt-in profile generated with `--ui astryx`. It uses Astryx's
prebuilt CSS exports and records `requiresStylexCompile: false`; no Vite StyleX plugin is required.
Use `--ui none` for the explicit provider-neutral profile. The Astryx profile does not apply to
meta-vite hydration in this release.

Verification commands:

```bash
pnpm --filter @croco/presentation-preset test
pnpm create-croco-app:smoke
pnpm docs:catalog:check
```
