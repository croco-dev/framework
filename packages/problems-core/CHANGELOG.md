# @croco/problems-core

## 1.0.0

### Major Changes

- fd16580: Generated applications now call tenant-scoped vendor SDK clients through an application-owned text-generation function, preserve provider results and usage receipts across downstream delivery failures, and refuse automatic re-inference when provider acceptance is unknown.

  Replace the retired generic LLM engine, model registry, decorators, provider facade, and provider conformance helper with `@croco/ai-usage` for SDK-independent token, pricing, quota, event, and telemetry ingestion. Existing `llm.*` meter identifiers remain unchanged for stored-usage compatibility.

  `MeteringService.getRecordStatus` exposes missing, active, retryable, persistence-uncertain, delivery-pending, rejected, and completed states so receipt recovery can replay idempotent persistence and resume persisted deliveries without reapplying quota or treating quota rejection as a successful charge.

  Problem code migration:
  - Replace `llm-metering/cost-limit-exceeded`, `llm-metering/pricing-not-found`, `llm-metering/pricing-registry-conflict`, `llm-metering/quota-exceeded`, and `llm-metering/record-failed` with their `ai-usage/*` equivalents.
  - Remove branches for `ai-saas/model-not-found`, `EMBEDDING_ERROR`, `GENERATION_ERROR`, `LLM_PROVIDER_NOT_FOUND`, `LLM_SERVICE_ERROR`, `MODEL_NOT_FOUND`, `STRUCTURED_OUTPUT_ERROR`, `TOKEN_LIMIT_EXCEEDED`, and `TOOL_EXECUTION_ERROR`; feature code now validates its own SDK call contract.
  - Remove branches for `llm-core/completion-event-publication-failed`, `llm-core/invalid-llm-prompt`, `llm-core/invalid-llm-response`, `llm-core/llm-service-not-initialized`, `llm-core/operation-aborted`, and `llm-core/rate-limit-exceeded`; there is no framework engine replacement.
  - Remove branches for `llm-metering/service-required`; applications inject `AiUsageIngestService` explicitly.
  - Remove branches for `llm-openai/aborted`, `llm-openai/authentication-failed`, `llm-openai/invalid-response`, `llm-openai/missing-config`, `llm-openai/rate-limited`, `llm-openai/retryable-upstream`, `llm-openai/terminal-upstream`, and `llm-openai/validation-failed`; map vendor SDK failures at the feature boundary.

- 918a960: Reject Problem extensions that could override core fields or fail JSON serialization while preserving nested JSON-safe data. Problem evidence is now immutable after construction, and optional evidence is omitted instead of being emitted as `undefined`.

  Provider HTTP diagnostics now expose `upstreamStatus` instead of the reserved `status` extension. Invitation state uses `invitationStatus`, outbound webhook state uses `deliveryStatus`, and runtime contract mismatch evidence uses `baselineCanonical` and `actualCanonical` instead of `baseline` and `actual`. Consumers that inspect these diagnostic extensions must migrate to the new field names.

### Minor Changes

- 319d43e: Keep the first Clerk organization tenant claim authoritative under concurrent registration. Custom
  `TenantMappingStore` adapters must replace `set()` with an atomic create-if-absent `claim()` and can
  verify separate clients against the shared conformance suite.
- 2bbb09f: Licensed subscription quantities now converge from committed membership evidence through explicit provider capabilities, versioned reconciliation intents, stale-update protection, and bounded repair scans.
- c9c1c1d: Provide scoped TestKernel virtual time, seeded IDs and random values, environment snapshots, outbound-call denial, replay metadata, and deterministic leak diagnostics. Retry backoff, task timeouts, and in-memory rate-limit stores can now consume injected time and randomness without global timer or random patches.
- 03ea9aa: Plan changed tests from executable assurance artifact impact and record advisory full-suite selection misses before enforcement.
- eb2a238: Stop shipping declaration source locations in `CROCO_PROBLEM_CODE_REGISTRY`.

  Entries of `CROCO_PROBLEM_CODE_REGISTRY.problems` no longer have `sources`, and entries of
  `dynamicCodeFactories` no longer have `source`. The `CrocoProblemRegistry` type changes with them.
  `dynamicCodeFactories` entries are now ordered by `className` instead of declaration order.
  Codes, categories, statuses, recovery metadata and lifecycle are unchanged, and
  `docs/problem-code-registry.json` keeps every source location.

  Before this change, moving a Problem declaration by one line in any package rewrote the module
  compiled into `@croco/problems-core`, which invalidated the build and test cache of every package
  that depends on it.

  The packaged constant no longer satisfies `ProblemCodeRegistry`. Do not pass it to
  `assertProblemCodeRegistryValid()` or `getProblemCodeRegistryValidationErrors()`: the call fails to
  typecheck, and an untyped call throws a `TypeError` when it reads the missing locations.

  Migration: read source locations from `docs/problem-code-registry.json` in the croco-dev/framework
  repository at the release tag. The file is not part of the npm package.

- a34879e: Customers can save and resume private resources through current permission checks,
  with revisioned completion, pinning, and removal that suppresses automatic recent
  updates. PostgreSQL preserves scoped state and audited retention policies; React
  saved items and the operator console use the same policy service.

  The public Problem registry includes saved-intent input, access, administration,
  and revision conflict codes with their existing category recovery policies.

- 0197196: Include upstream provider failures, inherited membership codes, and CLI installation failures in the Problem registry. Runtime-dependent entries expose finite category and status sets, and generated client types retain the possible status union. Registry generation now rejects unaccounted concrete Problem classes and records runtime code factories explicitly.

### Patch Changes

- 5503326: Add Firebase Cloud Messaging push delivery with canonical content, bounded batch concurrency, sanitized failure classification, and explicit readiness diagnostics. Add scoped push endpoint registration, refresh, rotation, terminal invalidation, and application-triggered stale endpoint maintenance with durable delivery evidence.

  Replaying a persisted dispatch reconciles acceptance and terminal token-invalid events after a delivery-event store outage without sending the notification again. If dispatch persistence failed, notification replay can recover an endpoint-invalidating outcome from the settled task's saved failure code when the provider declares that code. Endpoint refresh preserves the latest `lastSeenAt` value when registrations overlap, and stale cleanup rechecks its cutoff when invalidating.

  Replace `PushEndpoint.token` with an opaque `tokenReference` and remove `PushTokenResolver` from `StoreBackedRecipientDirectory`. Applications must keep tokens in a vault and configure the `FcmProvider` option `resolveToken` so persisted notification jobs contain references only. FCM does not guarantee idempotency-key deduplication.

  Contact-policy dispatches retain provider acceptance and terminal token-invalid evidence independently of unknown budget acceptance. Replay validates the payload and campaign before repairing events, preserves prior dispatch evidence when eligibility changes, and never resends or releases unknown budget automatically.

- 029130d: Joined nested transactions reject a configured timeout before running the callback.
- 839c7d0: Lifecycle default dedupe now preserves the redeliverable source event identity instead of estimating it from timestamps or payloads. Missing source identity fails with `lifecycle-core/source-identity-missing`, same-identity redelivery returns the same logical run, conflicting payloads fail with `lifecycle-core/source-payload-conflict`, and legacy default receipts keep deduping during migration.
- 87471c8: Regenerate the problem code registry union types for the new cursor pagination limit code.
- 8bc3ca5: fix(notifications-resend): classify exhausted internal retries as Resend upstream Problems
- a661a90: AccessEngine isolates trace sink failures so a rejecting audit sink no longer turns an allow decision into an error. Sink failures are reported through access.observability-delivery-failed telemetry with sanitized error identity.
- d9affdf: fix(triggers-qstash): honor disabled cron triggers and timezone in QStash sync
- edd8297: Resolve missing-key and repeated deletes in InMemoryStorageProvider and Cloudflare Images, matching R2 and Cloudinary. Storage provider conformance now checks both deletion paths, with the Cloudflare mock returning 404 for missing images.

  Publish the diagnostic registry with the updated Cloudflare source locations.

- a6e5d99: Convert non-form-data server action POST bodies to `meta-vite/server-action-invalid-content-type` (415) problem+json instead of propagating the raw `request.formData()` TypeError. Malformed bodies that arrive with a form content type now surface as `meta-vite/server-action-malformed-body` (400).
- d595f1a: Node static file serving now emits `ETag`/`Last-Modified` with `Cache-Control`, answers conditional requests with `304`, and streams files above the configured size threshold instead of buffering every response.
- 0df6df9: Compute tenant-scoped value-action retention, cohorts, and frequency from normalized observations and present their provenance in an authorized admin workbench.
- 7665cbd: Registered policies can be edited, reviewed, scheduled, published, and resolved by scoped revision, with PostgreSQL persistence and an admin console using the same release contract.
- 7d6ec6b: Applications can publish scoped in-app experiences at registered placements, render the same server decision during hydration, and durably confirm visible displays and dismissals.
- f305867: Add code-registered promotion offers with controlled eligibility, stacking, and budget. Policies pin benefit snapshots into quotes and claims so later revisions never rewrite confirmed terms. Trial credits fulfill through the existing credit ledger adapter (server-only `@croco/promotions-core/credit-grant` subpath); discount quotes stay pure minor-unit math and never claim an unimplemented provider feature. The browser-safe root barrel depends only on problems-core so generated console-web Vite builds no longer pull node-only modules.
- eb80ac6: Add explicit referral attribution from a shared link through qualification to dual-side benefits. Programs pin benefit snapshots, conversion windows, and qualifying actions; the first valid claim for a recipient inside a program family wins, and later claims are held as duplicates. Qualification and novelty come from authoritative app-owned server sources, never from client assertions or IP/device similarity. Benefits fulfill per side with deterministic idempotency keys, so one side may succeed while the other stays pending without re-paying the completed side on retry. Trial credits fulfill through the existing credit ledger adapter (server-only `@croco/referral-core/credit-grant` subpath) with an explicit account-mapping resolver; link tokens are issued via `@croco/referral-core/link-token` with hash-only persistence. The browser-safe root barrel depends only on problems-core so generated console-web Vite builds no longer pull node-only modules.
- 9684c00: Add allocation-quality experiment review: fixed-window summaries keep the randomized denominator, report SRM with small-sample guardrails, and separate treatment reach from outcomes without automatic winners.
- c9de124: Implement real React Flight RSC path (#2835): official `@vitejs/plugin-rsc`
  encoder in an isolated `react-server` child process, official
  `react-server-dom-webpack/client` decode plus `react-dom/server` HTML render in
  `RenderServer`, negotiated HTML vs Flight on one path with manifest-version
  diagnostics, explicit server-reference failure, per-call Server Action origin
  checks, and the Node production-build proof in `examples/rsc-node-example`.

  The client manifest version is now per client build: `crocoMetaVitePlugin`
  records the client build id in `dist/client/croco-rsc-client-build.json`,
  `resolveRscClientManifestVersion` composes it into the negotiated version, and
  `createRscBrowserFlightHeaders` lets a browser echo the version its document
  was rendered with. A Flight request carrying a different version is refused.

  The browser half of that handshake is exported from a new `@croco/meta-vite`
  subpath, `./rsc/browser`: the package root is a server entry (it pulls in Node
  builtins through the render and build modules), so a client bundle cannot
  import it. `createRscBrowserFlightHeaders`, `readRscClientManifestVersion`, and
  the manifest constants are reachable from `./rsc/browser`; the implementation
  stays owned by the root module, so both paths share one contract.

  Problem codes `meta-vite/rsc-client-manifest-mismatch`,
  `meta-vite/rsc-client-reference-missing`, `meta-vite/rsc-flight-not-acceptable`,
  `meta-vite/rsc-server-reference-unsupported`, `meta-vite/rsc-flight-encode-failed`,
  `meta-vite/rsc-flight-encode-timeout`, `meta-vite/rsc-flight-encode-aborted`,
  `meta-vite/rsc-encoder-entry-invalid-input`, `meta-vite/rsc-client-build-id-invalid`,
  `meta-vite/server-action-duplicate-registration` and
  `meta-vite/server-action-forbidden-origin` get recovery metadata in the problem
  registry, replacing the per-category defaults for these RSC and Server Action
  codes. `meta-vite/rsc-flight-context-unsupported` is new: the isolated encoder
  renders in a child process over a JSON pipe, so a route that would need host
  context values cannot be served and is refused instead of rendering them as
  `undefined`. It carries recovery metadata that states this and marks it
  `not-retryable`.

  A 5xx Problem answered from the render server now returns its code and a fixed
  title instead of its message: the encoder's messages carry route, platform, and
  timeout detail that the registry holds `operator-only`, so that detail goes to
  the log while the response stays redacted.

  `@croco/frontend-react` takes a patch: its development `react` and `react-dom`
  versions move to the pinned 19.2.6 so the workspace hoists a single React
  resolution against the new peers. `@croco/meta-vite` also records
  `"./package.json"` in its workspace exports map, which keeps the isolated
  encoder's package-manifest fallback resolvable now that the map exists.

  Three corrections to the Flight response path that this review round surfaced:
  - The Flight response no longer commits `200` before the encoder proved it can
    render. A server component that fails to import errors on the stream after
    it was handed back, so previously a client received a success status carrying
    a broken body. The first row is read while the status can still change, then
    relayed with the rest; an encoder that closes without writing a row is
    refused too.
  - The HTML wrapper is read on consumer demand instead of being drained into the
    internal queue by a `start()` loop, so a slow client no longer holds a whole
    document in memory per in-flight request.
  - The meta-tag fallback returns the attribute value the HTML parser already
    decoded, instead of decoding it a second time and mangling a version whose
    own text contains an entity-looking sequence.

  A later round on the same path:
  - Flight responses declare `Vary: Accept, x-croco-rsc-client-manifest`, so a
    shared cache cannot serve a Flight body to a document request or reuse one
    build's payload for another.
  - The browser entry checks the response status before decoding, so a stale
    document answered with a Problem body reports the mismatch instead of
    failing inside the Flight decoder and leaving the page silently stale.
  - A late Flight stream failure — an encoder timeout or an output cap reached
    after the shell row — now releases the reader and is reported to the operator
    instead of silently ending the response.
  - `RscManifestElement` is exported so the document handshake's `getAttribute`
    member is named and documented as a method rather than flattened into a
    property.

- 66ebeeb: feat(cache-core,meta-vite): add personalized SSR fragment cache with public/variant/private zones
- 31a6ed5: Execute explicitly authorized business operations with domain input, output projection and policy through direct calls or selected REST exports. Preserve the existing route graph and declared HTTP success status. Decorated-class compilation and native tRPC/GraphQL operation bindings remain a separate stage.
- efe301f: Refined object route contracts now resolve per-field query and path bindings for diagnostics and OpenAPI parameters. Partially bound wrapped contracts fail with the same missing-param binding diagnostic as plain object contracts, and fully bound fields emit plain-contract types and requiredness while runtime validation keeps the full refined schema.
- 93e89b7: - fix(transports-http): return 503 readiness while graceful shutdown is active
- ec0a465: Generate clients, schemas, contract graphs and manifests in a stable ordinal order regardless of the execution locale.
- 66c18a7: Jobs show, logs, cancel, and replay reject empty and dot-segment job IDs before dispatch, preventing URL normalization from targeting another endpoint. The Problem registry includes the invalid job ID diagnostic.
- 85634b8: Failed campaign broadcast attempts wait for in-flight member sends before retrying and stop dispatching new members after the first failure. Problem Registry source locations point to the current campaign implementation.
- 78f08f7: tRPC handlers receive authenticated principal, user, and API key parameters from guards or the tRPC context without exposing them as client input.
- 0645e1b: Checkout callers receive provider 4xx Problems unchanged. Other provider failures retain their cause and retryability when reported as checkout creation failures. The Problem registry points to the updated billing source locations.
- 02eeb40: Unrelated controllers with the same default rate-limit policy name now fail during decorator evaluation and must declare explicit policies to avoid sharing a bucket.
- a6d9468: fix(transports-http): include Problem code in default 500 responses

  Default 500 bodies for non-Problem failures now carry the shared
  `FALLBACK_INTERNAL_SERVER_ERROR_PROBLEM_CODE`, matching the
  `HttpExceptionFilter` fallback and the OpenAPI `ProblemDetails` contract.

- dcf28f8: fix(cli): register create domain controllers in the application controller list
- 4b6e723: - fix(protocol-codegen): preserve application dependency identity in emitted controllers
- 3783f28: Run opt-in Hyperdrive transactions with request-owned PostgreSQL connections, bounded connection and statement budgets, redacted failures, and awaited cleanup. The local Worker suite exercises selected execution, cohort, feature policy, and engagement store operations against PostgreSQL. Live Cloudflare deployment, full adapter conformance, and profile integration remain unverified.

  The new `tx-drizzle/hyperdrive-transaction-failed` code is not retryable automatically: a committed outcome must not be replayed, and an unknown outcome needs reconciliation before any authorized retry.

  The repository smoke Worker and CLI verify authenticated HTTP results against independent PostgreSQL state with run-scoped cleanup. Local workerd execution is recorded separately from unverified Cloudflare deployment, proxy behavior and certification.

  `HYPERDRIVE_SMOKE_CHECK_FAILED` exposes a static verification diagnostic; inspect the safe report and reconcile its run UUID before an intentional new run.

- 6eb402f: Expose operation and circuit-bookkeeping failures together in a typed Problem even without tracing, while retry policies retain the original operation's classification.
- 47dbd57: Serve `@vitejs/plugin-rsc` production builds on Node through the public meta-vite adapter (#4064).

  `loadRscBuild({ outDir })` loads a production build into a worker thread of its own and validates
  it at startup. Pass the result to `new RenderServer(build.routes, { build })`. RSC routes then render
  through the built `rsc` and `ssr` entries in that worker, with no process spawned per request.
  plugin-rsc registers its module loaders on `globalThis`, so the per-build worker is what lets several
  apps' builds share one process without resolving each other's modules. The `RuntimeContext` must be
  plain data, the request body is not carried, and `head()` is read once per build. The request's
  abort signal and a cancelled response body stop both renders in the worker, and `build.close()`
  stops the worker and fails renders still in flight. `build.closed` settles when the worker stops for
  any reason, so a server can exit and be restarted instead of failing every later request. The document streams the Flight
  bytes its HTML comes from (base64, so binary rows survive) and loads the build's client entry, so client islands hydrate without a
  second render and refresh through the existing manifest handshake. Both representations are sent with
  `cache-control: private, no-store`. `createRscAssetHandler(build)` serves the hashed client bundle.

  The build's entries use two new subpaths: `defineRscServerEntry()` from `@croco/meta-vite/rsc/server`
  and `defineRscSsrEntry()` from `@croco/meta-vite/rsc/ssr`. The official plugin functions are passed in.
  Server work that shares module state with rendering is declared as `actions` and called with
  `build.invokeAction(name, input, { request, context })`.
  `@croco/meta-vite/rsc/browser` adds `readRscInitialFlight()`.

  `RscRenderOptions` is now a union of `RscEncoderRenderOptions` and `RscBuildRenderOptions`: a `build`
  cannot be combined with `encodeFlight`, `clientManifestVersion` or `clientBuildId`. Code that spreads
  an `RscRenderOptions` value and then adds `encodeFlight` must type that value as
  `RscEncoderRenderOptions`. The isolated encoder is unchanged and stays the default for routes rendered
  without a build. It still starts one child process per request and cannot decode client islands.

  `createNodeHandler(handler, { origin })` and `createNodeComposedHandler({ origin, ... })` can pin the
  public origin a Node server answers for. Node HTTP servers build `request.url` from the client's `Host`
  header or an absolute request target, so requests for another host are now refused with
  `meta-vite/node-request-origin-mismatch` (400) before routing, and accepted requests are rewritten to
  the configured origin. Only the host is compared, so a proxy that ends TLS can forward plain HTTP.
  Without `origin`, behavior is unchanged.

  New Problem codes with recovery metadata:
  - `meta-vite/rsc-build-invalid`: a missing, foreign or mismatched build artifact.
  - `meta-vite/rsc-route-not-in-build`: a host `rsc` route that the build does not declare. It is
    `not-retryable`, because no retry can repair a deployment mismatch.
  - `meta-vite/node-request-origin-mismatch`.
  - `meta-vite/rsc-build-value-unsupported`: a context or action input that is not plain data.
  - `meta-vite/rsc-build-worker-failed`: a render or action that threw in the build's worker.
  - `meta-vite/rsc-build-worker-unavailable`: a worker that exited or was closed.
  - `meta-vite/rsc-build-action-not-found`: an action name the build does not declare.

  `create-croco-app` adds `--frontend-deploy node-meta-vite-rsc` for `ddd-fullstack`. It generates
  `apps/<web>` as a React Server Components app served by Node through these APIs, with `build`, `start`
  and `rsc:smoke` scripts; its `.env.example` lists `HOST` and `PUBLIC_ORIGIN`. `examples/rsc-node-example` now runs on the same adapter instead of its own
  server.

- a4d7e85: Hydrate the shell of a Node RSC production-build document before its late Suspense boundaries resolve (#4065).

  A document rendered through `loadRscBuild()` now streams the Flight bytes it comes from inside its
  HTML, as base64 `<script type="application/json" data-croco-rsc-flight>` blocks. Blocks are written
  only after the shell and between whole React flushes, and an `end` block closes them.
  `defineRscSsrEntry()` passes the client entry to React as a bootstrap module, which React writes as an
  `async` script right after the shell, so the browser entry runs while late boundaries are still
  pending. `readRscInitialFlight()` keeps its name and no-argument call and now returns a stream that
  yields each block as the parser reaches it, tracking blocks by identity so a hydration mismatch that
  makes React empty `#root` does not lose rows. Client islands in the shell hydrate and respond before a slow boundary
  resolves, and that boundary fills in later without remounting them. Hydration still uses the same
  Flight bytes as the HTML, with no second request. A document that ends without its `end` block, or a
  block that cannot be decoded, fails that stream with the new `meta-vite/rsc-initial-flight-incomplete`
  Problem.

  These changes replace parts of the unreleased #4064 document API:
  - `RscDocumentRender` no longer has `embeddedFlight`; its `html` stream carries the payload.
  - The single `#croco-rsc-initial-flight` element and the trailing `<script type="module">` are gone.
    `createRscHtmlShell()` takes an optional `{ streamedFlight }` that writes
    `<meta name="croco:rsc-initial-flight" content="streamed">`.
  - `readRscInitialFlight(doc?)` takes a DOM `Document`.
  - `defineRscSsrEntry()` calls `renderToReadableStream` with `bootstrapModules`, and built `ssr` entries are
    marked `croco.meta-vite.rsc-ssr-entry.v2`: `loadRscBuild()` refuses a build made before this change,
    whose `ssr` entry does not write the client entry. Rebuild the app.

  Browser entries that call `readRscInitialFlight()` without arguments need no change. The blocks are data,
  not script, so they add no CSP requirement; React's streaming Suspense still writes inline scripts.

- 38cba9c: - fix: enforce full strict contract spine
- 6795b4d: Allow retry templates, orchestrators, and decorated methods to stop before another attempt when their caller aborts, including while a backoff wait is pending. Custom backoff policies and injected sleepers must declare abort support; existing implementations should opt in after forwarding the signal, otherwise cancellation fails before callback invocation with `retry-core/backoff-cancellation-unsupported`.
- 7390b1b: Compare activation candidates across action frequency, activity days and observation windows with explicit eligibility, retention coverage and NOREDO ratios. Reuse cancellable file import and pinned warehouse reads that apply remaining budgets while preserving cursor identity, and save scope-authorized candidate reports with their definition and source evidence.
- 28bd12e: Coding agents can read authorized definitions, registered queries, reviewed reports, and workspace source references through CLI JSON and local stdio MCP. Shared reads accept invocation cancellation and distinguish timeouts; query discovery exposes authorized metadata without execution functions. The Croco Skill includes the standalone read workflow and its unsupported provider boundaries.
- fe51253: Align Data Map field export and delete flags with resource capabilities, preserve explicit exclusions for supported handlers, and reject contradictory field declarations with a stable diagnostic.
- 100c22e: Cloudflare Workers can export fetch-handler traces to an OTLP/HTTP collector after returning the response. Generated Cloudflare SaaS apps enable export when an explicit trace endpoint is configured.
- 6983e47: Load application ambient declarations during OpenAPI and RPC contract generation while keeping declaration files and unrelated entries out of controller execution.
- c3de6cc: For allowed origins, apps with CORS middleware now answer preflight requests for registered routes without an explicit `@Options` handler. The default CORS configuration also allows requested headers such as `content-type` and varies the preflight response by `Access-Control-Request-Headers`.
- 868ea09: Let each Croco application own one isolated DI scope and module lifecycle, retry failed startup from
  the exact pre-attempt provider baseline, inspect one correlated module and dependency graph, and run
  TestKernel without process-global container resets.
  Canonical SaaS templates now bind HTTP application calls to their application-owned runtime, and
  scoped HTTP bootstrap validation ignores unrelated process-global component registrations.
- 84a05bd: Compare payment, refund, separate cashback, and settled contact costs per frozen assigned unit, with currency-separated exact amounts, effective and known cutoffs, explicit incomplete coverage, and a sanitized admin panel.
- c1d0ed0: - feat: verify public behavior contracts against executable test evidence
  - test: report generated SaaS bootstrap fidelity against its public route obligations
- d7b2bde: API key rotation now atomically revokes the old credential, replays the same protected replacement for idempotent retries, and durably recovers post-commit rotation events.

  Custom `ApiKeyStore` adapters must implement atomic rotation plus event claim, completion, and release operations. Callers must provide an idempotency key and configure an `ApiKeyRotationProtector`.

  Deploy the rotation schema first, pause rotation traffic, drain every instance using the legacy save-then-revoke path, deploy the new writers, and only then resume rotation. Mixed legacy and atomic rotation writers are not supported.

- 269d9df: Execution stores now merge individual checkpoint keys atomically as part of their required contract. Concurrent writes to different keys are preserved. Same-key writes are serialized by the store with the last applied mutation winning, without an invocation-order guarantee.
- 1380ce5: Preserve concurrent onboarding step completions and emit the overall completion transition once.
- 7de73a5: Preserve audit log fields when custom Drizzle table properties differ from the audit schema names. Reject foreign or duplicate column mappings before database access.
- 64af41f: Expose position-consistent tenant credit operations with allocation evidence, permission-safe
  references, audited append-only adjustments, and an in-memory generated admin example.
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- f8806d7: Redact complete authorization values and quoted credential fields in upstream authentication Problems and readiness diagnostics.
  Clerk Problem registry entries point to their current source locations.
- c91a72b: Verify AuthGuard conformance with explicit provider-unavailable Problems, generated REST/GraphQL protected-route smoke coverage, and a patched Better Auth provider dependency.
- 30bad55: Carry an authoritative payment reason on paid-order events so subscription renewals no longer inflate new MRR and explicit reactivations record reactivation MRR.

  `OrderPaidEvent` consumers must now pass a fifth `reason` argument. Use `subscription_create` for initial activation, `subscription_cycle` for renewal, `subscription_reactivation` only when the provider supplies authoritative reactivation evidence, `subscription_update` for plan-change charges, and `one_time` for non-subscription purchases.

  This contract does not support a mixed-version rolling deployment. Pause and drain old consumers, migrate queued/outbox `OrderPaidEvent` payloads with authoritative provider data, deploy compatible producers and consumers together, then resume consumption. Missing or unknown reasons now fail with `metrics-billing/invalid-order-payment-reason`; do not replay legacy payloads until they have been enriched.

- 121b830: Require callers to hold the exact global `impersonation:manage` permission and match the session's original impersonator before ending an impersonation session. Denied termination attempts leave the session unchanged.

  This changes `ImpersonationService.end(sessionId)` to `end(context, sessionId)` so termination can resolve and authorize the caller.

  Custom `ImpersonationStore` implementations must use the atomic `commitEnd(intent, impersonatorId)` operation.
  It returns `committed`, `committed-start-pending`, `session-not-found`, or `actor-mismatch`, and an actor mismatch
  must preserve both the session and its pending lifecycle event intent.

- 0e658fc: Batch built-in PostgreSQL bulk indexing into bounded set-based writes with transactional rollback and safe partial-failure attribution.
- 34b6c3d: Reject conflicting tenant ownership and keep account lookups coherent when an in-memory billing account moves tenants.
- 3b99ee8: Customers can cancel directly or choose a supported registered retention action against an
  authorized subscription and authoritative refund quote. PostgreSQL preserves sessions, policy
  audits and existing billing lifecycle commands across retries and restarts. Customer and operator
  views distinguish cancellation scheduling, confirmed termination and independently confirmed refunds.
- cb61f2e: Run bounded deterministic route-contract fuzzing and capability-aware runtime differential checks with replayable failure artifacts, including generated application smoke coverage.
- 13cfab4: Bound Node-hosted GraphQL request lifetimes with configurable execution cancellation, stable timeout Problems, and client-disconnect cleanup.
- f05e38e: Bound health transition persistence retries and surface typed exhaustion diagnostics.
- ade3461: Bound lifecycle webhook actions with a configurable timeout and report timeout failures distinctly from network errors.
- e9e2d49: Bound and redact malformed optional JSON response evidence while preserving content type and truncation metadata.
- d0ed66c: Execute bounded retries for classified transient search and storage provider failures while preserving abort boundaries.
- 9404839: Reject unsafe runtime inspector retention and redaction limits before collecting operational data.
- 2d74ff8: Bound concurrent telemetry shutdown calls, let timed-out callers rejoin the same teardown, safely reinitialize only after OpenTelemetry global state is released, and keep generated operational failure drills explicit about their telemetry lifecycle.
- b07ae3a: Generate real-browser React component tests, fail-closed MSW API fixtures, Playwright user journeys, and sharded browser CI evidence for production and admin application starters, with the generated frontend failure registered in the shared Problem catalog.
- 5d08b1b: Resolve entitlement and overage policies from immutable subscription plan versions while preserving an explicit legacy plan-ID migration path.
- 99ace13: Add durable billable usage journal contracts, fenced delivery state transitions, bootstrap validation, and backlog diagnostics.
- 08cfa9b: Provide an append-only usage-credit ledger with exact decimal amounts, atomic reservation settlement, deterministic lot allocation and expiry, linked refunds, stable Problems, post-commit events, and a reusable store conformance suite.
- 1084825: Reject continuation lease durations that could expire immediately or exceed supported timer bounds.
- 24f2385: Report the legacy `rsc` route as buffered React SSR rather than React Flight or progressive streaming. Keep requested mode and runtime requirements intact, and reject explicitly required page capabilities that the implementation cannot provide. Existing render payloads, status codes, and SSR error observation remain unchanged; consumers relying on the previous capability claims must treat Flight and streaming as unsupported.
- 3434d4b: Continue cache invalidation after individual adapter failures and report every failed operation.
- fb1faf9: - fix(triggers-qstash): enforce cron execution deadlines and expose cooperative cancellation context
- 26f4b9e: Expose request cancellation signals through runtime context and keep abort-signal capabilities aligned with adapter support.
- 88c6ce1: Metering retries now resume an explicit pending-event stage, preserve logical event identities, and recover publication
  failures without recording usage twice.

  Custom `UsageStorage` implementations must declare `replayContract: "idempotent"` and replay the original quota result
  for a repeated idempotency key. Redis clients must explicitly declare multi-key script support.

- 7c632bb: Reject TelemetryRuntime initialization requests that conflict with the singleton runtime's active configuration.
- 772a244: Publish provider-neutral monetization signals, atomic usage-threshold crossings, and opt-in versioned retention recipes with capability diagnostics.
- 1d12013: Only reuse completed workflow executions. Reject concurrent pending or running executions with a conflict Problem, preserve stored failures when a failed or timed-out execution is requested again, and reject other states that cannot be reused. Keep retryable workflow resumption unchanged.
- 50c8c7d: Propagate caller cancellation through every asynchronous storage operation, reject pre-aborted calls before provider I/O, and preserve the original abort reason in a stable storage Problem.

  Storage provider conformance now verifies the shared pre-abort contract across adapters.

  Cloudinary server API calls can use a separate validated `apiBaseUrl`, while `uploadBaseUrl` remains scoped to upload intents so server credentials are never redirected to an existing upload proxy.

- 939af32: Generate deterministic, type-preserving decorator cache keys, make namespace eviction target the matching argument entry,
  and reject unsupported argument graphs with a typed Problem.

  External cache entries created with the previous argument serializer must be repopulated after upgrading. For mutations
  that can invalidate multiple argument-derived entries, use a wildcard `key` or `allEntries: true`.

- 7dc3a10: Generate SaaS presets with one module-owned composition root shared by runtime bootstrap, graph verification, and AI extensions, and recognize its HTTP security contributions in `croco doctor`.
- 3853d82: - Reject GID prefixes outside the canonical 3-32 character lowercase ASCII alphanumeric grammar.
- 935d29f: Bind search transform option contracts to canonical registration references and reject conflicting adapter IDs without replacing the registered adapter.
- 583588d: Generated Drizzle dependencies now follow the workspace catalog range across DDD and SaaS scaffolds.
- 8062e80: Cancel failed download response bodies before returning the HTTP error or retrying. Bound cleanup waits to one second and stop waiting on caller abort while preserving the original failure and successful response streams.

  Generated Problem diagnostics point to the current Cloudinary source locations.

- da978b0: Keep `defineIdPrefixes()` registries safe to inspect by replacing the throwing `Id` property with the type-only `IdOf<TEntry>` helper.

  Migrate `typeof Ids.USER.Id` to `IdOf<typeof Ids.USER>`. The retired `gid-core/id-type-only-property` Problem code remains registered as deprecated migration metadata.

- 718ee7d: Compensate partially initialized modules and restore provider state when bootstrap fails.
- f438532: Reject duplicate onboarding steps and unsupported dependency or feature-flag policies at registration. Align the public analytics event types with the two emitted names and payloads; consumers of `OnboardingEvent` must migrate from the former un-emitted names and context fields.
- 527475f: Expose a side-effect-free root command factory and in-process runner with injectable IO, working directory, environment, and structured exit results.
- 2cc5438: Reject shutdown hook registration after shutdown starts with lifecycle-state diagnostics.
- fd05e42: **Breaking:** `CloudflareImagesProvider.getSignedUrl()` no longer returns a URL. It now rejects with `CloudflareImagesUnsupportedProblem` (`storage-cloudflare/unsupported`, 501) after validating the key and `expiresIn`. Previously it appended `exp` and `sig` query parameters to the same delivery URL that `getPublicUrl()` returns. This provider uploads every image under the caller key as a Cloudflare custom ID, and Cloudflare cannot require signed URL tokens for custom-ID images, so removing the query left a URL that anyone could open and the requested expiry was never enforced.

  To migrate:
  - For images that may be public, call `getPublicUrl(key)` and treat the URL as permanent.
  - For access that must expire, store those objects with a provider that enforces signed URL expiry, such as `@croco/storage-s3`.
  - Images already stored in Cloudflare Images stay reachable at their public delivery URL, and URLs that `getSignedUrl()` returned before this release never expire. Copying an image to another provider does not change that: once the copy is in place, call `delete(key)` on this provider for every image that must stop being reachable. Caches in front of the delivery URL may keep serving a deleted image until they expire or are purged.

  The `signingKey` option is deprecated and ignored; it can be removed from configuration. The Problem registry documents how to recover from `storage-cloudflare/unsupported`.

- 0b5a8fa: Generate signed Cloudinary downloads through the authenticated download API so the returned URL is rejected after its requested expiry while public delivery URLs remain unchanged.
- c008825: Keep accepted Cloudinary uploads addressable across reads, metadata checks, existence checks, and deletion by restricting the provider to the image resource namespace.

  Allow storage provider conformance suites to select a provider-supported upload content type.

  Update Cloudinary Problem metadata for the image-only resource contract.

  Existing video or raw assets uploaded through earlier releases are not reachable through the image-only provider. Operators must inventory and clean up those legacy assets separately through Cloudinary before upgrading.

- 98fcaed: Route document and binary keys to Cloudinary raw resources and video/audio keys to video resources, preserving their namespace across uploads, upload intents, URLs, reads, metadata, and deletion.

  Keep generated Problem registry source references aligned with the Cloudinary upload validation contract.

- f647df2: - fix(codegen): compile controller contracts with the application TypeScript config
- d1a03e6: Keep committed transaction results successful when deadlines expire during commit responses, run after-commit delivery
  outside transaction timeout semantics, and classify indeterminate post-deadline adapter failures explicitly.
- 3342494: Discover Croco components by TypeScript symbol identity and generate deterministic application-scoped factories, dependency manifests, and lifecycle-aware runtime graphs during server builds.

  `@Component`, `@Inject`, REST controllers, and GraphQL resolvers remain the authoring surface, but their imports no longer register services in a process-global container. Applications using custom builds must enable `crocoPlugin()` or pass a generated graph to `ApplicationRuntime`. TypeDI-specific identifiers, runtime fallback, and package dependencies are removed; dynamically computed injection tokens must migrate to concrete class types, statically referenced Croco tokens, or explicit module/plugin factories.

  Business services now receive optional collaborators and loggers through constructors or function options instead of process-global container lookups. Provider inheritance is rejected by the first compiler schema; declare injected constructors and properties directly on the decorated provider. Static `di.bindings` selects token implementations, while `di.modules` defines provider ownership and import/export visibility before generated code is emitted.

  `@Auditable` now requires a receiver dependency selector and `AuditInterceptor` receives its logger through its constructor. `@BatchLoad` requires a receiver factory selector, and `@BlockDuringImpersonation` requires a receiver configuration selector. Inject these collaborators into the owning instance and pass an accessor to the decorator; process-global lookup and missing-provider fallback are no longer supported. `registerBatchLoaderFactory()` is removed; construct or inject `BatchLoaderFactory` into the repository instead.

  RLS adapters with `debug: true` now require an explicitly supplied logger; they no longer resolve one from the process-global container.

  `@Metered` accepts an explicit logger option instead of resolving one globally. Without a reporter, local metering failures propagate rather than being silently ignored; billing-required failures remain fail-closed.

  PostHog configuration is now validated with `createPostHogConfig()` and passed to an application-owned provider; `registerPostHogConfig()` no longer writes to a process-global container.

  Transaction managers are now held by an application-owned `TxManagerRegistry` instance, and `@Transactional` receives a manager selector for its service instance. `EventPublisher` receives its transaction context explicitly for after-commit publication; neither path resolves a process-global transaction service.

  Event subscriptions resolve class handlers through an explicitly supplied resolver; a subscription may also provide its handler directly. In-memory event buses, task runners, and QStash trigger handlers no longer read handlers or loggers from a process-global container. Supply the resolver and other collaborators at the application boundary; missing required class resolution now fails explicitly.

- 77794c4: Aggregate, fetch, and delete billing-cycle usage across every UTC month partition intersecting an inclusive query range, and reject unsafe ranges with a typed validation Problem.
- 1ddca3b: Container.reset attempts cleanup for every registered value and generated transient/singleton, clears registrations even when cleanup fails, and reports all failures through a `framework-context/container-reset-failed` Problem with an AggregateError cause. Failures declare `retryable: false`: a repeated reset cannot retry destructors after registrations have been cleared.

  The serialized cleanup summary includes up to 100 messages with total and omitted counts. Each message preview is limited to 2048 UTF-16 code units and marks truncation; the AggregateError cause retains every original thrown value unchanged.

- d99ede2: Compose REST RPC and Meta Vite server actions into one deterministic frontend action manifest while rejecting schema mismatches and conflicting duplicate action identities before output replacement.
- 34114fd: Confirmed outbox events can be validated as ETL sources and accepted as durable warehouse facts without changing the domain transaction's result. Analytics inbox acknowledgement follows a durable fact receipt or quarantine record; exact-ID replay reports unavailable retained history, and in-memory outbox claims preserve aggregate order.
- 50db523: Make access decisions authoritative and statically consistent: allow results always carry
  `allowed: true`, while deny and abstain results always carry `allowed: false` across the engine,
  Drizzle provider, guards, and generated SaaS provider.
- 5fc43c0: Allow applications to opt into a scoped Contact Policy that atomically reserves customer contact budget across campaigns, preserves uncertain dispatches for reconciliation, and exposes audited policy management and dry-run decisions in the admin console.

  The `engagement-core/contact-policy-acceptance-unknown` recovery contract requires verified provider evidence and explicit reconciliation; it does not permit automatic resend or budget refund.

- 7df16bb: Register REST controllers with the DI container automatically while preserving explicit component scopes.
  Generated applications now use `@Controller` as the single controller registration convention.
- 014e7dd: Consenting tenant members can join cooperative challenges, contribute verified activity within participation intervals and per-member caps, and leave under an explicit retention policy. PostgreSQL transactions preserve one final settlement and completion intent across concurrent contributions and retries. Participant controls and the operator console share the challenge service and expose aggregate progress without private activity.

  Generated app package-role metadata includes the cooperative challenge packages.

- ea742a4: Pass phase-aware cancellation signals and absolute deadlines to module lifecycle hooks, with distinct parent-cancellation, deadline, and invalid-deadline Problems.
- eb8003d: Mark CORS responses as varying by Origin while preserving existing Vary headers, and keep Problem Registry source locations current.
- 7e46a3d: Persist credit ledger commands atomically through `TxManager` with PostgreSQL row locking, deterministic
  history, bounded lot processing, durable idempotency, and database-enforced account isolation.
- 9ed442c: Explore fixed customer samples through scoped, paginated timelines and audited fact or hypothesis notes, with PostgreSQL persistence in the dedicated `@croco/admin-postgres` provider package and a standalone React workspace.
- ba8b08c: Invalid batch loader configuration now throws the exported InvalidBatchLoaderConfigurationProblem with a stable code and RFC 7807 details.
- 2f157b4: Preserve event-time subscription and immutable recurring-price evidence on paid orders so delayed initial and reactivation payments record historical MRR. Legacy payments without evidence fail explicitly for historical repair and replay instead of using current subscription prices.
- 0fa2546: Generate deterministic DI graph manifests through the CLI and generated app verification scripts.
- 077bb26: Return stable structural diagnostics and fail-closed capability artifacts for malformed governance resources instead of raw TypeErrors.
- 91e7bb6: Allow in-memory impersonation session expiry to use an instance-scoped clock, reject invalid clock values, and preserve system time by default.
- 0584573: Reject duplicate onboarding definition IDs without replacing the original completion contract.
- 500c048: Compose configured auth, transaction, HTTP, telemetry, and diagnostics plugins through one application-owned module graph with explicit provider replacement and deterministic multi-contribution semantics.
- 543eda3: DI runtime resolution failures expose the stable resolution Problem code and trace while preserving existing error class imports and instanceof checks.
- 09c48b3: Preserve the Problem code alongside the HTTP and body statuses when rejecting mismatched Problem responses.
- 6aeb0b0: Reject request provider resolution and instance tracking after request scope disposal with `framework-context/request-scope-disposed`, preventing untracked replacement instances in background continuations.
- 2973efe: Allow hosts to close in-memory event intake, release backpressure waiters, and observe bounded handler drain outcomes through an optional EventBus lifecycle contract and framework shutdown hook.
- daef820: - Reject dynamically constructed ID registries when multiple keys use the same serialized prefix, with the
  duplicate-prefix Problem included in the public registry.
- 1f6522c: Persist subscription cancel and resume commands before provider I/O, carry stable provider idempotency keys,
  use revision-fenced local reconciliation, durably retry cancellation event delivery through an
  event-ID-idempotent publisher contract, expose bounded
  reconciliation APIs, and project provider-applied lifecycle state into entitlement reads until local state
  converges.

  Stale commands cannot overwrite replacement subscriptions, while lifecycle deltas rebase onto newer snapshots
  of the same external subscription and persist their local outcome. Canceled or revoked subscriptions no longer
  grant a current entitlement plan. Polar lifecycle mutations now forward command keys and verify already-applied
  cancellation targets, while the billing provider conformance suite requires distinct lifecycle idempotency
  evidence.

  The generated SaaS demo leaves lifecycle event delivery unconfigured until an application supplies a durable,
  event-ID-idempotent publisher.

- 9b997bb: - fix: deduplicate verified Clerk webhook deliveries through a caller-provided idempotency store
- 6d81e46: Persist tenant-scoped contact endpoints, preferences, suppressions, logical dispatch outcomes, and
  normalized delivery evidence so policy decisions and terminal endpoint invalidation survive restarts.
- 5d620c2: Server-verified achievements can grant separate non-transferable points and unique badges through immutable reward policies, durable selection receipts, scoped deduplication, and bounded depletion fallbacks. Operators can publish audited policies and customers can view earned rewards and receipts.
- ec75eb4: - feat: make cacheable CI failure equivalence measurable
- 101a7f1: Enforce configured impersonation action deny lists and reject missing or malformed configuration with stable diagnostics.
- b7f9b68: Preserve explicit cause retryability in directory, suppression, persistence, and dispatch failures so campaign members do not retry permanent failures. Unclassified ordinary dispatch errors follow the campaign retry default; rendering and recorded dispatch replay retain their terminal policies.
- 7aabe26: Add Customer 360 and campaign delivery operations contracts, accessible console panels, admin-ops timeline and retry console adapters, and generated app example.
- 2fc3841: Preserve exact minor units when totaling MRR and reject totals outside the safe integer range before recording snapshots.
- dda0a50: Generate the Node/Postgres SaaS profile as an executable canonical plugin graph, run the selected graph at application bootstrap, release its application-owned PostgreSQL pool through canonical module shutdown, and expose explicit production, local replacement, unavailable, and documentation-only capability states.

  Register stable Problem codes for provider-profile mismatches and unavailable runtimes.

- 15e39cc: Require complete algorithm-specific rate-limit policies while preserving omitted-algorithm fixed-window inputs, and register the internal exhaustive-policy diagnostic.
- f0d4db7: Evaluate published experience configurations independently of archived history, paginate operator reads, and enforce publication capacity atomically. New publications require read-committed transactions so retained snapshots cannot bypass capacity. Custom ExperienceStore implementations must provide complete listPublishedConfigs and scoped getConfig methods.
- 7d248c5: Expose host, transport, and build-target composition as separate runtime metadata, bind host callbacks
  to their owning application scope, preserve the legacy Cloudflare handler context, and teach generated
  apps and presentation adapters to use explicit host and build-target entry points. Generated Lambda and
  Cloudflare SaaS apps now advertise commands that validate their actual deployment targets, including a
  Wrangler configuration with explicit Node.js compatibility for the generated Worker composition. Raw
  Hono callbacks must explicitly select raw-Hono dispatch when using the canonical Cloudflare host.

  Generated SaaS hosts await provider initialization and leave telemetry shutdown to the application
  runtime. Lambda and Workers host artifacts do not enable their documentation-only SaaS provider
  composition; invoking those profiles still reports `CROCO_SAAS_PROFILE_RUNTIME_UNAVAILABLE`.

- 00ac668: Require every notification provider to declare its template, idempotency, channel, and outbox capabilities,
  reject contradictory profiles at registration with stable Problems, and preserve the validated profile for
  dispatch and diagnostics. External `NotificationProvider` implementations must add `getCapabilities()` and
  choose every capability value explicitly; no inferred compatibility profile remains.

  Resend and application test providers can verify the same capability contract through the shared notification
  provider conformance suite. The Problems registry now publishes the stable missing-profile, provider-name
  mismatch, and provider-channel mismatch notification codes.

- 9b379dd: Fail explicitly when requested RLS debug logging cannot initialize or write, and allow applications to inject the logger used by the adapter.
- ba1974d: Billing providers now expose inspectable checkout and usage capability profiles, provider-neutral
  batch usage receipts and customer meter state, and a stable Problem when runtime-selected
  capabilities are unavailable.

  Provider certification can require checkout and usage independently, while Polar explicitly
  declares that usage delivery is not yet supported.

- bef753f: Store customer fact projections with separate source and row identities, reconstruct values at effective and known times, and inspect provenance and corrections from the admin panel.
- 04ea69c: Fail closed with a stable Problem when an execution adapter cannot provide a valid route metadata target.
- 558c255: Reject module registration while the registry is initializing, initialized, or shutting down with an actionable lifecycle conflict Problem, while preserving reset-based graph replacement.
- 96b6b80: Require email invitation creation idempotency keys and keep invitations non-accepting until claimed event and notification phases complete, so acknowledgement loss, retries, and concurrent requests reuse one invitation and token without exposing contradictory pending state. Replay tokens are application-encrypted in Drizzle, and notification delivery can now require provider-level idempotency support. Custom invitation stores must implement the new atomic creation, claim, activation, and cleanup methods; Drizzle consumers must apply the included creation-intent migration and configure a token cipher before deploying.
- dd330ef: Reject positive qualification evidence that does not match the pinned referral program action or lacks a non-blank event identity or eligibility reason, preserving the claim and reservation for a corrected adapter retry. The exported `ReferralQualificationEvidenceInvalidProblem` uses `referral-core/qualification-evidence-invalid` (status 500, `retryable: false`); its registry recovery metadata requires correcting the adapter before retrying.
- 969d87e: Persist an indeterminate action-dispatch boundary before lifecycle adapters run, retain ambiguous finalization evidence for reconciliation, prevent automatic replay after external actions may have completed, and surface reconciliation-required runs distinctly in operator consoles.
- 6fa6843: Timed-out task attempts now block retry and replay until the abandoned handler settles, an explicit idempotent or fenced contract permits overlap, or an operator records recovery. Croco-managed task results use atomic attempt tokens so stale attempts cannot commit a newer run.
- 6069742: Keep gross revenue retention within 0–100 and reject negative or non-finite churn and contraction amounts with a public validation Problem.
- 7d9c92b: Reject non-positive or non-finite NRR and non-finite user carrying capacity calculations with a typed Problem.
- 148a35f: Persist and restore meter definitions through the configured meterSchema column mappings, including custom table property names. Reject mappings that reference columns outside meterTable or reuse another meter field’s target before writing.
- 210015b: - chore: regenerate problem-code-registry after source line shifts
- de9912a: Preserve distinct billing movements that share a timestamp by separating legacy primary-key lookups from claimed event identities. Event replay and shared cancellation/revocation churn remain idempotent.

  MetricsRepository providers must explicitly implement movement identity version 2. Upgrade warehouse-postgres with metrics-core and metrics-billing, or implement tenant-scoped historical-primary lookups in custom providers before declaring version 2. BillingEventHandler rejects unsupported providers at construction before recording events.

- 1255323: Read stored Cloudflare Images through the authenticated base blob API instead of a delivery variant.
- bc338cc: The Next.js-hosted tRPC fullstack scaffold includes a local SSR product journey with server-authenticated private briefs, SQLite command persistence and committed event correlation. Local test identities require explicit activation; production authentication and the separate warehouse data add-on remain unsupported by this example.
- 734c41b: Preserve metadata owned by other decorators when resetting the container so repeated event testing harnesses retain their handler subscriptions.

  Keep generated Problem registry source locations aligned with the container implementation.

- 4d3b429: Synchronize the generated Problem registry with the HTTP route compiler source location.
- f445c2d: Restore telemetry capture and async span context after OpenTelemetry global cleanup, while rejecting an external tracer provider on reinstall. Keep the generated Problem source location aligned with the telemetry helper.
- 2724540: Keep server experiment decisions consistent through private SSR/Node Flight delivery and hydration, with authenticated receipt admission and visible-display exposure reporting.
- 1216b88: Reject duplicate tRPC domain and procedure registrations with diagnostics for both source routes.
- 0d662c6: Generated applications now require Node.js 24. Generated manifests declare `engines.node: ">=24"`, the generated
  `.nvmrc` pins `24`, workspaces pin `pnpm@12.7.0`, Docker templates build on `node:24-slim`, bundles target `node24`,
  and templates depend on `@types/node` `^24`. SaaS presets no longer carry a separate Node.js 22.5 floor.
  `create-croco-app` rejects Node.js 22 and 23 with `create-croco-app/unsupported-node-version` before writing files,
  and the Problem registry recovery guidance now names Node.js 24. Cloudflare meta-vite fullstack workspaces now include
  `libs/**/*`, so the generated shared libraries install their own dependencies instead of relying on binaries that pnpm
  11 exposed from sibling workspace packages.
- b91d384: Reject tenant-scoped governance resources that omit an identifier-backed tenant field, while preserving documented custom identifier overrides in Data Map artifacts.
- ba6ba75: GraphQL Problem errors now apply the shared Croco redaction policy, with declared policy metadata available in GraphQL contract snapshots.
- 616f69e: `GraphQLServer.stop()` closes the Node listener and awaits Yoga plugin disposal, including when the application only initialized a standalone handler. A restart initializes a fresh Yoga runtime with the configured plugins. Plugins that own single-use resources need a new server with fresh plugin objects.

  The Problem registry describes how to recover from `transports-graphql/yoga-disposal-failed`.

- 1581edc: Applications can propose and confirm bounded growth analysis plans through an injected native model function, then display actual registered read results and their provenance. Matching verified reports skip query execution. Model usage settlement can resume without repeating inference, and the React panel supports confirmation, rejection, cancellation, and explicit unavailable states.
- da23725: Compute finite state-transition scenarios and compare historical errors against last-value through an authorized growth model workbench. Preserve observation gaps, aggregate partition limitations, explicit row correction assumptions and audited reports pinned to model/input/analysis hashes.
- db1f8ba: RPC generation reports `rpc-codegen/invalid-contract` with the route and method name when that name cannot be used safely in the generated client. Existing output stays intact so the method can be renamed and generation rerun.

  Problem registry source references point to the current RPC generator declarations.

- 05c9c45: Convert every Node GraphQL request-boundary failure into a complete redacted Problem response with phase-specific diagnostics.
- 76be188: Expose optional, required, and parser-validated page data hooks so missing or unvalidated hydration data is explicit at each call site.
- fd6ba57: Honor an error's explicit retry classification in the default `@Retryable` and `RetryTemplate` policy. `DefaultRetryPolicy` now follows a top-level `retryable` boolean, then `extensions.retryable`, before `retryFor` and `ProblemCategory`, so an `InternalServerError` Problem with `extensions.retryable: false` runs once and a `Conflict` Problem with `extensions.retryable: true` retries while attempts remain. `noRetryFor` still wins, and errors without an explicit flag keep their previous classification. An explicit `false` is rethrown immediately like any other terminal failure, so it does not reach recovery callbacks, `@Recover` handlers, exhausted listeners, or `wrapExhausted`. An explicit `true` on a terminal category, such as `Conflict`, now exhausts its attempts and then reaches those same recovery paths instead of being rethrown on the first failure. An explicit flag also takes precedence over a caller's `retryFor` or `retryForCategories` list. The retry engine still wraps thrown non-`Error` values in an `Error`, so their flags do not reach the policy.

  The flag is read by the new `readExplicitRetryability()` in `@croco/problems-core`, which idempotency handler failures, saga steps, and QStash triggers now share. Only boolean values count, `extensions.retryable` is read from any error object rather than only `Problem` instances, and a throwing accessor counts as no classification. As a result:
  - Saga steps and QStash triggers ignore a non-boolean top-level `retryable` value (previously coerced), honor `extensions.retryable` on errors that are not `Problem` instances, and no longer fail classification when the `retryable` accessor throws. QStash triggers also honor a flag declared on a thrown function.
  - `isRetryableHandlerFailure()`, the idempotency default classifier, now honors a `retryable` flag declared on a thrown function; previously any thrown non-object value was retryable. Its results for objects, including the Problem causes webhooks-core passes to it, are unchanged.

  Each package's default for errors without an explicit flag is unchanged.

- 2bcfa27: - Record handled HTTP 5xx errors in diagnostics history while excluding 4xx responses, expose their stable diagnostic code, and keep the generated Problem registry aligned.
- 1989ed4: Wait for the Node HTTP listener to start before resolving listen(). Reject startup failures with a transport Problem preserving the Node cause, close the failed listener, and allow retry on another port.
- d52f81f: Make HTTP middleware short-circuit semantics explicit with a `shortCircuit(reason)` marker, stable middleware diagnostics, and runtime inspection details for short-circuit outcomes.

  The legacy `transports-http/middleware-next-called-multiple-times` compatibility code now maps to the new `CROCO_HTTP_MIDDLEWARE_002` multiple-next diagnostic and is classified as not retryable.

- 849f645: Reject controller GET and ALL routes that collide with enabled built-in operational endpoints at bootstrap, identifying the reserved path and controller method.
- b228e78: Enforce registry-backed Problem redaction at the HTTP response boundary and document the public extension allowlist.
- eed5e70: Execute global, class, and method HTTP pipes against handler arguments before controller invocation, route pipe failures through the standard Problem flow, and expose pipe stages in request pipeline graphs.
- 10f3601: Record commit-stage failures as non-retryable so repeated keys never re-run completed handler side effects, and expose
  `idempotency-core/execution-indeterminate` for the resulting recovery state.
- bf62995: Require stable checkout idempotency keys, coalesce concurrent equivalent tenant requests, replay completed results from a durable idempotency store, reject reused keys with different checkout inputs, and reconcile Polar sessions through provider operation metadata.
- 5dac3cc: Make impersonation end requests idempotent for the original actor by retaining the canonical committed end intent after publication. Custom impersonation stores must implement `findCommittedEndIntent()` and preserve the committed end record for retries.
- 3bb5093: Honor idempotent tenant mapping registration and report conflicting remaps as a stable Problem.
- 6f8080b: Reject ambiguous in-memory event concurrency and backpressure timeout values before publishing events.
- e039e2d: Keep in-memory lifecycle claims and run evidence stable when callers mutate stored inputs or returned results, and
  report unsupported action metadata through a typed lifecycle Problem without retaining a partial snapshot.
- c30879a: Allow callers to create, diagnose, shut down, reset, and dispose isolated module runtimes without sharing module names, lifecycle state, provider instances, or process-global provider fallbacks, while keeping `CrocoModule` as the compatible default-runtime facade.
- 26bcc38: Keep in-memory onboarding progress immutable from caller-owned save inputs, loaded status snapshots, and successful completion results, and reject metadata that cannot become an independent snapshot with a stable Problem.
- 0b5e89b: Make bulk repository reads return explicit keyed partial results, and reject duplicate, unexpected, unkeyed, or identity-mismatched batch entries before they can be assigned to callers.

  Custom `ReadRepository` and `AbstractDrizzleRepository` implementations must return `{ key, value }` entries from `findByIds`; omit entries for missing IDs.

- 8ab3c0e: Keep HTTP request providers alive through response body consumption and release them on completion, cancellation, failure, or abort. Hosts can explicitly own a request scope without changing Context.run callback cleanup.
- 98f7987: Preserve scoped learning records with separate facts, hypotheses, evidence, decisions and next actions. Learning mutations, revision history, audit and retry receipts commit atomically in PostgreSQL. The learning workspace uses the same authorized APIs and retains local drafts on revision conflicts.

  The learning-registry/input and learning-registry/transition Problems use validation status 422; learning-registry/denied uses 403; learning-registry/not-found uses 404; learning-registry/revision-conflict and learning-registry/idempotency-conflict use 409; learning-registry/storage-failed uses 500. Their generated registry categories and recovery metadata match the runtime contracts.

- 3d9e585: Expose version-aware lifecycle automation operations, redacted dry-run evidence, run diagnosis, and audited controls in admin React surfaces and the generated admin console.
- 37dab98: Keep PostgreSQL, Redis, and container drivers out of the default runtime and TypeScript install paths while live
  resources report the exact opt-in dependency command when a required driver is missing.
- 00ec1c5: Make Node entry startup and shutdown linearizable so concurrent lifecycle calls cannot leak server listeners.
- 7aa41e2: Node GraphQL applications can stream typed task updates to authorized recipients and resume from a recent cursor. The in-memory provider bounds connections, pending updates and replay history. Generated applications include instructions for composing this Node subscription path.
- 02b2e26: Reject API routes outside `/api` and `/api/` during registration, route manifest creation, and fetch handler creation with a stable diagnostic instead of advertising unreachable dispatch capabilities.
- 225e48a: Persist and restore `billing`, `aggregation`, and `unit` for Drizzle meter definitions, so billing-required meters stay `required` after registration and after a restart. Registering the same `(tenantId, meterId)` again now updates its single row instead of adding another one.

  `metersPg` and `metersSqlite` add `billing` (not null, default `local`), `aggregation`, and `unit` columns plus the `meters_tenant_meter_unique` `(tenant_id, meter_id)` unique index, and `MeterTable` now requires mappings for the three columns. Run `addMeterDefinitionFieldsPostgres()` or `addMeterDefinitionFieldsSqlite()` before rolling out this version. The migration does not delete rows: when a `(tenant_id, meter_id)` is duplicated it fails with `DuplicateMeterDefinitionsProblem` (`metering-drizzle/duplicate-meter-definitions`) and lists every duplicate in `extensions.duplicates`. SQLite migration clients must return rows for `SELECT` as well as `PRAGMA`. Rows stored before the migration read as `billing: "local"`, so re-register billing-required meters after migrating. A `billing`, `aggregation`, or `unit` value outside the meter contract, whether passed to `save` or read from storage, fails with `InvalidMeterDefinitionProblem` (`metering-drizzle/invalid-meter-definition`). Re-registration replaces the whole definition: omitted `quota`, `aggregation`, `unit`, and `metadata` are cleared, `billing` becomes `local`, and `allowOverQuota` becomes `false`. Structural `DrizzleMeterDatabase` implementations must now support `insert().values().onConflictDoUpdate().returning()`. `MeterRepository.save` now documents that re-registration replaces the stored definition.

- 538ab3d: Accept runtime-supported IANA time zone aliases in metric date buckets and compare date column zones by their resolved identity while preserving declared zone names. Reject missing or non-string zones instead of using the system default, and keep generated Problem source locations accurate.
- a4a5a49: Load migration files from relative, absolute, spaced, and Windows filesystem directories through file URLs.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 9541bd0: Keep virtual time monotonic across concurrent advances and reject overlapping drains with a typed Problem.
- 8442e7c: Generated RPC clients typecheck and run in native NodeNext ESM consumers using explicit JavaScript module extensions. Regeneration continues to recognize existing extensionless outputs and preserves generated-file ownership.
  Fresh scaffold RPC clients use the same relative module specifiers, keeping generated contract checks aligned before the first regeneration.
  Problem recovery references point to the current generated client definitions.
- 8bd8253: Cloudflare Workers can publish and consume tasks through native Queue bindings. Generated Cloudflare SaaS projects include an opt-in Wrangler environment for task delivery, retries and a dead-letter queue.

  Task execution options can observe whether the runner completed the task or replayed its stored result.

  `CLOUDFLARE_TASK_QUEUE_PUBLISH_UNCONFIRMED` requires reconciliation before publication can be attempted again.

- 9a03a84: Prevent failed success hooks from retrying an already successful callback, and expose the committed callback state through `RetrySuccessHookProblem`.
- 163b65c: Expose committed event publication failures through `publishAfterCommit` error callbacks and a stable Problem code.
  Count every `InMemoryEventBus` publish outcome once, including closed-intake and payload-preparation failures, while
  avoiding duplicate after-commit accounting for buses that already manage publish statistics.
- 6a60235: Applications can publish versioned onboarding goals, count confirmed domain actions in durable episodes, and show progress and next actions in the admin and user interfaces. Existing checklist completion remains available.
- fb10b5f: Validate only explicitly selected runtime environment presets, keep the default `env` app-only, and expose the previous all-integration configuration as `fullEnv` and `fullRuntimeEnvPresets`.
- bdf13e1: Offer optional versioned micro surveys after completed product events, with scoped PostgreSQL invitations and response revisions, isolated previews, and authorized results and raw-response operations.
- 4a15ff9: Optional DI resolution now propagates failures from registered providers instead of treating them as absent.
  The Problem registry points to the updated DI source locations.
- a7df589: Add durable outbound tenant webhook events, endpoint deliveries, signed attempts, bounded retry and replay policies, secret rotation verification, SSRF-oriented URL validation, in-memory stores, a fake transport, and persistent-store conformance contracts.
- 71ea304: Measure ordered page engagement and value-action funnels with explicit session coverage, server-verified receipts, separate GA4 definitions, bounded browser collection and an aggregate Page Experience Panel.
- 8c2b316: Subscriptions now pin an explicit immutable plan version, historical pricing returns identified
  versions, and Polar webhooks reject unknown product and price mappings before persistence.

  Existing subscription records require an explicitly selected matching version reference; migration
  never falls back to the latest published version.

- d975ce5: Keep subscription MRR tied to immutable pricing across plan version releases and historical snapshot recalculation. SubscriptionSnapshot now requires pricingRef and PlanProvider resolves getPlanVersion(pricingRef); migrate billing snapshots with subscription.planVersionRef. Missing or mismatched pricing fails explicitly instead of using current prices or omitting subscriptions.
- 986ce2d: Release immutable plan versions through optimistic drafts, deterministic review evidence, scheduled or immediate idempotent publication, and audit-ready lifecycle events. Keep generated DI failure coverage aligned with self-registering controllers.
- 8630cf3: Polar subscription webhooks now persist previous-state evidence and stable per-event delivery intents atomically with subscription transitions, so retries resume only unpublished events before completing the webhook.

  Billing store adapters must implement the new subscription webhook transition and event-intent persistence methods.
  Polar webhook event publishers must now provide idempotent delivery by stable event ID.

- b175b28: Accept every Polar SDK subscription status and report unsupported billing states with non-retryable `BILLING_STATUS_MAPPING_FAILED` diagnostics. Preserve all existing billing status mappings, including legacy revoked input.
- 31636bb: Deliver durable, idempotent billable usage to Polar through explicit typed meter bindings and bounded journal workers.
- f92404b: Replace Node-only storage bodies with `Uint8Array` and Web `ReadableStream` contracts, preserve provider-native streaming downloads, and expose Node stream conversion through a separate storage-core subpath.
- 44fb02d: Preserve normalized route entitlement requirements across generated admin resources, actions, and client bindings, require their fingerprints in admin consumer coverage, and keep generated Problem source metadata aligned.
- b4e8ae4: Contract fuzz failures for distinct routes retain separate replay artifacts even when their readable filenames would otherwise collide.

  Generated Problem diagnostics point to the current contract-testing source locations.

- 1c843a5: Preserve runtime class-decorator metadata in published ESM and CJS bundles so Croco can resolve concrete constructor dependencies from installed packages.
- a8d733b: - fix(transports-http): preserve omitted request bodies for schema validation
- 2a6e12c: Preserve validated forward and backward cursor directions in parsed pagination parameters, and reject invalid or offset-mode direction input with stable diagnostics.
- 796290f: Require deprecated Problem registry entries to include a deprecation reason, migration guidance, and either an active replacement Problem code or an explicit no-replacement reason. Registry checks now fail incomplete lifecycle metadata, and generated recovery cookbook entries surface no-replacement guidance for deprecated Problem codes.
- efb33f9: Boot production application definitions in isolated, runner-neutral test kernels with explicit application or adapter fidelity.

  Each kernel now owns its DI instances, event configuration, test transaction evidence, request state, scoped production shutdown hooks, and one-time cleanup lifecycle without replacing the application's production transaction provider. Node and Lambda adapter requests run through their real handler paths without opening a public network port, while the existing lightweight testing app is reported as isolated fidelity.

- 4b1f8e0: Allow pending claim recovery to continue beyond the first page, even when earlier fulfillment outcomes remain unknown. The in-memory and PostgreSQL stores use the same creation-time and claim-ID order. Custom stores can support continuation through `PromotionStore.listClaimsPage`.
- 157089a: Remove package-local registry publish commands so releases can only write through the protected Changesets workflow.
- 47b942b: tRPC procedures now execute declared Croco guards, interceptors, and filters, and expose redacted Problem details with stable Croco code and status fields. The Problem registry now includes the tRPC guard-denial code.
- a458c5c: Generate a deterministic SaaS metered-overage path with durable provider delivery, duplicate acknowledgement, version-pinned entitlement evidence, billing drift diagnostics, and deployment-time monetization contract canaries.
- 3ae15ed: Use `@croco/warehouse-postgres/metrics` for PostgreSQL and TimescaleDB metrics persistence. `metrics-core` now exposes only provider-neutral metric contracts and calculations; applications must replace `TimescaleMetricsStore` with `PostgresMetricsStore` and run the explicit schema path for their database.
- 4b63c55: Generate deterministic sitemaps from revision-pinned public resource sources, publish complete generations through a shared POSIX coordinator and optional StorageProvider, and inspect exclusions through authorized administrator endpoints.
- c8e39b5: Render repository-backed public pages with matching publication statuses and initial metadata, and inspect their actual responses through registered CLI and admin targets.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- c0a92bf: PUSH templates render their required subject and content into canonical push title and body for task-based delivery. Optional push metadata supports validated template variables, and missing or empty title/body fails before dispatch.
- 78e8e81: Update existing QStash schedules when their destination differs from the configured webhook URL, including reporting destination changes during dry-run.

  Keep the generated QStash invalid-sync-mode diagnostic source location aligned with the scheduler implementation.

- 19bdcd1: Deduplicate QStash retries by verified message identity so each scheduled occurrence shares one durable execution and retry policy.
- 16ff048: Reject invalid revoke tuples before provider calls and return 401 for unauthenticated access checks. AccessGuard uses the current request Context user when the request has no user.

  Include `access-core/unauthorized` in the generated Problem code registry.

- 4c2a077: Preserve scoped acquisition observations and explicit login links, compare first and last observed attribution with separate customer declarations, and inspect the same authorized results through a standalone first-party browser flow.
- 0729c1d: Next.js-hosted tRPC development regenerates the compiled DI graph after service and configuration edits, rejects invalid or stale graphs, and disposes replaced application scopes after active callbacks finish.

  The Problem registry includes `CROCO_DI_DEVELOPMENT_UNAVAILABLE` for failed or stale development graphs.

- 8030154: Keep removed generated DI providers absent during unrelated graph changes and release shared values after their last binding or active request releases them. Validate graph changes before committing removal or replacement and report all attempted cleanup failures through `framework-context/container-provider-cleanup-failed`. Explicit graph reinstallation restores removed bindings. Preserve runtime replacement baselines during rollback, recheck ownership between destructors, and synchronize diagnostic recovery metadata. Preserve graph replacement baselines and reflection request ownership, drain rollback reentry in the owning scope, and dispose application startup after committed provider cleanup fails.
- 185a67d: Allow TestClock to drain async scheduled callbacks that await sleeps on the same clock, preserving virtual-time ordering, callback failures, and the callback budget.

  Keep generated Problem registry source locations aligned with the runtime declarations.

- c37617d: Reject symbol-keyed cron methods before synchronizing QStash schedules, including during dry runs.
- fa3d91d: Calculate logo churn from the starting cohort's customer losses. Replace positional starting and ending totals with `{ startingCustomers, churnedStartingCustomers }`. Treat `null` as unavailable when the cohort is empty or its losses cannot be established. PostgreSQL and TimescaleDB retention reads return `null` for logo churn because their stored metrics contain aggregate counts and amounts.
- 657d8fc: Register CROCO_META_VITE_SSG_OUTPUT_CONFLICT with build-time recovery instructions. Reject conflicting SSG output paths before rendering instead of returning HTML artifacts that overwrite one another.
- 3f99747: Allow callers to abort an in-memory publish waiting for a handler slot through the event publishing contract and facade, with generated Problem source locations kept in sync.
- 1aa8b0e: Enforce rolling tenant invitation quotas atomically for email, link and batch creation. A replay of a live creation can resume at the limit without consuming another slot. Custom invitation stores can support the rate-limited service by implementing the atomic creation method.
- 6aaafc8: Reject invalid visibility leases before outbox claim state can change.
- 8da7f5e: Preserve the original metrics source failure alongside iterator cleanup failures, while keeping cancellation responsive and cleanup-only failures observable.
- e01478b: Collect consented browser performance observations and read the latest per-visit metric distributions from authorized PostgreSQL snapshots.
- badfb5c: Contain synchronous and asynchronous PostHog identify and group failures with redacted operation-specific diagnostics.
- b8ce34d: Reject invalid numeric rate-limit policies before enforcement, refunds or storage access, without hiding configuration errors behind fail-open fallback. Preserve fractional refill rates and existing pruning scheduler semantics.
- 95bdfb0: Reject incompatible rate-limit store and policy algorithms, including when fail-open is enabled.

  Document how to correct `ratelimit/invalid-policy` and classify `ratelimit-upstash/invalid-policy` as non-retryable in the Problem registry, matching the provider's existing `retryable: false` response.

- aa14cc5: Resolve generated GraphQL resolver dependencies in the owning application and current request scope. Preserve explicit custom containers and standalone manual resolvers selected with `autoDiscover: false`, including optional constructors. Reject unregistered resolvers in application discovery mode with the non-retryable `transports-graphql/resolver-container-required` diagnostic and recovery guidance.
- a2353be: Initialize each application's Zod OpenAPI runtime before evaluating RPC controller schemas, sharing the existing CommonJS and ESM initialization with OpenAPI generation.

  Keep generated Problem source locations aligned with the controller loaders.

- 97ebbe0: Release owned stream readers after completion, failure, or cancellation while preserving immediate AbortSignal errors and existing provider Problem handling.
- affa795: Return signed multipart fields from direct-upload intents so clients can upload to the requested Cloudinary public ID without receiving the API secret.

  Refresh generated Problem source locations for the corrected provider implementation.

- 6230b8a: Preserve explicit null selections in optional literal and literal-union body forms, using undefined for untouched fields with a null option.

  Keep generated Problem source locations aligned with the updated form generator.

- c18f79a: Compile data declarations into deterministic manifests, descriptors, and PostgreSQL schema artifacts without connecting to a database. `croco data validate` and `croco data generate` check source/model/pipeline dependencies and preserve generated-file ownership and immutable migration IDs. PostgreSQL migration generation shares the fact schema lowering used by the runtime installer.
- bd3bf6f: Serve prepared GraphQL query/mutation schemas through a fetch-only entrypoint on Workers with nodejs_compat, reuse runtime guards and Problem mapping without the schema compiler, and verify native GraphQL/tRPC requests in local workerd. Root and fetch guards retain shared role metadata and DI token identity in both ESM and CommonJS packages. Subscription schemas fail explicitly; deployment certification remains separate.
- 5584cd6: Reject unsupported Zod majors in route contracts with a source-located diagnostic during OpenAPI generation and HTTP app configuration.
- c4bea72: Report explicit R2 NoSuchBucket read failures as a non-retryable configuration Problem instead of a missing object, preserving the upstream cause and error metadata.
- 94d461c: Provide an opt-in Workers R2Bucket binding entry with ranged streaming reads, bounded buffered downloads, metadata and cancellation. Signing and object ACLs are explicitly unsupported; the existing Node/Lambda S3 adapter retains its behavior. Generated project guidance documents the Workers binding subset and its verification limits.
- 223bbb3: Preserve Lua-returned JSON strings for billable usage and delivery recovery, and report incompatible Upstash Redis deserialization settings as a terminal configuration Problem.
- 72fbcd0: Detect stale committed OpenAPI and RPC outputs without rewriting them, make generated app contract verification use the read-only checks, and scaffold Next.js applications with the patched 15.5.21 release.
- fb810a9: - fix: keep domain auto-join membership and event delivery recoverable
- c7299d2: Persist impersonation lifecycle event intents atomically with session start and end transitions, preserve per-session delivery order across replay, expose pending-event diagnostics, and require lifecycle event publishers to deduplicate by stable event identity.

  Custom impersonation stores must implement the new atomic transition and ordered event-intent methods. Applications must provide an `ImpersonationLifecycleEventPublisher` when constructing `ImpersonationService`.

- 0530556: Keep QStash delivery identity API documentation aligned with the verification input and callback contracts.
- 350833d: Persist health scores with stable transition event intents, retry unpublished transitions from their original snapshots, and require event publishers to deduplicate by event identity.
- 63ee9fc: Provide recurring missions for verified value actions with scoped, versioned progress, local-calendar activity counting, durable correction and completion receipts, and shared personal progress and operator components. PostgreSQL deployments apply the explicit mission migration before constructing the store; existing one-time onboarding behavior is unchanged.
- 64230e2: The Problem registry points to the current source location of the referral persistence error.
- d4d0624: Referral recovery can resume from the last processed page and reach payout work beyond the first 1,000 pending attributions. Applications can narrow a sweep by scope and recovery state in memory and on PostgreSQL with UTF-8 database and client encodings.

  On UTF-8 PostgreSQL databases, migration `0002_referral_recovery_order` lets recovery pages seek from the cursor using an ordered index.

- 049b25e: Reject canceled Meilisearch mutations with operation and resource context instead of reporting success.
- 1884ceb: Reject a different `createBatchLoader()` result that reuses another loader's name and scope within one request with `DuplicateBatchLoaderNameProblem` (`dataloader-core/duplicate-loader-name`), instead of silently returning the first loader's batches and cached results. Repeated calls to the same loader, `BatchLoaderFactory.create()` retrieval by name, and loaders outside a request context are unchanged; create each `createBatchLoader()` loader once and reuse it rather than recreating it per call inside a request. Custom `IBatchLoaderFactory` implementations that are called per invocation, such as through `@BatchLoad`, should delegate to `BatchLoaderFactory` instead of `createBatchLoader()`. Request cache keys now encode name, scope, and dynamic scope unambiguously, so different loaders whose name and scope strings only matched after delimiter concatenation no longer share a cache.
- 7328ec4: Reject repeated health and readiness indicator identities across explicit and legacy registration paths before checks run.

  Registration Problems now report only source-safe identity kinds instead of reflecting caller-supplied indicator IDs or names.
  HTTP health registrations validate before mutating adapter state, and duplicate diagnostics no longer reflect registration names.

- d77aedc: Reject distinct module definitions that share a name before lifecycle execution while preserving identity-based deduplication for repeated references to the same definition.
- 92f606b: Reject outbox message ID reuse across idempotency keys with a stable conflict Problem while preserving the original message and lookup indexes.
- b07fb90: - reject duplicate searchable index declarations with deterministic source evidence before auto-sync event processing
  - expose the searchable index conflict code through the generated Problem registry contract
- 56f440b: Reject malformed relation tuples before access providers can persist them.
- f5503fd: Reject Problem responses whose body status does not match the HTTP status before exposing typed or generic Problem failures.
- c57ba6e: Remove the unreleased desktop contract and bridge-generation surface from Croco. The legacy
  `croco desktop` entry point now fails with `CROCO_DESKTOP_REMOVED`, points desktop-beta users to the
  last supporting repository revision, and never substitutes a web scaffold. Historical desktop
  Problem codes remain registered as deprecated diagnostics without replacements. Generated SaaS
  apps now execute native package-manager binaries directly during usage recovery.
- e9db5a8: Reject routes with the same HTTP method and matching path template even when parameter names differ. HTTP bootstrap and contract generation report both conflicting authored routes, preventing unreachable handlers and identical OpenAPI paths.
- 4505d13: - feat: render typed email content from optional React Email components
- f24f196: Provide a runner-neutral ScenarioRuntime for ordered, replayable application failure timelines with virtual time, boundary-level injection, multiplicity assertions, and stable versioned reports. Generated SaaS apps now extend their existing operational catalog with an app-backed checkout commit, response-loss, and idempotent-retry scenario.
- cc8106d: Retain exhausted event handling and handler initialization failures in an opt-in dead-letter queue. Replay only the failed handler with the original event identity and an explicit handler ID that survives rebuilds. DLQ snapshots isolate supported mutable data and reject unsupported values; invalid backpressure strategies fail before execution.
- f766166: Recruit comparable research groups with reproducible candidate selection, atomic active-invitation quotas, separate contact and participation consent, durable unknown-send recovery and an authorized recruitment console.
- ce1a95b: Map Croco REST request body validation issues to form field errors in frontend and generated RPC clients. Update the generated Problem registry source location.
- afd50b0: Removing a provider or generated graph during a rollback-protected operation keeps existing instances alive until commit. A failed application startup can restore the same usable providers on retry.

  The Problem registry points to the current source locations for the affected container diagnostics.

- 10fc7b4: Keep outbox messages eligible for redelivery while another inbox attempt holds the processing lease.
- 753b3cd: Keep scaffold destinations untouched until generation, Git initialization, dependency installation, and lockfile validation succeed, report machine-readable retry commands after failures, and keep the generated Problem registry synchronized with the new scaffold failure locations.
- f17460a: Classify bounded text batches into finite labels, preserve durable candidates and usage receipts across restart, and export only human-reviewed labels through scoped operations and a review console.
- d1d35ee: Apply reviewed PostgreSQL warehouse changes with `croco data apply`. Operations use the approved files and catalog fingerprints, and durable receipts let operators reconcile interrupted plans without replaying an unconfirmed concurrent index build.
- ab51ace: Separate route contract client inputs, parsed handler inputs, handler return values, and wire response outputs while preserving existing helper aliases. HTTP routes now parse handler returns through their response schema before serialization, and generated RPC clients project request and response schemas according to their lifecycle direction.
- dc652ab: Keep JSON body and cache scope array positions in generated request keys while preserving query parameter omission.
- a846f7e: Reject conflicting generated TypeScript symbols before writing RPC client files, with diagnostics identifying both source routes. Keep published Problem registry source locations aligned with the generator.
- 1e313a1: Generated clients reject path parameters that serialize to `""`, `"."`, or `".."` before calling `fetch`, so URL normalization can no longer send the request to a different route. Throwing methods reject with `RpcPathParamInputError`, and `*Result` methods return it as an external failure. The Problem registry and `CrocoProblemCode` now include `rpc-codegen/path-param-input-unsupported`.
- 26fb699: Register generated RPC status mismatch and unsupported query-key input Problems so consumers can narrow their codes and read recovery metadata without changing generated clients.
- c11a9b4: Preserve named catch-all matching and parameter extraction when routes are registered from generated tables, and
  keep published Problem registry source locations synchronized with the shared route compiler import.
- 13940c4: Provide an application-owned AWS S3 StorageProvider for Node and Lambda with namespaced objects, signed GET URLs, ranged streams and multipart upload cleanup. Default authentication uses the AWS SDK credential chain; live identity and deployment certification remain unverified. Published Problem and project-role metadata recognize the S3 provider.

  Named missing-bucket responses remain provider failures instead of being reported as missing objects; bodyless HEAD responses retain their documented ambiguity.

- c47b35f: Newly generated `saas` and `ai-saas` API servers no longer serve operator and AI routes to unauthenticated callers.
  - `/ops/jobs` (list, show, logs, cancel, replay) and `/ops/diagnostics` require a principal authenticated by the selected profile's auth provider and holding the `admin` role. Missing or invalid credentials answer `401` (`UNAUTHORIZED`); an authenticated principal without the role answers `403` (`FORBIDDEN`). `/ops/health` stays public for load balancer and Kubernetes probes.
  - `/ai/generate`, `/ai/usage` and `/ai/invocations` require an authenticated principal that is a member of the tenant named by `x-tenant-id`. Non-members, principals bound to another tenant and unknown tenants all receive the same `403` (`ai-saas/tenant-access-denied`), so the response does not reveal which tenants exist.
  - With the `saas-node-postgres` profile the operator role is the Better Auth admin plugin `role`. Profiles whose auth provider does not report `admin` (for example Clerk's tenant-scoped `org:admin`) keep the operator routes closed until the app maps its operator claim to `admin`; profiles without an auth provider answer `401`.
  - The route contracts of the guarded routes declare these Problems, so the generated OpenAPI document and RPC client describe the `401` and `403` responses.
  - `createCrocoApp` and `createSaasCompositionRoot` accept `authProvider` in `zero-credential` mode only, so tests and smoke scripts inject a principal in code (`apps/api-server/src/demo/fixtureAuth.ts`). Without it every guarded route answers `401`; there is no environment switch that disables the guards.

  Apps generated before this release are unchanged. To add the same protection, copy `apps/api-server/src/routeAccess.ts` from a newly generated app, add `@UseGuards(ApplicationAuthGuard, ApplicationRolesGuard)` with `@Roles(OPERATOR_ROLE)` on each `JobsController` method and on `OperationsController.diagnostics`, add `@UseGuards(ApplicationAuthGuard)` to `AiController`, copy `AiSaasService.authorizeTenant` from a newly generated `aiSaas.ts`, and in `generate`, `usage` and `invocations` take a `@User() principal: AuthUser` parameter and pass `await service.authorizeTenant(principal, tenantId)` to the service instead of the raw `x-tenant-id` value.

  The Problem registry in `@croco/problems-core` gains the `ai-saas/tenant-access-denied` entry.

- 2678364: Generated AI SaaS applications retain provider Error causes for diagnostics and normalize non-Error failures without exposing provider content in public Problems. The Problem registry points to the current source location for AI smoke failures.
- 037c3c4: Reject unsafe in-memory cache capacity and cleanup interval values before allocating runtime resources.
- 5e64d94: Reject unsafe operational diagnostics response limits before endpoint registration with the stable `transports-http/diagnostics-invalid-configuration` Problem.
- 344995f: Reject unsafe GraphQL request body limits during server initialization with the stable `transports-graphql/body-limit-invalid-configuration` Problem, while preserving an inclusive byte boundary for buffered and streamed requests.
- c0c9679: Reject timeout values that Node.js would clamp before health or diagnostics checks are registered.
- 286a5ad: Reject outbox idempotency-key reuse when the canonical event request differs, including concurrent in-memory and Drizzle appends.
- 44c16c9: Restrict QStash schedule cleanup to canonical schedules carrying the exact namespace ownership label, preserve legacy schedules for migration, and require explicit owned-orphan cleanup mode.
- 85b2665: Server action Problem responses now redact operator-only details and private extensions while preserving public validation and routing fields. The published Problem code registry now points to the updated server action source locations.
- 7f7ccee: Enforce HTTP body limits against actual streamed bytes while preserving accepted bodies for downstream parsers across Node and Lambda adapters. Publish canonical 413 Payload Too Large contracts for `transports-http/request-body-too-large` and the existing `transports-graphql/request-body-too-large` Problem across registries and transports, while marking the HTTP status as runtime-configurable when `bodyLimitMiddleware.statusCode` overrides its 413 default.
- 25bfb06: Scope every task idempotency key to the task contract, persist canonical request fingerprints, and reject reuse with a
  different execution type or payload. Before deploying `@croco/execution-drizzle`, add
  `executions.request_fingerprint varchar(64) null`, then drain every old task writer before starting the new version.
  Mixed old/new task writers are unsupported because reservation across legacy and scoped keys is not atomic.
- 5fd5589: Preserve inherited Object names as callable tRPC domains without mutating built-in objects, and report native reserved domain or procedure names with a source-located configuration Problem.
- 5feb5b8: Redact unknown internal error messages while preserving declared Croco Problem contracts for tRPC clients, and keep
  generated Problem source metadata aligned with the tRPC adapter.
- f0f20c2: - fix(workflow-core): classify final saga completion store failures distinctly from business step failures so successful work is never compensated
  - chore(problems-core): register the workflow-core saga finalization problem code

- 605d41d: Reject same-key saga requests with `SagaExecutionInFlightProblem` (HTTP 409) while the existing execution is pending or running, including step compensation. Completed results remain reusable, and failed or compensated executions retain their stored failure response.
- 6234fdf: Isolate `@AiMetered` service bindings per execution scope, fail closed when metering is not configured, and require explicit disabled mode for unmetered calls.
- 115ed96: Expose one `SearchOperationOptions.signal` contract across search, document, bulk, and index-management I/O. Built-in adapters now reject pre-aborted work before provider access, and Meilisearch forwards the caller signal through requests and task polling with stable cancellation evidence.
- 952f2f0: Apply validated equality filters, requested sorting, and parameterized limit and offset values across every PostgreSQL search strategy while preserving mandatory tenant isolation and deterministic pagination.
- d1198c2: Compare normalized search performance with landing sessions and confirmed value actions using explicit source grain, timezones, coverage and reproducible candidate definitions. Provide shared import/warehouse and authorized metric-runner integration, scoped retained reports, masked exports and an accessible SEO workbench.
- 2742cbc: Return a typed recovery Problem when an idempotent task call finds a failed, cancelled, or timed-out execution instead of exposing an execution state-machine error, and publish its generated registry entry.
- 555d5fe: Expose composable Drizzle database capability contracts, use them across adapters, and replace the ambiguous audit and metering `DrizzleDb` exports with adapter-specific database types.
- 95cedd9: Give OpenAPI and RPC generators one REST controller source loader, normalize decorator and parameter locations to project-relative paths, and preserve generator-specific TypeScript diagnostic Problems.
- 3468857: Wait for admitted dead-letter replay storage operations before reporting a drained event bus. Preserve unfinished replay snapshots in timeout/cancellation results and shutdown Problems without consuming handler capacity.
- 847ecbf: Align 1.0 spine package manifests with the checked source-root entrypoint policy and direct-dist exceptions.
- d1f7857: Publish tenant-bound tasks through AWS SQS and consume Lambda batches through the existing task execution ledger, with partial failures, FIFO ordering and shared dispatcher conformance.

  The generated recovery policies for `tasks-sqs/invalid-configuration` and `tasks-sqs/publish-failed` are explicitly non-retryable, matching their runtime diagnostics. Correct publisher or consumer configuration before reconstructing the dispatcher or Lambda handler; reconcile unknown publication and durable execution outcomes before considering a manual retry, preserving the original execution identity and ledger boundary.

- 80d86ff: Run experiments with stable revision-scoped assignments, explicit evaluation failures,
  separate delivery exposures and authorized start, pause, stop and configuration commands.
  Persist concurrent worker decisions in PostgreSQL and operate registered experiments
  through the console while preserving the existing feature flag API.
- bd95a2c: Register health and readiness indicators with stable explicit IDs, reject duplicate IDs within each namespace, and return disposable lifecycle handles.

  The legacy indicator-only registration overloads remain available but are deprecated because they cannot provide stable component IDs.

- 422326b: - fix: isolate in-memory idempotency snapshots from caller mutation
- 6f3c5b4: Require link invitation and resend commands to carry an idempotency key so retries preserve one token and event identity after delivery failures. Drizzle deployments must apply the exported creation-intent migration and configure a 32-byte invitation token-cipher key before upgrading.
- 9163f70: Preserve PostgreSQL usage record identities, encode Drizzle timestamps for each supported dialect, and keep generated
  problem-code source locations aligned with the metering implementation.
- 37b79ce: Keep request pipelines, DI diagnostics, architecture policy reports, GraphQL contracts, Problem registries, and warehouse ownership files in their existing English order across host locales. GraphQL contract diffs can compare v2 snapshots written under different locales without reporting order-only metadata changes.
- 09aeaac: `@RequirePermission` checks all permissions declared on the same method. A second `@Access` declaration on a method fails during class definition with the non-retryable `access-core/duplicate-access-declaration` Problem.
- 4c5f2b6: Declare bounded file pipelines with typed projections, durable warehouse writes and revision-bound batch checkpoints. PostgreSQL pipeline publication commits the snapshot and fenced execution completion together; cancelled, uncertain and partial runs cannot become successful publications.

  Operate application-owned pipelines through validate, preview, run, retry and status commands. Decoder-only consumers retain a database-free installation through the source entrypoint and optional pipeline peers.

- aa1924d: Calculate revenue carrying capacity using the monthly equivalent of retention over the selected lookback. Negative or non-finite retention produces a typed validation problem.
- fd018ed: Return the original promotion quote for identical retries without extending its expiry, and reject conflicting reuse of a quote ID.
- 01ed4e5: Decode bounded CSV and JSONL byte streams into schema-validated source rows with precise location errors, and recognize the new contracts package in scaffold metadata without requiring a warehouse or worker runtime.
- fa8eea4: Generated OpenAPI and RPC contract paths now run strict ContractGraph schema checks by default, fail generated app scripts on strict ContractGraph diagnostics, and keep legacy compatibility behavior behind explicit opt-out flags.
- be64cc8: Reject usage values outside the positive safe-integer range before idempotency or storage, fail closed when Redis contains an invalid or unsafe accumulated value, encode AI usage USD cost meters and generated app quotas as integer nanodollars, and widen PostgreSQL metering integers to BIGINT so every adapter preserves the same contract.
- 86f354b: Reject metric timestamps and window bounds with impossible dates or times before they affect an aggregate or reach PostgreSQL. Valid offsets and supported fractional precision are preserved. Warehouse core exposes `parseWarehouseInstant` so metric consumers and the warehouse row codec share calendar validation.

  The Problem registry points to the updated metric diagnostics.

- ae4a089: Reject repeated scalar pagination query parameters with one stable Problem across plain records and URLSearchParams while preserving single values and defaults, and register the new Problem code in the public registry.
- ac94fc6: Reject empty required strings and invalid HTTP status values when parsing external Problem Details JSON.
- 3a9e51d: - fix: reject invalid saga list limits and offsets before store queries
- 0026f76: Return canonical generation artifacts, resolved configuration, post-action status, and next commands from the public programmatic generator.
- c5fb714: Compare historical targeting filters with explicit unknown populations, observed send costs, and distinct click-only or post-send crediting scenarios. Server-authorized campaign reads and immutable report snapshots preserve missing evidence and separate historical associations from causal effects.
- 2c68e9c: Reject request bodies with unsupported media types as RFC 7807 415 Problems before reading their bytes.
- 86eb935: Expose Polar usage mapping and validation failures as explicitly non-retryable provider Problems, with matching generated registry source metadata.
- fccf65b: Allow RLS policies to compare text tenant identifiers with tenantColumnType: "text", while preserving the default UUID cast and rejecting unsupported column types.

  Keep generated RLS Problem source locations aligned with the expanded configuration field type.

- 65f3fdc: Reject non-finite and negative in-memory cache TTLs before mutation, define zero as immediate expiration, and register
  the new cache TTL validation Problem.
- da7d9e0: Return MIME content types for known Cloudinary resource formats and leave unknown formats unspecified.

  Keep generated Problem source locations aligned with the Cloudinary implementation.

- 84fa44f: Reject mixed-currency PostgreSQL metrics histories and baseline/movement currency mismatches before retention calculation, with an operator-only Problem identifying the tenant, period and movement field.
- a8d5455: Preserve the original publish failure when dead-letter enqueue also fails. Return the storage error and recoverable item separately so callers retain the execution error's identity, code and retryability and can store the failed work after recovery.

  Recoverable items remain available through explicit property access and are excluded from ordinary error inspection and enumeration to keep event payloads out of diagnostic output.

- 3cca753: Resolve GraphQLAuthGuard options through GRAPHQL_AUTH_GUARD_OPTIONS so registered guards used by @UseGuards can authenticate resolver requests.

  Keep generated GraphQL authentication Problem source references aligned with the guard implementation.

- 3bea8bb: Reject malformed Jobs HTTP responses before reporting healthy status, with a stable diagnostic that does not echo unrecognized response bodies.
- 28c3ab5: Usage flush rejects storage without deletion support and requires repositories to declare durable idempotent persistence. Custom MeterRepository implementations must enforce uniqueness for tenantId, meterId and idempotencyKey before declaring replayContract as idempotent. Retries after deletion failures preserve one persisted usage record per identity.
- 5140811: Keep registered quota and billing policies isolated from mutations to repository inputs and registry snapshots, including nested metadata and dates. Meter definition metadata now accepts only JSON data and valid Date values; previously accepted executable or opaque values are rejected with `metering/invalid-meter-metadata` before persistence or cache installation. Repository reads reject malformed or unsupported stored metadata with the server-side `metering/invalid-stored-meter-metadata` Problem instead of silently dropping it. Existing callers and stored data must be checked against the documented compatibility requirements.
- df1124c: Reject simultaneous target and count arguments in down and previewDown before migration scanning or database access. Choose either a target rollback or a bounded count rollback.
- 80f4ce9: Reject malformed architecture policy fields before normalization so invalid ignore selectors cannot exempt every private import and invalid rules cannot disappear silently.

  Keep generated Problem source locations aligned with the policy diagnostics.

- 95be142: Users can explicitly create, change, snooze and cancel timezone-aware weekly reminders. PostgreSQL occurrence admission preserves cancellation, version and unknown-acceptance boundaries across workers and restarts. Owner and operator controls display canonical scheduling and delivery outcomes through the existing engagement path. The Problem registry includes stable reminder diagnostics.
- 2f21a14: Reject colliding domain, support, and frontend action manifest output paths before changing generated clients or their ownership manifest.

  Synchronize Problem registry source locations with the RPC code generator.

- e36d9f3: Report missing package versions and generated dependency ranges as coded Problems and include their codes in the generated registry.
- 60270d5: Reject malformed webhook payloads with the existing invalid-payload 400 response before delivery verification or execution dispatch.
- c1ffad6: Allow defineRuntimeEnv to validate and expose client variables with a configured clientPrefix, preserving `NEXT_PUBLIC_` as the default.
- 97ba64a: Create Cloudflare Images direct-upload intents with the supported v2 multipart contract, bounded expiry, and caller-key identity validation.

  Refresh generated Problem source locations for the corrected provider implementation.

- 6542499: Make membership mutations idempotent and atomically persist recoverable domain-event intents. Membership command APIs now require caller-supplied idempotency keys, expose replay state through `addMemberCommand()`, and no longer publish inside the command transaction. Durable delivery requires a persistent store, an idempotent event publisher, and a relay or worker that calls `publishPendingEvents()`.
- c37fe7c: Keep streaming HTTP response work in the original request trace until the body completes, fails, or is cancelled. A body failure marks the span as failed and records the cause while preserving the HTTP status sent to the client.
- d808f9d: Resolve `@User()`, `@CurrentPrincipal()`, and `@CurrentApiKey()` controller parameter decorators from request auth properties.
- ff35df4: Run controller and method pipes on tRPC body, path, query, and header arguments inside the request lifecycle, preserving context arguments and reporting pipe failures through the existing Problem/filter pipeline.

  Keep generated tRPC Problem diagnostic source locations synchronized with the pipe-enabled request lifecycle.

- 3e2e6f7: Apply controller rate limits to tRPC procedures with request-local key values and preserve the rate-limit result through the guard and interceptor lifecycle.
- 51d2d51: Run every tRPC procedure in an isolated Croco request context and resolve registered controllers and lifecycle providers through request-aware dependency injection.
- 7b1505b: Resolve declared tRPC controller parameter locations through typed request envelopes.
- b0eb7c7: Ignore client-controlled forwarding headers by default and resolve audit client IPs only through an explicit trusted-proxy hop policy.
- 8c1acbd: Keep committed transaction values successful when after-commit hooks fail, and expose structured degraded delivery
  evidence through `TxManager.runWithOutcome()`. Transactions that schedule after-commit work must now use this
  outcome-returning contract; invitation acceptance returns the committed transaction outcome, and event publication
  rejects non-capturing or late hook registration before delivery work can disappear.
- 683bd47: Expose a trace-only telemetry contract by removing the unimplemented metrics and logs facades and their reserved configuration. Consumers should remove metrics and logs options and stop branching on the deprecated `TELEMETRY_SIGNAL_UNSUPPORTED` Problem code. Generated applications now emit trace-only configuration, and packed consumer coverage verifies the published trace types and the complete initialization, flush, and shutdown lifecycle.
- 99da854: Execute method-form `@OnShutdown()` hooks once on the resolved service instance and reject unsupported decorator targets with stable diagnostics.
- 25f2035: Load TSX controllers and helpers in JSX-preserving projects by transforming temporary runtime output to JavaScript while preserving application analysis options. Use actual TypeScript output paths for imports, aliases, and module boundaries.

  Include temporary JSX runtime validation failures in generated Problem metadata and recovery guidance.

- f9869f1: Provide opt-in native Apollo sessions with request-owned caches, trusted credential destinations, client-owned native hydration and identity-transition disposal.
- c80ce21: Define typed, deterministic meter descriptors and validate billable usage envelopes before recording usage.

  Billing-required meters now require stable event identities, declared dimensions retain literal value domains, and
  COUNT meters can be used directly with `@Metered`. The existing string-based recording API remains available as a
  compatibility path.

  When adopting typed usage envelopes with `@croco/metering-drizzle`, configure both the `eventId` and `dimensions`
  column mappings and apply the exported migration for the selected dialect before recording typed fields.

- 589087a: Document and verify typed audience snapshots and one-shot campaign broadcasts, including packed ESM/CJS consumers and a credential-free generated SaaS smoke path.
- 3aec14e: Registered attribute and event conditions can be previewed and published as versioned cohort audiences for campaigns.
- b8fdd47: Provide typed, inspectable customer-message contracts with explicit decorator-bound renderer registration.
- 9b96858: Resolve tenant-scoped recipients and dispatch typed engagement messages with deterministic execution identities and explicit suppression outcomes.
- ae125e4: Validate explicit infrastructure requirements against Kubernetes, SAM/CDK and Wrangler resource bindings before deployment. Generated Kubernetes builds reject invalid resource declarations without exposing secret values or claiming live certification.
- b242060: Typed product events validate before local delivery and expose a deterministic, permission-gated event catalog with isolated payload testing.
- 1b201e5: Represent malformed successful JSON responses as typed external failures while preserving the HTTP response and parse cause.
- 713cf3b: Derive typed task references from decorator metadata so `TaskRunner.execute` rejects incompatible payloads at compile
  time, infers awaited handler results, and fails explicitly when reference and registry identities drift.
- 8a1dad8: Run optional digest-pinned PostgreSQL and Redis resources before production application bootstrap, inject typed connections into kernel-scoped Croco providers, and retain structured lifecycle, migration, isolation, and cleanup evidence.

  Test kernels now reject rollback-mode evidence for commit-semantic obligations such as after-commit hooks and transactional outbox behavior.

  The generated Problem registry now includes the typed test-resource lifecycle and fidelity diagnostics.

- 3bd0a5a: Bind event and webhook declarations to serializable typed references that reject incompatible handlers and unsupported HTTP methods during typechecking.
- abb5e10: Publish a runner-neutral `croco.test-evidence/v1` contract, JSON schema, Vitest and Playwright reporters, fidelity validation, flaky-attempt preservation, redaction, and deterministic JSON/Markdown bundles with explicit missing-artifact failures.
- facdc89: Reject invalid chunk sizes with one shared typed diagnostic before local or QStash batch execution can mutate state.
- 87e0994: - reject blank and duplicate batch step names before checkpoint execution with stable typed diagnostics
  - validate structurally supplied QStash steps against the shared batch step identity contract before claiming execution state
- 87a375e: Reject invalid carrying-capacity lookback periods with a typed diagnostic before reading or persisting metric data.
- 1c9ac74: Reject invalid execution attempt and timeout settings with a typed configuration Problem before storing an execution or starting a task. Preserve default attempts, zero and omitted timeouts, and long timeout scheduling.
- 4afb5cf: Reject non-finite and out-of-range health score, weight, threshold, usage, and limit inputs with stable Problems before they affect status, trend, or persistence decisions.
- 62885fe: Reject invalid idempotency TTLs before reservation state changes.
- 525847a: Reject invalid invitation expiry durations before token generation, persistence, notification, or event side effects.
  Email and link invitations now require a positive integer day count that produces a finite expiration date.
- 335a5c4: Reject outbox retry budgets that are not positive safe integers before recording an intent or reserving its idempotency key. Direct and Unit of Work writes return `outbox-core/retry-configuration-invalid`; omitted budgets retain the default of three attempts.
- b65ed66: Reject invalid retry, circuit-breaker, Lambda deadline, and Redis TTL numeric configuration before state or I/O side effects.
  `INVALID_RETRY_CONFIGURATION` is now a non-retryable `ValidationError` (HTTP 422 instead of 500) and exposes only
  the option name, constraint, and string-form received value as diagnostic metadata.
- 76e734f: Reject non-finite and non-positive shutdown timeouts before changing manager state.
- 7e88b45: Reject invalid signed URL expiry values consistently before provider-specific signing and preserve valid expiry values as seconds across every storage adapter.
- 5d93fd4: Reject invalid `TelemetryRuntime.forceFlush()` timeouts with a configuration Problem before export. Omitted timeouts still default to 30 seconds.

  The Problem registry documents how to recover from `telemetry-sdk-node/force-flush-timeout-invalid`.

- 7653376: Reject malformed or unapplied `down` targets before any rollback body runs, including dry-run previews, while preserving rollback through the applied target.
- 70fd27f: Reject invalid session durations, malformed blocked action configuration, and blank required reasons before impersonation session side effects.
- 8e19e13: Reject unsafe BatchSpanProcessor timeout, queue, and export batch tuning before telemetry startup with a typed field-level configuration Problem.
- 6d10475: Reject unsafe Cloudinary upload base URLs during provider construction so direct-upload intents cannot expose embedded URL credentials.

  Refresh generated Problem source locations for the corrected provider implementation.

- f090217: Applications can declare versioned metric calculations, run registered reads through trusted limits and permissions, reuse matching verified reports, and inspect result provenance and quality. Metric validation diagnostics are available in the Problem registry.
- 0e0a46c: Expose deterministic ContractGraph monetization nodes, edges, provider mapping drift input, and actionable structural diagnostics for billable meters, plan versions, entitlements, and provider capabilities.
- a144d94: Expose immutable lifecycle rule versions, audited optimistic activation transitions, side-effect-free dry runs, and exact version evidence on production runs and diagnostics.
- 973b270: Keep a handler or unknown-event reporter Problem's retry classification when the webhook gateway wraps it, so a non-retryable failure is recorded once and redelivered events return the stored failure without running the handler again. A Problem without an explicit `retryable` flag whose status is a 4xx other than 408 or 429 now stays failed for the idempotency TTL; mark transient client errors with `extensions.retryable: true`. `WebhookDispatchProblem` and `WebhookReporterProblem` carry `extensions.retryable` from a Problem cause, and `@croco/idempotency-core` exports its default rule as `isRetryableHandlerFailure`.
- f486287: Webhook delivery reservations expire after a separate processing lease, so an abandoned attempt can be retried while completed results retain their configured replay period.

  Better Auth senders can retry beyond the legacy five-minute body timestamp window by signing an unchanged event body with a fresh `x-better-auth-timestamp` and a `v1` delivery signature on each attempt.

  Expose `processingLeaseMs` in BetterAuth webhook options so applications can choose a lease longer than their maximum handler duration.

  Custom webhook idempotency stores must implement independent lease expiry and declare `processingLeaseVersion: 1`; incompatible stores fail during configuration instead of silently retaining abandoned deliveries.

- 913c441: Add tenant-scoped outbound webhook operations contracts, accessible reliability views, structural timeline and retry adapters, and a generated fake-transport admin smoke.
- 2c5dbab: Run Cloudflare Cron declarations through native scheduled callbacks with application-owned DI and common task execution semantics. Generated Workers validate UTC schedules and refuse stale Wrangler output before deployment.
  Collect metadata in local workerd for Worker-only imports, validate named-environment schedules, preserve CRLF ownership blocks, and bind execution recovery to its original provider and method.
- 47c98a4: Stop dispatching subsequent workflow tasks after persisted cancellation and report a non-retryable cancellation Problem while preserving the cancelled parent execution.
- 6bf9519: Workspace imports through TypeScript paths aliases obey the same package boundary rules as bare and relative imports. App-local aliases remain local, and invalid TypeScript configuration fails with actionable diagnostics.
- 377c684: Bind parameters from refined, transformed, and piped object route contracts without decorator evaluation failures. Wrapped contracts validate once per request and inject their parsed output, preserving handler types and cross-field validation.

  RPC generation reports unsupported transformed path schemas with the JSON-safety diagnostic before checking path field bindings.

- 370ee55: Use Zod 4.6.6 throughout runtime schemas and generated applications so oversized constrained collections fail before their entries are validated (GHSA-mrhx-c7xc-m3w5).

## 0.0.4

### Patch Changes

- 1dc1607: Expose deterministic Problem code registry metadata, enforce globally unique public Problem codes, and link declared API failure surfaces to the generated recovery cookbook.

  Problem codes that previously collided now use package-scoped identifiers so every public code can be looked up deterministically:
  - `FORBIDDEN` -> `access-core/forbidden`
  - `MIDDLEWARE_EXECUTION_ERROR` -> `framework-context/context-middleware-execution-error`
  - `RATE_LIMIT_EXCEEDED` -> `llm-core/rate-limit-exceeded`
  - `cloudflare/images-null-result` for upload-intent null results -> `cloudflare/images-upload-intent-null-result`
  - `AUTH_*` REST guard codes -> `protocols-rest/auth-*`
  - `AUTH_*` GraphQL guard codes -> `protocols-graphql/auth-*`
  - `storage/invalid-upload-intent-ttl` in Cloudinary -> `storage-cloudinary/invalid-upload-intent-ttl`
  - `triggers-core/duplicate-trigger-metadata` for target-level duplicate method entries -> `triggers-core/duplicate-trigger-metadata-entry`

  Consumers that branch on exact Problem code strings should update those handlers to the package-scoped codes.

- 8c5b00c: Expose the generated Problem registry and typed Croco Problem unions with lifecycle metadata for active and deprecated public Problem codes.
- 48ce207: ProblemRegistry manifests can declare package-owned Problem contracts, and ContractGraph can reference those declarations.
- 6c26eb4: REST contracts can now declare route-specific Problem responses, carry them through contract snapshots and OpenAPI output, and generate RPC clients with typed success/problem/external result branches for exhaustive Problem handling.
- f8842d3: - Local workspace test resolution now uses a development export condition that avoids dist-clean races while keeping published imports dist-backed.
- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.

## 0.0.3

### Patch Changes

- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
