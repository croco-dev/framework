# @croco/transports-http

## 0.1.0

### Minor Changes

- 8bb215f: Make the aggregate `/health` endpoint report registered dependency health with sanitized details and
  a 503 response for failed or timed-out checks, while preserving `/health/live` as dependency-independent
  process liveness.
- 3342494: Discover Croco components by TypeScript symbol identity and generate deterministic application-scoped factories, dependency manifests, and lifecycle-aware runtime graphs during server builds.

  `@Component`, `@Inject`, REST controllers, and GraphQL resolvers remain the authoring surface, but their imports no longer register services in a process-global container. Applications using custom builds must enable `crocoPlugin()` or pass a generated graph to `ApplicationRuntime`. TypeDI-specific identifiers, runtime fallback, and package dependencies are removed; dynamically computed injection tokens must migrate to concrete class types, statically referenced Croco tokens, or explicit module/plugin factories.

  Business services now receive optional collaborators and loggers through constructors or function options instead of process-global container lookups. Provider inheritance is rejected by the first compiler schema; declare injected constructors and properties directly on the decorated provider. Static `di.bindings` selects token implementations, while `di.modules` defines provider ownership and import/export visibility before generated code is emitted.

  `@Auditable` now requires a receiver dependency selector and `AuditInterceptor` receives its logger through its constructor. `@BatchLoad` requires a receiver factory selector, and `@BlockDuringImpersonation` requires a receiver configuration selector. Inject these collaborators into the owning instance and pass an accessor to the decorator; process-global lookup and missing-provider fallback are no longer supported. `registerBatchLoaderFactory()` is removed; construct or inject `BatchLoaderFactory` into the repository instead.

  RLS adapters with `debug: true` now require an explicitly supplied logger; they no longer resolve one from the process-global container.

  `@Metered` accepts an explicit logger option instead of resolving one globally. Without a reporter, local metering failures propagate rather than being silently ignored; billing-required failures remain fail-closed.

  PostHog configuration is now validated with `createPostHogConfig()` and passed to an application-owned provider; `registerPostHogConfig()` no longer writes to a process-global container.

  Transaction managers are now held by an application-owned `TxManagerRegistry` instance, and `@Transactional` receives a manager selector for its service instance. `EventPublisher` receives its transaction context explicitly for after-commit publication; neither path resolves a process-global transaction service.

  Event subscriptions resolve class handlers through an explicitly supplied resolver; a subscription may also provide its handler directly. In-memory event buses, task runners, and QStash trigger handlers no longer read handlers or loggers from a process-global container. Supply the resolver and other collaborators at the application boundary; missing required class resolution now fails explicitly.

- 500c048: Compose configured auth, transaction, HTTP, telemetry, and diagnostics plugins through one application-owned module graph with explicit provider replacement and deterministic multi-contribution semantics.
- 7d248c5: Expose host, transport, and build-target composition as separate runtime metadata, bind host callbacks
  to their owning application scope, preserve the legacy Cloudflare handler context, and teach generated
  apps and presentation adapters to use explicit host and build-target entry points. Generated Lambda and
  Cloudflare SaaS apps now advertise commands that validate their actual deployment targets, including a
  Wrangler configuration with explicit Node.js compatibility for the generated Worker composition. Raw
  Hono callbacks must explicitly select raw-Hono dispatch when using the canonical Cloudflare host.

  Generated SaaS hosts await provider initialization and leave telemetry shutdown to the application
  runtime. Lambda and Workers host artifacts do not enable their documentation-only SaaS provider
  composition; invoking those profiles still reports `CROCO_SAAS_PROFILE_RUNTIME_UNAVAILABLE`.

- efb33f9: Boot production application definitions in isolated, runner-neutral test kernels with explicit application or adapter fidelity.

  Each kernel now owns its DI instances, event configuration, test transaction evidence, request state, scoped production shutdown hooks, and one-time cleanup lifecycle without replacing the application's production transaction provider. Node and Lambda adapter requests run through their real handler paths without opening a public network port, while the existing lightweight testing app is reported as isolated fidelity.

- 22dbe9c: `createRuntimeAwareRateLimitClientIdentityPolicy` now counts trusted proxies from the right of `x-forwarded-for` instead of taking its leftmost entry. The leftmost entries are whatever the client sent, so a client could previously choose its own rate-limit key on every request and never reach the limit. The new `trustedProxyHops` option (default `1`) sets how many proxies append to the header, and the policy uses the entry that many positions from the right. The header is not used when it has an empty entry, fewer entries than `trustedProxyHops`, or a trusted entry that is not an IP address; the policy then falls back as before to the next configured header, the existing context identity, the Node socket peer, or the shared `unknown` key, so such requests are still limited. The selected address is normalized like the `AuditInterceptor` client IP (IPv6 lowercased and compressed). `x-real-ip` and `cf-connecting-ip` are read unchanged.

  Breaking migration: policies configured with `trustedProxyHeaders: ["x-forwarded-for"]` now key on the rightmost entry. With a single load balancer or reverse proxy no change is needed. With a CDN in front of a load balancer, pass `trustedProxyHops: 2`; with the default `1`, every client behind the same CDN edge shares the CDN address as its key. `trustedProxyHops` must be a positive safe integer, and other values throw `RateLimitPolicyProblem` when the policy is created.

- c5eee6e: Preserve repeated query values for HTTP parameter binding, validate list-valued query and headers consistently, and align generated OpenAPI, RPC client serialization, and CLI templates. Direct query accessors now expose repeated keys as `string[]`, so consumers that require one scalar value must narrow the result.

  Schema-less named `@Query()` parameters retain their generated optional-scalar contract and reject repeated values. Declare an array schema when a controller parameter accepts repeated keys.

- 370ee55: Use Zod 4.6.6 for route and operation contracts, schema inspection, OpenAPI/RPC generation, contract testing and generated apps. Zod 3 schemas are rejected. This changes public schema types, coerced input types and integer bounds; follow docs/zod-support.md and regenerate application contracts before adopting new baselines.

### Patch Changes

- 8214d67: - fix: lock operational endpoint contracts
- 12e51a3: HTTP compression now honors Accept-Encoding quality values and explicit exclusions while using configured preference to break ties.
- 4d32e65: Serialize JSON responses once and reuse the serialized body for compression buffering.
- d595f1a: Node static file serving now emits `ETag`/`Last-Modified` with `Cache-Control`, answers conditional requests with `304`, and streams files above the configured size threshold instead of buffering every response.
- 31a6ed5: Execute explicitly authorized business operations with domain input, output projection and policy through direct calls or selected REST exports. Preserve the existing route graph and declared HTTP success status. Decorated-class compilation and native tRPC/GraphQL operation bindings remain a separate stage.
- 93e89b7: - fix(transports-http): return 503 readiness while graceful shutdown is active
- b28e05b: Responses preserve distinct cookies set by handlers and middleware, including Lambda responses.
- f339ef9: Match concrete HTTP routes before parameter and catch-all routes regardless of controller declaration order.
- 1a3f9cb: Node HTTP rate limits use the socket peer address for the default client identity when no earlier trusted identity is available.
- 5a7fe34: - fix: verify HTTP pipeline conformance
- a6d9468: fix(transports-http): include Problem code in default 500 responses

  Default 500 bodies for non-Problem failures now carry the shared
  `FALLBACK_INTERNAL_SERVER_ERROR_PROBLEM_CODE`, matching the
  `HttpExceptionFilter` fallback and the OpenAPI `ProblemDetails` contract.

- a08f36c: - fix(transports-http): return JSON null for nullable response schemas
- f3709a6: - fix: lock static asset conformance
- 98001e1: - fix: lock Problem response protocol contracts
- b278729: - fix: block critical test tooling advisories
- bebc2f6: Health and readiness checks now cancel active indicators when their caller aborts, including HTTP health requests whose clients disconnect.
- d262273: Release response stream reader locks after request-abort cancellation settles, including failed cancellation and races with consumer cancellation or stream completion.
- c3de6cc: For allowed origins, apps with CORS middleware now answer preflight requests for registered routes without an explicit `@Options` handler. The default CORS configuration also allows requested headers such as `content-type` and varies the preflight response by `Access-Control-Request-Headers`.
- 868ea09: Let each Croco application own one isolated DI scope and module lifecycle, retry failed startup from
  the exact pre-attempt provider baseline, inspect one correlated module and dependency graph, and run
  TestKernel without process-global container resets.
  Canonical SaaS templates now bind HTTP application calls to their application-owned runtime, and
  scoped HTTP bootstrap validation ignores unrelated process-global component registrations.
- 98ba459: REST parameter and route response schemas now support asynchronous Zod refinements. `ValidationPipe.transform` returns a Promise, while `validateResponse` retains its synchronous API.
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- cb36e68: - fix: verify REST validation failure matrix
- 26f4b9e: Expose request cancellation signals through runtime context and keep abort-signal capabilities aligned with adapter support.
- 00bfe50: Preserve explicit evidence when optional HTTP diagnostics, telemetry headers, or inspector logging fail.
- d9ab40a: - Keep declared route success statuses consistent across extraction, OpenAPI responses, and HTTP output.
  - Preserve legacy 200 JSON and 204 empty responses when no status is declared, and reject response schemas on body-forbidden statuses.
- 13f74d8: Keep exception-filter selection and fallback responses deterministic when logger, inspector, or tracing diagnostics fail.
- d2e17ce: Keep successful Lambda responses successful when `waitUntil` rejection reporting sinks fail, while preserving separate fallback evidence for the task rejection and logger failure.
- 7df16bb: Register REST controllers with the DI container automatically while preserving explicit component scopes.
  Generated applications now use `@Controller` as the single controller registration convention.
- eb8003d: Mark CORS responses as varying by Origin while preserving existing Vary headers, and keep Problem Registry source locations current.
- 3648511: Exception filter outcomes are now an explicit HTTP contract, and failed or invalid filter handling emits stable `CROCO_HTTP_FILTER_001` diagnostic evidence while preserving the original route error.
- f11142a: - fix: verify REST contract runtime parity
- ab4453f: Make the HTTP middleware `failOpen` policy govern rate-limit store outages and emit runtime inspection evidence for the resulting allow or reject decision.
- 8522b0c: Keep default package tests deterministic while exposing integration, published-package, and live-resource verification through explicit test lanes.
- be7408f: Expose fatal logging through the shared `ILogger` and `LOGGER_TOKEN` contract, including child loggers and Error context,
  while keeping generated bootstrap and built-in no-op loggers contract-complete.
- b875cea: - fix: cover DI request scope in HTTP requests
- 06b597e: Require the fixed Hono release for HTTP, Node, and Lambda consumers so packed packages cannot resolve the affected request-isolation, repeated-header, and audited CORS-header ReDoS ranges.
- 1d0b204: Compressed responses discard digests and strong ETags for the original bytes across response and context headers. Weak ETags and uncompressed response validators are preserved.
- a513c78: Generated route modules now resolve declared controllers through Croco DI and invoke their bound handler methods instead of returning placeholder responses.
- ba6ba75: GraphQL Problem errors now apply the shared Croco redaction policy, with declared policy metadata available in GraphQL contract snapshots.
- a4eacbf: Document and verify the HTTP HEAD/GET interaction policy so GET-only routes provide bodyless HEAD responses while explicit HEAD routes remain the ContractGraph/OpenAPI-visible contract.
- f2cf3a7: Require Hono 4.13.28 so HTTP hosts and the Lambda adapter resolve the release that cancels the response body of a HEAD request, bounds `validator()` Content-Type parsing and escapes Promise roots in `hono/jsx/dom/server` (GHSA-mw99-gmf7-9h45, GHSA-fp85-3h2p-83r3, GHSA-c3fr-c59r-vjqg). The Node HTTP transport and Node Host also raise their minimum @hono/node-server version from `^1.19.17` to `^1.19.20`, the first 1.x release that fixes the serve-static, Host header, dot-segment and response error advisories (GHSA-v2xw-v38h-4hcm, GHSA-vpwj-rpc9-pr89, GHSA-2qhq-466j-6xf6, GHSA-2vv2-chgx-hvvc, GHSA-9p9w-j23h-x3px, GHSA-fc93-c74h-77mv).
- 80ddb00: Return JSON handler results with the route's declared successful HTTP status while preserving the default 200 and empty-response 204 behavior.
- 2bcfa27: - Record handled HTTP 5xx errors in diagnostics history while excluding 4xx responses, expose their stable diagnostic code, and keep the generated Problem registry aligned.
- 1989ed4: Wait for the Node HTTP listener to start before resolving listen(). Reject startup failures with a transport Problem preserving the Node cause, close the failed listener, and allow retry on another port.
- 2cd1d14: Synchronize middleware-returned Response statuses with the HTTP context so telemetry and rate-limit skip options use the actual response status.
- d52f81f: Make HTTP middleware short-circuit semantics explicit with a `shortCircuit(reason)` marker, stable middleware diagnostics, and runtime inspection details for short-circuit outcomes.

  The legacy `transports-http/middleware-next-called-multiple-times` compatibility code now maps to the new `CROCO_HTTP_MIDDLEWARE_002` multiple-next diagnostic and is classified as not retryable.

- 849f645: Reject controller GET and ALL routes that collide with enabled built-in operational endpoints at bootstrap, identifying the reserved path and controller method.
- b228e78: Enforce registry-backed Problem redaction at the HTTP response boundary and document the public extension allowlist.
- eed5e70: Execute global, class, and method HTTP pipes against handler arguments before controller invocation, route pipe failures through the standard Problem flow, and expose pipe stages in request pipeline graphs.
- 0523039: Compression-eligible identity responses now include Vary: Accept-Encoding, including requests without Accept-Encoding or with all supported encodings rejected. Existing Vary tokens and wildcard values survive route header merging for both identity and compressed responses.
- afb8544: Verify Lambda API Gateway v2 request, response, helper, and malformed-event conformance.
- e03bd40: Complete Lambda response body and header conversion before the final flush boundary so body-registered waitUntil tasks are joined and body read errors retain their causes alongside flush failures.
- e5aee59: Lambda handlers base64-encode responses that carry a non-identity `Content-Encoding` or a body that is not valid UTF-8, so compressed responses reach clients byte-for-byte.
- 7caa3ea: Document and verify API Gateway v2 cookie/header mapping for the Lambda adapter.
- 54f61ee: Guarantee Lambda `waitUntil` drains and handler flush callbacks run when fetch execution fails.
- 3e29376: Preserve API Gateway v2 session and authentication cookies when a Cookie header is also present. Merge both sources by case-sensitive cookie name, preserving the explicit header value on conflicts and the first occurrence within each source. Preserve cookie values without decoding them.
- 1786455: Preserve Lambda response `Set-Cookie` values through the API Gateway v2 `cookies` field.
- 68eb95a: Drain transitively registered Lambda `waitUntil` work before responding, and fail with deterministic outstanding-task diagnostics when the invocation deadline prevents a stable drain.
- 8ab3c0e: Keep HTTP request providers alive through response body consumption and release them on completion, cancellation, failure, or abort. Hosts can explicitly own a request scope without changing Context.run callback cleanup.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 0ee816f: Expose the Node server handle from HTTP listen APIs and verify the Node adapter with real-socket smoke coverage.
- 67e0cbe: fix: resolve published package types before runtime conditions
- e3bb85e: Observe signal shutdown failures and bind graceful HTTP draining to the Node listener lifecycle.
- 849b007: - fix(transports-http): compare the token sent to `/diagnostics`, `/health/diagnostics` and `/dev/inspector` with the configured token in constant time when `exposure: "token"` is used. The comparison no longer stops at the first differing character or on a length mismatch. Which requests are accepted and rejected is unchanged: only the exact configured token is accepted, and a missing header or an empty configured token is still rejected.
- 9dc4d5b: Preserve ordinary OPTIONS handler responses with CORS enabled. Only OPTIONS requests with an allowed Origin and a nonempty Access-Control-Request-Method are handled as preflight.
- bedf9f6: Preserve prototype-named HTTP query parameters as own string values, including repeated values, and return undefined for absent names.
- 12c94dc: Require Hono 4.13.27 so HTTP hosts and the Lambda adapter resolve the releases that fix the mount, router, validator, query-parsing, body-parsing, CSRF, JSX, CSS helper, SSG and serve-static advisories (GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-3gg2-335m-rxc6).
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- 1c843a5: Preserve runtime class-decorator metadata in published ESM and CJS bundles so Croco can resolve concrete constructor dependencies from installed packages.
- c1dc054: Preserve sanitized internal-server-error responses when the configured logger throws while reporting the original failure.
- a8d733b: - fix(transports-http): preserve omitted request bodies for schema validation
- 20cb828: Verify and document Problem response correlation metadata for Node and Lambda transports.
- 1d935c2: Preserve `@Ctx()` and `@Raw()` framework context parameters when HTTP pipes are active, and omit their non-executing pipe stages from request pipeline graphs.
- 157089a: Remove package-local registry publish commands so releases can only write through the protected Changesets workflow.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 5e1c956: Preserve buffered Lambda response status, headers, cookies and body through API Gateway v1/v2 serialization. Meta-vite Lambda callbacks now return LambdaProxyResponse instead of Web Response: use statusCode and body, decoding base64 when isBase64Encoded is true. Reuse the HTTP transport response converter through @croco/transports-http/lambda-response; body read failures reject the invocation.
- 464af89: Preserve completed HTTP responses and original handler errors when rate-limit quota refunds fail, with separate refund failure diagnostics and pre-handler validation for missing refund receipts.
- bcc2712: Generated HTTP routes bind decorated controller arguments and reuse the HTTP validation, provider pipeline and response adapter while retaining metadata-free Hono context handlers.
- 1910ff9: Graceful shutdown callers now join one bounded lifecycle and receive typed phase timeout failures. Shutdown hooks receive an `AbortSignal`; zero-argument hook implementations remain assignable, while callers invoking an extracted configured hook must supply that signal.
  Non-finite timeout options now fail synchronously with a typed configuration Problem before shutdown state or signal listeners are created.
- 5584cd6: Reject unsupported Zod majors in route contracts with a source-located diagnostic during OpenAPI generation and HTTP app configuration.
- f2798d2: Make HTTP readiness endpoints execute dedicated readiness indicators, return sanitized detailed failures, and keep generic health and liveness checks independent.
- e745cc9: Redact private Problem details and extensions consistently across REST filters and HTTP transport responses.
- 7328ec4: Reject repeated health and readiness indicator identities across explicit and legacy registration paths before checks run.

  Registration Problems now report only source-safe identity kinds instead of reflecting caller-supplied indicator IDs or names.
  HTTP health registrations validate before mutating adapter state, and duplicate diagnostics no longer reflect registration names.

- f2094bc: Reject W3C `traceparent` headers whose trace ID or parent ID is all zero before installing remote request context.
- e9db5a8: Reject routes with the same HTTP method and matching path template even when parameter names differ. HTTP bootstrap and contract generation report both conflicting authored routes, preventing unreachable handlers and identical OpenAPI paths.
- 90133b3: Normalize invalid JSON body parsing failures to stable request-validation Problem responses.
- a2760e3: Align generated REST query and header requiredness with runtime validation semantics and verify the minimal production REST golden path across Node fetch, Lambda, OpenAPI, and generated RPC clients.
- e97f694: Duplicate route diagnostics now identify both conflicting controller methods and route decorator source locations.
  The `transports-http/duplicate-route-definition` recovery metadata now marks route conflicts as not retryable until one route decorator is changed.
- ab51ace: Separate route contract client inputs, parsed handler inputs, handler return values, and wire response outputs while preserving existing helper aliases. HTTP routes now parse handler returns through their response schema before serialization, and generated RPC clients project request and response schemas according to their lifecycle direction.
- 5575357: Use runtime-aware trusted client identity when building rate limit keys.
- 524f00c: Runtime fetch paths now preserve provided execution context options so Node, Lambda, and Cloudflare Workers capability behavior can be verified against the shared runtime capability manifest.
- c11a9b4: Preserve named catch-all matching and parameter extraction when routes are registered from generated tables, and
  keep published Problem registry source locations synchronized with the shared route compiler import.
- 5e64d94: Reject unsafe operational diagnostics response limits before endpoint registration with the stable `transports-http/diagnostics-invalid-configuration` Problem.
- 7f7ccee: Enforce HTTP body limits against actual streamed bytes while preserving accepted bodies for downstream parsers across Node and Lambda adapters. Publish canonical 413 Payload Too Large contracts for `transports-http/request-body-too-large` and the existing `transports-graphql/request-body-too-large` Problem across registries and transports, while marking the HTTP status as runtime-configurable when `bodyLimitMiddleware.statusCode` overrides its 413 default.
- a8bc534: - fix: prevent static-file middleware bypasses on Croco Node adapter paths
- 1a209ad: Validate HTTP security middleware through explicit capability metadata instead of source text.
- 13c98eb: Log server Problem responses with the original Problem and request correlation while preserving public redaction and isolating logger failures.
- 5e57440: - fix(transports-http): send the headers configured by `securityHeadersMiddleware` (and other middleware that declares the `security-headers` capability) with static files and the SPA shell served by `listen({ staticDir })`. Apps that serve their UI this way now receive `X-Frame-Options`, `X-Content-Type-Options`, `Strict-Transport-Security` and, when enabled, `Content-Security-Policy` on HTML documents and assets. Review a custom `contentSecurityPolicy` value or `frameOptions` setting if the UI relies on inline styles, `data:` resources or being framed.
- 9695546: - fix(transports-http): answer dotfiles and unreachable paths under `staticDir` like missing files
- f22f68f: Apply decorated rate limits to HTTP controller methods by resolving named handlers and sharing request context values and rate limit results with guards.
- 2c68e9c: Reject request bodies with unsupported media types as RFC 7807 415 Problems before reading their bytes.
- 0f85719: Remove stale Content-Length headers from all response header sources after compression, regardless of header name casing.
- 4fe1d1e: Lambda request bodies preserve binary bytes when Base64 contains whitespace, URL-safe characters, or omitted padding, while malformed encodings still fail validation.
- 7667e26: Return application/problem+json for every ErrorHandler Problem Details response, including unhandled errors and non-Error exceptions.
- 28438b6: Reject aborted request bodies before handler dispatch and release pending readers without waiting for source cancellation to finish.
- dd4c235: Continue HTTP shutdown cleanup when diagnostic logging fails, preserving lifecycle failures and the shared deadline.
- 6754896: EntitlementGuard evaluates the framework Context or request tenant when principal and user tenant claims are absent. Conflicting tenant sources still fail before entitlement evaluation. Applications must validate tenant selection and organization membership before injecting these values; the guard checks tenant entitlements, not membership.

  HTTP pipelines reject conflicting request and HTTP context tenants before invoking guards, including AccessGuard-only routes. Request access remains available to exception filters; matching tenants and existing HTTP tenant injection remain supported.

- c37fe7c: Keep streaming HTTP response work in the original request trace until the body completes, fails, or is cancelled. A body failure marks the span as failed and records the cause while preserving the HTTP status sent to the client.
- d808f9d: Resolve `@User()`, `@CurrentPrincipal()`, and `@CurrentApiKey()` controller parameter decorators from request auth properties.
- 377c684: Bind parameters from refined, transformed, and piped object route contracts without decorator evaluation failures. Wrapped contracts validate once per request and inject their parsed output, preserving handler types and cross-field validation.

  RPC generation reports unsupported transformed path schemas with the JSON-safety diagnostic before checking path field bindings.

- Updated dependencies [5503326]
- Updated dependencies [029130d]
- Updated dependencies [839c7d0]
- Updated dependencies [87471c8]
- Updated dependencies [8bc3ca5]
- Updated dependencies [a661a90]
- Updated dependencies [d9affdf]
- Updated dependencies [edd8297]
- Updated dependencies [a6e5d99]
- Updated dependencies [d595f1a]
- Updated dependencies [0df6df9]
- Updated dependencies [7665cbd]
- Updated dependencies [7d6ec6b]
- Updated dependencies [f305867]
- Updated dependencies [eb80ac6]
- Updated dependencies [9684c00]
- Updated dependencies [c9de124]
- Updated dependencies [66ebeeb]
- Updated dependencies [31a6ed5]
- Updated dependencies [efe301f]
- Updated dependencies [93e89b7]
- Updated dependencies [ec0a465]
- Updated dependencies [28bc834]
- Updated dependencies [66c18a7]
- Updated dependencies [f74f7d9]
- Updated dependencies [85634b8]
- Updated dependencies [2ac9119]
- Updated dependencies [42e8d16]
- Updated dependencies [78f08f7]
- Updated dependencies [0645e1b]
- Updated dependencies [02eeb40]
- Updated dependencies [30379ca]
- Updated dependencies [a6d9468]
- Updated dependencies [dcf28f8]
- Updated dependencies [4b6e723]
- Updated dependencies [3783f28]
- Updated dependencies [6eb402f]
- Updated dependencies [47dbd57]
- Updated dependencies [a4d7e85]
- Updated dependencies [47495f9]
- Updated dependencies [4ca14ab]
- Updated dependencies [38cba9c]
- Updated dependencies [b278729]
- Updated dependencies [7008727]
- Updated dependencies [bebc2f6]
- Updated dependencies [6795b4d]
- Updated dependencies [7390b1b]
- Updated dependencies [28bd12e]
- Updated dependencies [fe51253]
- Updated dependencies [100c22e]
- Updated dependencies [6983e47]
- Updated dependencies [c3de6cc]
- Updated dependencies [868ea09]
- Updated dependencies [84a05bd]
- Updated dependencies [c1d0ed0]
- Updated dependencies [98ba459]
- Updated dependencies [d7b2bde]
- Updated dependencies [319d43e]
- Updated dependencies [269d9df]
- Updated dependencies [1380ce5]
- Updated dependencies [7de73a5]
- Updated dependencies [64af41f]
- Updated dependencies [7cdfcae]
- Updated dependencies [f8806d7]
- Updated dependencies [c91a72b]
- Updated dependencies [30bad55]
- Updated dependencies [121b830]
- Updated dependencies [ba1c12d]
- Updated dependencies [0e658fc]
- Updated dependencies [34b6c3d]
- Updated dependencies [3b99ee8]
- Updated dependencies [cb61f2e]
- Updated dependencies [13cfab4]
- Updated dependencies [f05e38e]
- Updated dependencies [ade3461]
- Updated dependencies [e9e2d49]
- Updated dependencies [d0ed66c]
- Updated dependencies [9404839]
- Updated dependencies [2d74ff8]
- Updated dependencies [b07ae3a]
- Updated dependencies [5d08b1b]
- Updated dependencies [99ace13]
- Updated dependencies [08cfa9b]
- Updated dependencies [1084825]
- Updated dependencies [81ed45b]
- Updated dependencies [24f2385]
- Updated dependencies [21bfb6e]
- Updated dependencies [3434d4b]
- Updated dependencies [fb1faf9]
- Updated dependencies [26f4b9e]
- Updated dependencies [88c6ce1]
- Updated dependencies [7c632bb]
- Updated dependencies [772a244]
- Updated dependencies [2bbb09f]
- Updated dependencies [d9ab40a]
- Updated dependencies [1d12013]
- Updated dependencies [50c8c7d]
- Updated dependencies [939af32]
- Updated dependencies [7dc3a10]
- Updated dependencies [3853d82]
- Updated dependencies [935d29f]
- Updated dependencies [583588d]
- Updated dependencies [8062e80]
- Updated dependencies [da978b0]
- Updated dependencies [718ee7d]
- Updated dependencies [f438532]
- Updated dependencies [51df5f6]
- Updated dependencies [527475f]
- Updated dependencies [2cc5438]
- Updated dependencies [fd05e42]
- Updated dependencies [0b5a8fa]
- Updated dependencies [c008825]
- Updated dependencies [98fcaed]
- Updated dependencies [f647df2]
- Updated dependencies [d1a03e6]
- Updated dependencies [3342494]
- Updated dependencies [77794c4]
- Updated dependencies [1ddca3b]
- Updated dependencies [da9925f]
- Updated dependencies [d99ede2]
- Updated dependencies [34114fd]
- Updated dependencies [50db523]
- Updated dependencies [5fc43c0]
- Updated dependencies [7df16bb]
- Updated dependencies [014e7dd]
- Updated dependencies [ea742a4]
- Updated dependencies [eb8003d]
- Updated dependencies [7e46a3d]
- Updated dependencies [9ed442c]
- Updated dependencies [ba8b08c]
- Updated dependencies [c1ce071]
- Updated dependencies [8565d48]
- Updated dependencies [2f157b4]
- Updated dependencies [639abfe]
- Updated dependencies [0fa2546]
- Updated dependencies [077bb26]
- Updated dependencies [91e7bb6]
- Updated dependencies [008f3f0]
- Updated dependencies [0584573]
- Updated dependencies [500c048]
- Updated dependencies [c9c1c1d]
- Updated dependencies [543eda3]
- Updated dependencies [09c48b3]
- Updated dependencies [6489abb]
- Updated dependencies [fd16580]
- Updated dependencies [6aeb0b0]
- Updated dependencies [cd98718]
- Updated dependencies [2973efe]
- Updated dependencies [daef820]
- Updated dependencies [1f6522c]
- Updated dependencies [9b997bb]
- Updated dependencies [6d81e46]
- Updated dependencies [5d620c2]
- Updated dependencies [ec75eb4]
- Updated dependencies [101a7f1]
- Updated dependencies [b7f9b68]
- Updated dependencies [7aabe26]
- Updated dependencies [1b39af2]
- Updated dependencies [2fc3841]
- Updated dependencies [3648511]
- Updated dependencies [dda0a50]
- Updated dependencies [15e39cc]
- Updated dependencies [f0d4db7]
- Updated dependencies [03ea9aa]
- Updated dependencies [9f681cf]
- Updated dependencies [7d248c5]
- Updated dependencies [00ac668]
- Updated dependencies [9b379dd]
- Updated dependencies [ba1974d]
- Updated dependencies [bef753f]
- Updated dependencies [04ea69c]
- Updated dependencies [558c255]
- Updated dependencies [96b6b80]
- Updated dependencies [ab4453f]
- Updated dependencies [dd330ef]
- Updated dependencies [be7408f]
- Updated dependencies [969d87e]
- Updated dependencies [6fa6843]
- Updated dependencies [6069742]
- Updated dependencies [7d9c92b]
- Updated dependencies [148a35f]
- Updated dependencies [210015b]
- Updated dependencies [582b311]
- Updated dependencies [0f13699]
- Updated dependencies [2dc0e85]
- Updated dependencies [16cc286]
- Updated dependencies [de9912a]
- Updated dependencies [1255323]
- Updated dependencies [bc338cc]
- Updated dependencies [734c41b]
- Updated dependencies [4d3b429]
- Updated dependencies [f445c2d]
- Updated dependencies [2724540]
- Updated dependencies [1216b88]
- Updated dependencies [0d662c6]
- Updated dependencies [b91d384]
- Updated dependencies [ba6ba75]
- Updated dependencies [616f69e]
- Updated dependencies [1581edc]
- Updated dependencies [da23725]
- Updated dependencies [db1f8ba]
- Updated dependencies [05c9c45]
- Updated dependencies [3324c5c]
- Updated dependencies [76be188]
- Updated dependencies [a5c0343]
- Updated dependencies [fd6ba57]
- Updated dependencies [2bcfa27]
- Updated dependencies [1989ed4]
- Updated dependencies [d52f81f]
- Updated dependencies [849f645]
- Updated dependencies [b228e78]
- Updated dependencies [eed5e70]
- Updated dependencies [10f3601]
- Updated dependencies [bf62995]
- Updated dependencies [5dac3cc]
- Updated dependencies [3bb5093]
- Updated dependencies [a7b2d59]
- Updated dependencies [6f8080b]
- Updated dependencies [1f3aeb7]
- Updated dependencies [e039e2d]
- Updated dependencies [a90659b]
- Updated dependencies [c30879a]
- Updated dependencies [26bcc38]
- Updated dependencies [cfdc20a]
- Updated dependencies [0b5e89b]
- Updated dependencies [8ab3c0e]
- Updated dependencies [98f7987]
- Updated dependencies [a582e9e]
- Updated dependencies [3d9e585]
- Updated dependencies [37dab98]
- Updated dependencies [00ec1c5]
- Updated dependencies [7aa41e2]
- Updated dependencies [02b2e26]
- Updated dependencies [225e48a]
- Updated dependencies [538ab3d]
- Updated dependencies [a4a5a49]
- Updated dependencies [17c8730]
- Updated dependencies [9541bd0]
- Updated dependencies [8442e7c]
- Updated dependencies [8bd8253]
- Updated dependencies [9a03a84]
- Updated dependencies [0d662c6]
- Updated dependencies [67e0cbe]
- Updated dependencies [163b65c]
- Updated dependencies [e3bb85e]
- Updated dependencies [6a60235]
- Updated dependencies [fb10b5f]
- Updated dependencies [bdf13e1]
- Updated dependencies [4a15ff9]
- Updated dependencies [a7df589]
- Updated dependencies [71ea304]
- Updated dependencies [dbd8b0d]
- Updated dependencies [3c602fc]
- Updated dependencies [8c2b316]
- Updated dependencies [d975ce5]
- Updated dependencies [986ce2d]
- Updated dependencies [8630cf3]
- Updated dependencies [b175b28]
- Updated dependencies [31636bb]
- Updated dependencies [edeef70]
- Updated dependencies [f92404b]
- Updated dependencies [44fb02d]
- Updated dependencies [b4e8ae4]
- Updated dependencies [1c843a5]
- Updated dependencies [a7179f2]
- Updated dependencies [45882f1]
- Updated dependencies [a8d733b]
- Updated dependencies [2a6e12c]
- Updated dependencies [21c0e1c]
- Updated dependencies [370ee55]
- Updated dependencies [f0c328e]
- Updated dependencies [6bac6de]
- Updated dependencies [c631b69]
- Updated dependencies [b94097f]
- Updated dependencies [796290f]
- Updated dependencies [eb2a238]
- Updated dependencies [efb33f9]
- Updated dependencies [4b1f8e0]
- Updated dependencies [157089a]
- Updated dependencies [df8d018]
- Updated dependencies [47b942b]
- Updated dependencies [a458c5c]
- Updated dependencies [8bf1a44]
- Updated dependencies [3ae15ed]
- Updated dependencies [4b63c55]
- Updated dependencies [c8e39b5]
- Updated dependencies [5d54fb4]
- Updated dependencies [c0a92bf]
- Updated dependencies [78e8e81]
- Updated dependencies [19bdcd1]
- Updated dependencies [16ff048]
- Updated dependencies [4c2a077]
- Updated dependencies [55b4c7a]
- Updated dependencies [0729c1d]
- Updated dependencies [8030154]
- Updated dependencies [061d4bc]
- Updated dependencies [185a67d]
- Updated dependencies [c37617d]
- Updated dependencies [fa3d91d]
- Updated dependencies [657d8fc]
- Updated dependencies [3f99747]
- Updated dependencies [1aa8b0e]
- Updated dependencies [6aaafc8]
- Updated dependencies [8da7f5e]
- Updated dependencies [e01478b]
- Updated dependencies [badfb5c]
- Updated dependencies [40d2f06]
- Updated dependencies [b8ce34d]
- Updated dependencies [95bdfb0]
- Updated dependencies [20eccc9]
- Updated dependencies [aa14cc5]
- Updated dependencies [a2353be]
- Updated dependencies [97ebbe0]
- Updated dependencies [affa795]
- Updated dependencies [6230b8a]
- Updated dependencies [f559043]
- Updated dependencies [c18f79a]
- Updated dependencies [bd3bf6f]
- Updated dependencies [5584cd6]
- Updated dependencies [c4bea72]
- Updated dependencies [94d461c]
- Updated dependencies [4f66c5d]
- Updated dependencies [223bbb3]
- Updated dependencies [72fbcd0]
- Updated dependencies [f2798d2]
- Updated dependencies [8208211]
- Updated dependencies [fb810a9]
- Updated dependencies [b38bee1]
- Updated dependencies [c7299d2]
- Updated dependencies [0530556]
- Updated dependencies [350833d]
- Updated dependencies [63ee9fc]
- Updated dependencies [c0b7a0a]
- Updated dependencies [e745cc9]
- Updated dependencies [3e565ba]
- Updated dependencies [64230e2]
- Updated dependencies [d4d0624]
- Updated dependencies [049b25e]
- Updated dependencies [1884ceb]
- Updated dependencies [7328ec4]
- Updated dependencies [d77aedc]
- Updated dependencies [92f606b]
- Updated dependencies [b07fb90]
- Updated dependencies [56f440b]
- Updated dependencies [33d4b2f]
- Updated dependencies [f5503fd]
- Updated dependencies [54f9a57]
- Updated dependencies [e4bfcb2]
- Updated dependencies [65f9c8a]
- Updated dependencies [c57ba6e]
- Updated dependencies [e9db5a8]
- Updated dependencies [4505d13]
- Updated dependencies [c5eee6e]
- Updated dependencies [f24f196]
- Updated dependencies [cc8106d]
- Updated dependencies [f766166]
- Updated dependencies [0efaa4f]
- Updated dependencies [7d177a1]
- Updated dependencies [ce1a95b]
- Updated dependencies [a2760e3]
- Updated dependencies [afd50b0]
- Updated dependencies [10fc7b4]
- Updated dependencies [753b3cd]
- Updated dependencies [f17460a]
- Updated dependencies [d1d35ee]
- Updated dependencies [1d7b9f0]
- Updated dependencies [ab51ace]
- Updated dependencies [dc652ab]
- Updated dependencies [a846f7e]
- Updated dependencies [1e313a1]
- Updated dependencies [26fb699]
- Updated dependencies [5575357]
- Updated dependencies [dc2c367]
- Updated dependencies [c11a9b4]
- Updated dependencies [8aa72a1]
- Updated dependencies [13940c4]
- Updated dependencies [c47b35f]
- Updated dependencies [2678364]
- Updated dependencies [037c3c4]
- Updated dependencies [5e64d94]
- Updated dependencies [344995f]
- Updated dependencies [c0c9679]
- Updated dependencies [286a5ad]
- Updated dependencies [918a960]
- Updated dependencies [44c16c9]
- Updated dependencies [85b2665]
- Updated dependencies [f141c18]
- Updated dependencies [7f7ccee]
- Updated dependencies [25bfb06]
- Updated dependencies [5fd5589]
- Updated dependencies [5feb5b8]
- Updated dependencies [f0f20c2]
- Updated dependencies [605d41d]
- Updated dependencies [a34879e]
- Updated dependencies [6234fdf]
- Updated dependencies [310b510]
- Updated dependencies [115ed96]
- Updated dependencies [952f2f0]
- Updated dependencies [d1198c2]
- Updated dependencies [2742cbc]
- Updated dependencies [555d5fe]
- Updated dependencies [95cedd9]
- Updated dependencies [1d5ed40]
- Updated dependencies [3468857]
- Updated dependencies [03b19a1]
- Updated dependencies [847ecbf]
- Updated dependencies [d1f7857]
- Updated dependencies [80d86ff]
- Updated dependencies [bd95a2c]
- Updated dependencies [422326b]
- Updated dependencies [6f3c5b4]
- Updated dependencies [9163f70]
- Updated dependencies [cff5db8]
- Updated dependencies [37b79ce]
- Updated dependencies [09aeaac]
- Updated dependencies [4c5f2b6]
- Updated dependencies [aa1924d]
- Updated dependencies [fd018ed]
- Updated dependencies [01ed4e5]
- Updated dependencies [5306098]
- Updated dependencies [6cb0a5c]
- Updated dependencies [81a3d25]
- Updated dependencies [fa8eea4]
- Updated dependencies [be64cc8]
- Updated dependencies [86f354b]
- Updated dependencies [ae4a089]
- Updated dependencies [ac94fc6]
- Updated dependencies [4926f9f]
- Updated dependencies [3a9e51d]
- Updated dependencies [0026f76]
- Updated dependencies [f22f68f]
- Updated dependencies [c5fb714]
- Updated dependencies [2c68e9c]
- Updated dependencies [86eb935]
- Updated dependencies [fccf65b]
- Updated dependencies [65f3fdc]
- Updated dependencies [da7d9e0]
- Updated dependencies [d0b77fd]
- Updated dependencies [84fa44f]
- Updated dependencies [2e2f874]
- Updated dependencies [a8d5455]
- Updated dependencies [3cca753]
- Updated dependencies [3bea8bb]
- Updated dependencies [e1b6e54]
- Updated dependencies [28c3ab5]
- Updated dependencies [5140811]
- Updated dependencies [df1124c]
- Updated dependencies [6107afa]
- Updated dependencies [80f4ce9]
- Updated dependencies [0197196]
- Updated dependencies [5d9a8df]
- Updated dependencies [95be142]
- Updated dependencies [f9193be]
- Updated dependencies [6d6863f]
- Updated dependencies [aa19802]
- Updated dependencies [2f21a14]
- Updated dependencies [e36d9f3]
- Updated dependencies [a7bf96e]
- Updated dependencies [60270d5]
- Updated dependencies [c1ffad6]
- Updated dependencies [97ba64a]
- Updated dependencies [d0ac805]
- Updated dependencies [6542499]
- Updated dependencies [c37fe7c]
- Updated dependencies [d808f9d]
- Updated dependencies [ff35df4]
- Updated dependencies [3e2e6f7]
- Updated dependencies [ea4d1d1]
- Updated dependencies [51d2d51]
- Updated dependencies [7b1505b]
- Updated dependencies [b0eb7c7]
- Updated dependencies [8c1acbd]
- Updated dependencies [683bd47]
- Updated dependencies [99da854]
- Updated dependencies [746c954]
- Updated dependencies [25f2035]
- Updated dependencies [f9869f1]
- Updated dependencies [c80ce21]
- Updated dependencies [589087a]
- Updated dependencies [3aec14e]
- Updated dependencies [b8fdd47]
- Updated dependencies [9b96858]
- Updated dependencies [d2539a0]
- Updated dependencies [ae125e4]
- Updated dependencies [b242060]
- Updated dependencies [1b201e5]
- Updated dependencies [713cf3b]
- Updated dependencies [8a1dad8]
- Updated dependencies [3bd0a5a]
- Updated dependencies [e030c39]
- Updated dependencies [abb5e10]
- Updated dependencies [57b786f]
- Updated dependencies [facdc89]
- Updated dependencies [87e0994]
- Updated dependencies [87a375e]
- Updated dependencies [3f61772]
- Updated dependencies [1c9ac74]
- Updated dependencies [4afb5cf]
- Updated dependencies [62885fe]
- Updated dependencies [525847a]
- Updated dependencies [335a5c4]
- Updated dependencies [b65ed66]
- Updated dependencies [76e734f]
- Updated dependencies [7e88b45]
- Updated dependencies [5d93fd4]
- Updated dependencies [7653376]
- Updated dependencies [70fd27f]
- Updated dependencies [8e19e13]
- Updated dependencies [6d10475]
- Updated dependencies [f090217]
- Updated dependencies [0e0a46c]
- Updated dependencies [a144d94]
- Updated dependencies [4f125b6]
- Updated dependencies [973b270]
- Updated dependencies [f486287]
- Updated dependencies [913c441]
- Updated dependencies [2c5dbab]
- Updated dependencies [47c98a4]
- Updated dependencies [6bf9519]
- Updated dependencies [377c684]
- Updated dependencies [370ee55]
- Updated dependencies [370ee55]
  - @croco/problems-core@1.0.0
  - @croco/protocols-core@0.2.0
  - @croco/protocols-rest@0.1.0
  - @croco/diagnostics-core@0.1.0
  - @croco/events-core@0.1.0
  - @croco/ratelimit-core@0.1.0
  - @croco/framework-context@0.1.0
  - @croco/framework-module@0.1.0
  - @croco/health-core@1.0.0
  - @croco/framework-logger@0.0.5

## 0.0.4

### Patch Changes

- 4d8f094: - Generated REST/Lambda and Cloudflare worker apps now bootstrap with the required HTTP security middleware instead of disabling security validation.
  - Missing required HTTP security middleware now fails with `CROCO_HTTP_SECURITY_001` while preserving the previous slash-form code as `legacyCode`.
- 6769a7f: - fix: enforce core coverage spine baseline
- 51b0f14: - fix: make benchmark gate evidence enforce-ready
- a77425f: - Expand strict contract typecheck coverage to REST, OpenAPI, RPC codegen, and HTTP transport package configs.
- 6148ed3: Expose a canonical REST contract graph with route diagnostics and add a contract check path before OpenAPI and RPC client generation.
- ee924c0: Expose an opt-in local Dev Inspector that shows redacted request runtime timelines, DI snapshots, event handling, retry attempts, and Problem outcomes.
- 5403360: HTTP apps now expose a DI bootstrap validation policy that fails fast by default, with explicit warn/off migration modes for legacy unregistered providers.
- da861c8: Expose instance-bound graceful shutdown controllers so multiple HTTP apps in one process can shut down independently without sharing request rejection state.
- e108899: HTTP compression middleware now returns encoded response bytes whenever it advertises `Content-Encoding`, while preserving threshold, content type, and error-response skip behavior.
- c0c7215: Return the canonical `@croco/health-core` readiness contract from HTTP health endpoints.

  `/ready` and `/health/ready` now return `{ status: "up" | "down", results: [...] }` instead of the previous transport-local `{ status: "ok" | "error", checks: ... }` body shape.

- 42bc50e: HTTP telemetry middleware now records and logs degraded setup failures while preserving fallback request handling.
- 9f7e769: Fix Lambda event/context helpers to read the Lambda execution env from the Hono context passed through Croco raw route parameters.
- 000e999: HTTP request telemetry now wraps controller execution, Problem responses include trace/request metadata, middleware short-circuit responses keep their intended status, and Lambda handlers can run an explicit flush callback before returning.
- 8a85c6a: Formalize HTTP operational endpoint contracts and diagnostics exposure policy while routing HTTP readiness execution through `@croco/health-core`.
- 9556d22: Add CI-oriented operational checks with token-guarded diagnostics smoke coverage and app-provided diagnostics provider registration.
- f40eb63: Expose canonical operations endpoints and add `croco ops status` for machine-readable and human-readable runtime status checks.
- b6449cc: HTTP runtime packages now require a patched Hono range so production dependency audits do not include known high-severity Hono advisories.
- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.
- 58b689a: HTTP rate-limit outcome skip flags now refund successful limiter checks so skipped success or failure responses do not consume quota, with core and Upstash stores exposing the matching refund contract.
- eeebc70: Rate-limit 429 Problem responses now include retry and quota headers when headers are enabled.
- 9c2ac20: Expose deterministic request pipeline execution graphs with middleware, guard, policy, interceptor, handler, and filter phases.
- de7610e: Runtime context capability support is now exposed as a shared type-level matrix, and unsupported runtime/capability combinations fail typecheck or runtime context creation instead of degrading silently.
- 14bd9f8: - Runtime capability manifests can now be emitted and compared for Node, Lambda, and Cloudflare Workers with deterministic `RuntimeCapabilityManifest v1` output.
  - Unsupported runtime capability use now carries the stable `CROCO_RUNTIME_CAPABILITY_001` diagnostic context.
  - Generated apps now write `croco-runtime-capability.manifest.json`, and doctor/smoke checks validate the manifest for supported runtime targets.
- 0618b12: Runtime capability support now includes explicit filesystem, Node API, and request lifecycle flags for Node, Lambda, and Cloudflare Workers request contexts.
- 41ee87a: Expose a request-scoped `RuntimeContext` contract for Node, AWS Lambda, and Cloudflare Workers runtime metadata.
- 7442f1c: `CrocoApp.listen()` now installs its Node server adapter dependency in production installs.
- bc5594d: Declare zod as a runtime dependency so exported ParamResolver declarations resolve in clean installs.
- Updated dependencies [4d8f094]
- Updated dependencies [6769a7f]
- Updated dependencies [d281518]
- Updated dependencies [ea14bd4]
- Updated dependencies [2ceb6c4]
- Updated dependencies [73e430a]
- Updated dependencies [a77425f]
- Updated dependencies [2631037]
- Updated dependencies [529c7fd]
- Updated dependencies [f3951f3]
- Updated dependencies [6148ed3]
- Updated dependencies [779fa6f]
- Updated dependencies [988f072]
- Updated dependencies [0b43229]
- Updated dependencies [ee924c0]
- Updated dependencies [5403360]
- Updated dependencies [e12e825]
- Updated dependencies [6831875]
- Updated dependencies [9cd8667]
- Updated dependencies [2f0dae2]
- Updated dependencies [ddfc6d1]
- Updated dependencies [9c1bc2e]
- Updated dependencies [38727f9]
- Updated dependencies [b524ca3]
- Updated dependencies [a61dcd4]
- Updated dependencies [8a85c6a]
- Updated dependencies [4c7fcd9]
- Updated dependencies [1dc1607]
- Updated dependencies [8c5b00c]
- Updated dependencies [48ce207]
- Updated dependencies [6c26eb4]
- Updated dependencies [f8842d3]
- Updated dependencies [9a2040b]
- Updated dependencies [955b02e]
- Updated dependencies [d707a0c]
- Updated dependencies [d117fca]
- Updated dependencies [58b689a]
- Updated dependencies [cac7e99]
- Updated dependencies [aacdad6]
- Updated dependencies [9c2ac20]
- Updated dependencies [1489bfa]
- Updated dependencies [de7610e]
- Updated dependencies [14bd9f8]
- Updated dependencies [0618b12]
- Updated dependencies [41ee87a]
- Updated dependencies [c54e7b5]
- Updated dependencies [d215344]
- Updated dependencies [a3458cc]
- Updated dependencies [d1552a5]
- Updated dependencies [3ca4a69]
- Updated dependencies [f8e4056]
- Updated dependencies [bb59160]
- Updated dependencies [ac9118b]
- Updated dependencies [d314bd4]
- Updated dependencies [83ac49f]
  - @croco/diagnostics-core@0.0.4
  - @croco/protocols-core@0.1.0
  - @croco/events-core@0.0.4
  - @croco/protocols-rest@0.0.4
  - @croco/framework-context@0.0.4
  - @croco/health-core@0.0.4
  - @croco/problems-core@0.0.4
  - @croco/framework-logger@0.0.4
  - @croco/ratelimit-core@0.0.4

## 0.0.3

### Patch Changes

- 99f2a6b: add self-diagnosing subsystem (@croco/diagnostics-core)
- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
- 99f2a6b: fix: resolve component singleton DI and HTTP telemetry status mapping bugs
- 99f2a6b: raise runtime dependency floors to patched security releases
- Updated dependencies [99f2a6b]
- Updated dependencies [99f2a6b]
- Updated dependencies [99f2a6b]
  - @croco/diagnostics-core@0.0.3
  - @croco/events-core@0.0.3
  - @croco/framework-context@0.0.3
  - @croco/framework-logger@0.0.3
  - @croco/problems-core@0.0.3
  - @croco/protocols-core@0.0.3
  - @croco/protocols-rest@0.0.3
  - @croco/ratelimit-core@0.0.3
