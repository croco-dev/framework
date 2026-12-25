# @croco/testing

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

- 19bdcd1: Deduplicate QStash retries by verified message identity so each scheduled occurrence shares one durable execution and retry policy.
- 918a960: Reject Problem extensions that could override core fields or fail JSON serialization while preserving nested JSON-safe data. Problem evidence is now immutable after construction, and optional evidence is omitted instead of being emitted as `undefined`.

  Provider HTTP diagnostics now expose `upstreamStatus` instead of the reserved `status` extension. Invitation state uses `invitationStatus`, outbound webhook state uses `deliveryStatus`, and runtime contract mismatch evidence uses `baselineCanonical` and `actualCanonical` instead of `baseline` and `actual`. Consumers that inspect these diagnostic extensions must migrate to the new field names.

### Minor Changes

- 868ea09: Let each Croco application own one isolated DI scope and module lifecycle, retry failed startup from
  the exact pre-attempt provider baseline, inspect one correlated module and dependency graph, and run
  TestKernel without process-global container resets.
  Canonical SaaS templates now bind HTTP application calls to their application-owned runtime, and
  scoped HTTP bootstrap validation ignores unrelated process-global component registrations.
- c1d0ed0: - feat: verify public behavior contracts against executable test evidence
  - test: report generated SaaS bootstrap fidelity against its public route obligations
- cb61f2e: Run bounded deterministic route-contract fuzzing and capability-aware runtime differential checks with replayable failure artifacts, including generated application smoke coverage.
- 2bbb09f: Licensed subscription quantities now converge from committed membership evidence through explicit provider capabilities, versioned reconciliation intents, stale-update protection, and bounded repair scans.
- c008825: Keep accepted Cloudinary uploads addressable across reads, metadata checks, existence checks, and deletion by restricting the provider to the image resource namespace.

  Allow storage provider conformance suites to select a provider-supported upload content type.

  Update Cloudinary Problem metadata for the image-only resource contract.

  Existing video or raw assets uploaded through earlier releases are not reachable through the image-only provider. Operators must inventory and clean up those legacy assets separately through Cloudinary before upgrading.

- 3342494: Discover Croco components by TypeScript symbol identity and generate deterministic application-scoped factories, dependency manifests, and lifecycle-aware runtime graphs during server builds.

  `@Component`, `@Inject`, REST controllers, and GraphQL resolvers remain the authoring surface, but their imports no longer register services in a process-global container. Applications using custom builds must enable `crocoPlugin()` or pass a generated graph to `ApplicationRuntime`. TypeDI-specific identifiers, runtime fallback, and package dependencies are removed; dynamically computed injection tokens must migrate to concrete class types, statically referenced Croco tokens, or explicit module/plugin factories.

  Business services now receive optional collaborators and loggers through constructors or function options instead of process-global container lookups. Provider inheritance is rejected by the first compiler schema; declare injected constructors and properties directly on the decorated provider. Static `di.bindings` selects token implementations, while `di.modules` defines provider ownership and import/export visibility before generated code is emitted.

  `@Auditable` now requires a receiver dependency selector and `AuditInterceptor` receives its logger through its constructor. `@BatchLoad` requires a receiver factory selector, and `@BlockDuringImpersonation` requires a receiver configuration selector. Inject these collaborators into the owning instance and pass an accessor to the decorator; process-global lookup and missing-provider fallback are no longer supported. `registerBatchLoaderFactory()` is removed; construct or inject `BatchLoaderFactory` into the repository instead.

  RLS adapters with `debug: true` now require an explicitly supplied logger; they no longer resolve one from the process-global container.

  `@Metered` accepts an explicit logger option instead of resolving one globally. Without a reporter, local metering failures propagate rather than being silently ignored; billing-required failures remain fail-closed.

  PostHog configuration is now validated with `createPostHogConfig()` and passed to an application-owned provider; `registerPostHogConfig()` no longer writes to a process-global container.

  Transaction managers are now held by an application-owned `TxManagerRegistry` instance, and `@Transactional` receives a manager selector for its service instance. `EventPublisher` receives its transaction context explicitly for after-commit publication; neither path resolves a process-global transaction service.

  Event subscriptions resolve class handlers through an explicitly supplied resolver; a subscription may also provide its handler directly. In-memory event buses, task runners, and QStash trigger handlers no longer read handlers or loggers from a process-global container. Supply the resolver and other collaborators at the application boundary; missing required class resolution now fails explicitly.

- c9c1c1d: Provide scoped TestKernel virtual time, seeded IDs and random values, environment snapshots, outbound-call denial, replay metadata, and deterministic leak diagnostics. Retry backoff, task timeouts, and in-memory rate-limit stores can now consume injected time and randomness without global timer or random patches.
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

- 03ea9aa: Plan changed tests from executable assurance artifact impact and record advisory full-suite selection misses before enforcement.
- 00ac668: Require every notification provider to declare its template, idempotency, channel, and outbox capabilities,
  reject contradictory profiles at registration with stable Problems, and preserve the validated profile for
  dispatch and diagnostics. External `NotificationProvider` implementations must add `getCapabilities()` and
  choose every capability value explicitly; no inferred compatibility profile remains.

  Resend and application test providers can verify the same capability contract through the shared notification
  provider conformance suite. The Problems registry now publishes the stable missing-profile, provider-name
  mismatch, and provider-channel mismatch notification codes.

- ba1974d: Billing providers now expose inspectable checkout and usage capability profiles, provider-neutral
  batch usage receipts and customer meter state, and a stable Problem when runtime-selected
  capabilities are unavailable.

  Provider certification can require checkout and usage independently, while Polar explicitly
  declares that usage delivery is not yet supported.

- bf62995: Require stable checkout idempotency keys, coalesce concurrent equivalent tenant requests, replay completed results from a durable idempotency store, reject reused keys with different checkout inputs, and reconcile Polar sessions through provider operation metadata.
- efb33f9: Boot production application definitions in isolated, runner-neutral test kernels with explicit application or adapter fidelity.

  Each kernel now owns its DI instances, event configuration, test transaction evidence, request state, scoped production shutdown hooks, and one-time cleanup lifecycle without replacing the application's production transaction provider. Node and Lambda adapter requests run through their real handler paths without opening a public network port, while the existing lightweight testing app is reported as isolated fidelity.

- 5e886a9: - feat: fence QStash batch continuations with atomic claims and idempotent writer tokens

  Before deploying `@croco/execution-drizzle`, add the nullable continuation column with
  `ALTER TABLE executions ADD COLUMN continuation jsonb;`. Complete this migration before rolling out
  application code that acquires continuation claims.

- f24f196: Provide a runner-neutral ScenarioRuntime for ordered, replayable application failure timelines with virtual time, boundary-level injection, multiplicity assertions, and stable versioned reports. Generated SaaS apps now extend their existing operational catalog with an app-backed checkout commit, response-loss, and idempotent-retry scenario.
- d1f7857: Publish tenant-bound tasks through AWS SQS and consume Lambda batches through the existing task execution ledger, with partial failures, FIFO ordering and shared dispatcher conformance.

  The generated recovery policies for `tasks-sqs/invalid-configuration` and `tasks-sqs/publish-failed` are explicitly non-retryable, matching their runtime diagnostics. Correct publisher or consumer configuration before reconstructing the dispatcher or Lambda handler; reconcile unknown publication and durable execution outcomes before considering a manual retry, preserving the original execution identity and ledger boundary.

- 8c1acbd: Keep committed transaction values successful when after-commit hooks fail, and expose structured degraded delivery
  evidence through `TxManager.runWithOutcome()`. Transactions that schedule after-commit work must now use this
  outcome-returning contract; invitation acceptance returns the committed transaction outcome, and event publication
  rejects non-capturing or late hook registration before delivery work can disappear.
- 8a1dad8: Run optional digest-pinned PostgreSQL and Redis resources before production application bootstrap, inject typed connections into kernel-scoped Croco providers, and retain structured lifecycle, migration, isolation, and cleanup evidence.

  Test kernels now reject rollback-mode evidence for commit-semantic obligations such as after-commit hooks and transactional outbox behavior.

  The generated Problem registry now includes the typed test-resource lifecycle and fidelity diagnostics.

- abb5e10: Publish a runner-neutral `croco.test-evidence/v1` contract, JSON schema, Vitest and Playwright reporters, fidelity validation, flaky-attempt preservation, redaction, and deterministic JSON/Markdown bundles with explicit missing-artifact failures.
- cadc8b7: Provide reusable usage-billing provider conformance coverage for duplicate delivery, bounded partial batches, failure classification, meter state, unavailable capabilities, and opt-in real-provider smoke checks.
- 370ee55: Use Zod 4.6.6 for route and operation contracts, schema inspection, OpenAPI/RPC generation, contract testing and generated apps. Zod 3 schemas are rejected. This changes public schema types, coerced input types and integer bounds; follow docs/zod-support.md and regenerate application contracts before adopting new baselines.

### Patch Changes

- edd8297: Resolve missing-key and repeated deletes in InMemoryStorageProvider and Cloudflare Images, matching R2 and Cloudinary. Storage provider conformance now checks both deletion paths, with the Cloudflare mock returning 404 for missing images.

  Publish the diagnostic registry with the updated Cloudflare source locations.

- 38cba9c: - fix: enforce full strict contract spine
- b278729: - fix: block critical test tooling advisories
- 6795b4d: Allow retry templates, orchestrators, and decorated methods to stop before another attempt when their caller aborts, including while a backoff wait is pending. Custom backoff policies and injected sleepers must declare abort support; existing implementations should opt in after forwarding the signal, otherwise cancellation fails before callback invocation with `retry-core/backoff-cancellation-unsupported`.
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- 50c8c7d: Propagate caller cancellation through every asynchronous storage operation, reject pre-aborted calls before provider I/O, and preserve the original abort reason in a stable storage Problem.

  Storage provider conformance now verifies the shared pre-abort contract across adapters.

  Cloudinary server API calls can use a separate validated `apiBaseUrl`, while `uploadBaseUrl` remains scoped to upload intents so server credentials are never redirected to an existing upload proxy.

- c476ebe: Ended telemetry capture spans ignore later recording mutations and retain the first end time, matching the OpenTelemetry recording lifecycle while preserving parent context.
- 97aecb3: Changed-test enforcement requires a complete window of full-suite observations with executed tests and no skipped results. Suite markers and verification reports do not count as tests. Existing baselines retain their history and need a fresh observation window to enable enforcement.
- 8522b0c: Keep default package tests deterministic while exposing integration, published-package, and live-resource verification through explicit test lanes.
- be7408f: Expose fatal logging through the shared `ILogger` and `LOGGER_TOKEN` contract, including child loggers and Error context,
  while keeping generated bootstrap and built-in no-op loggers contract-complete.
- 9436336: Preserve dynamic callback receivers and arguments when binding testing telemetry contexts.
- b1fd65c: Count injected Problems once per occurrence across concurrent nested scenario boundaries while preserving repeated injections and ordered failure plans.
- f445c2d: Restore telemetry capture and async span context after OpenTelemetry global cleanup, while rejecting an external tracer provider on reinstall. Keep the generated Problem source location aligned with the telemetry helper.
- 1670346: Dispatch events through handler instances supplied by custom resolvers. Subscriptions without an instance and event testing harnesses continue to resolve handlers from the Croco container.
- 579eb69: Keep literal test titles intact in Vitest and Playwright replay commands, using native test-name/file selection and Playwright test IDs.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 9541bd0: Keep virtual time monotonic across concurrent advances and reject overlapping drains with a typed Problem.
- 67e0cbe: fix: resolve published package types before runtime conditions
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- f92404b: Replace Node-only storage bodies with `Uint8Array` and Web `ReadableStream` contracts, preserve provider-native streaming downloads, and expose Node stream conversion through a separate storage-core subpath.
- b4e8ae4: Contract fuzz failures for distinct routes retain separate replay artifacts even when their readable filenames would otherwise collide.

  Generated Problem diagnostics point to the current contract-testing source locations.

- 157089a: Remove package-local registry publish commands so releases can only write through the protected Changesets workflow.
- e1ac339: Provider packages can prove stable missing-credential diagnostics, zero live API calls, and secret redaction through one shared conformance contract linked to certification evidence.
- e90e7bc: Enforce deterministic compatibility snapshots for every published export subpath, including conditional code targets and manifest-only assets.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 185a67d: Allow TestClock to drain async scheduled callbacks that await sleeps on the same clock, preserving virtual-time ordering, callback failures, and the callback budget.

  Keep generated Problem registry source locations aligned with the runtime declarations.

- 92bd25f: Contract fuzzing reports unsupported automatic generation instead of hanging when a body schema accepts every JSON candidate, while retaining invalid cases from other input groups and caller-owned arbitraries.
- 1f4a2cf: Reject Problem responses whose body status differs from the HTTP status even when no status expectation is supplied.
- 5bbeba4: Keep the default request runtime flush pending until nested waitUntil tasks finish.
- eab516f: Reject storage keys containing `.` or `..` path segments before provider operations, including public URL generation and remote downloads.
- 64e8fbb: RPC test fetch rejects requests whose effective signal is already aborted before dispatching to the app, preserving the caller's abort reason and RequestInit signal overrides.
- 33d97b9: Keep failed Vitest and Playwright tests in evidence reports and include the runner's failure message when available.
- 7b5b17e: Report unfinished virtual clock callbacks in TestKernel leak checks and disposal.
- 4b20808: Generated SaaS apps now verify eight operational failure boundaries and retain deterministic JSON and Markdown recovery evidence for release gates.
- 8c141de: Lock reusable conformance helper entrypoints, case names, and evidence fields as an explicit public testing contract.
- be1e442: Preserve the owning object when invoking resource and bootstrap disposal methods in TestKernel.
- d22c8e3: Keep reporter evidence from separate test runs in independent namespaces, retain same-run collision checks, and let bundle inputs select one run without historical fragments.
- cbfc78d: Telemetry capture creates a valid root span when the selected parent span context is invalid, matching the OpenTelemetry SDK.
- 5da2a25: Honor the OpenTelemetry root span option in telemetry capture so root spans start a new trace without a parent, while ordinary spans inherit the selected parent context.
- f1ce7bd: Accept empty no-output success responses in contract fuzzing and runtime differential assertions, using the existing default 204 status while preserving declared statuses, output-schema validation and invalid-input rejection. Executors represent an absent response body as `undefined`; JSON `null` remains a body.
- 9d2c106: Preserve binary request bytes in TestKernel Lambda fidelity while retaining text and JSON event bodies and content headers.
- b2fd057: Reject leaked resources as successful test bundles, assurance satisfaction and reusable verification evidence while preserving assertion outcomes and leak IDs. Reject inconsistent resource status and leak lists.
- 221c284: Scope QStash task deduplication to the configured destination URL, task name and caller key with a bounded versioned digest. Different tasks no longer suppress each other's messages, while retries keep the same identity. Shared conformance verifies task/key isolation and stable retries.

  The new IDs do not deduplicate against the previous raw caller keys during upgrades or rollbacks. Receivers must preserve business idempotency across that transition and beyond QStash's deduplication window.

- ba7897c: Evidence bundles check attachments from every attempt alongside record attachments, so a summary report cannot hide a missing trace. Imported v1 records use the same aggregation and duplicate artifact paths produce one missing-artifact entry per record. Imported records are probed using their original artifact paths while returned evidence remains redacted.
- 7e88b45: Reject invalid signed URL expiry values consistently before provider-specific signing and preserve valid expiry values as seconds across every storage adapter.
- Updated dependencies [ff71685]
- Updated dependencies [5503326]
- Updated dependencies [8214d67]
- Updated dependencies [12e51a3]
- Updated dependencies [029130d]
- Updated dependencies [839c7d0]
- Updated dependencies [87471c8]
- Updated dependencies [8bc3ca5]
- Updated dependencies [a661a90]
- Updated dependencies [d9affdf]
- Updated dependencies [edd8297]
- Updated dependencies [a6e5d99]
- Updated dependencies [4d32e65]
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
- Updated dependencies [66c18a7]
- Updated dependencies [f74f7d9]
- Updated dependencies [0facb00]
- Updated dependencies [b28e05b]
- Updated dependencies [f339ef9]
- Updated dependencies [1a3f9cb]
- Updated dependencies [85634b8]
- Updated dependencies [2ac9119]
- Updated dependencies [5a7fe34]
- Updated dependencies [42e8d16]
- Updated dependencies [78f08f7]
- Updated dependencies [0645e1b]
- Updated dependencies [02eeb40]
- Updated dependencies [30379ca]
- Updated dependencies [a6d9468]
- Updated dependencies [dcf28f8]
- Updated dependencies [4b6e723]
- Updated dependencies [a08f36c]
- Updated dependencies [3783f28]
- Updated dependencies [6eb402f]
- Updated dependencies [47dbd57]
- Updated dependencies [a4d7e85]
- Updated dependencies [47495f9]
- Updated dependencies [4ca14ab]
- Updated dependencies [38cba9c]
- Updated dependencies [f3709a6]
- Updated dependencies [98001e1]
- Updated dependencies [b278729]
- Updated dependencies [7008727]
- Updated dependencies [d53e75a]
- Updated dependencies [bebc2f6]
- Updated dependencies [6795b4d]
- Updated dependencies [d262273]
- Updated dependencies [7390b1b]
- Updated dependencies [28bd12e]
- Updated dependencies [8bb215f]
- Updated dependencies [baa5b35]
- Updated dependencies [fe51253]
- Updated dependencies [100c22e]
- Updated dependencies [6983e47]
- Updated dependencies [c3de6cc]
- Updated dependencies [42c40e6]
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
- Updated dependencies [48af33e]
- Updated dependencies [f8806d7]
- Updated dependencies [c91a72b]
- Updated dependencies [30bad55]
- Updated dependencies [121b830]
- Updated dependencies [ba1c12d]
- Updated dependencies [0e658fc]
- Updated dependencies [cb36e68]
- Updated dependencies [34b6c3d]
- Updated dependencies [d29c25b]
- Updated dependencies [3b99ee8]
- Updated dependencies [98b1a17]
- Updated dependencies [f4e0a69]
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
- Updated dependencies [7d5be43]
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
- Updated dependencies [00bfe50]
- Updated dependencies [d9ab40a]
- Updated dependencies [1d12013]
- Updated dependencies [50c8c7d]
- Updated dependencies [dda0a50]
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
- Updated dependencies [b9c981a]
- Updated dependencies [2cc5438]
- Updated dependencies [fd05e42]
- Updated dependencies [0b5a8fa]
- Updated dependencies [c008825]
- Updated dependencies [98fcaed]
- Updated dependencies [f647df2]
- Updated dependencies [202fac0]
- Updated dependencies [d1a03e6]
- Updated dependencies [3342494]
- Updated dependencies [77794c4]
- Updated dependencies [1ddca3b]
- Updated dependencies [d99ede2]
- Updated dependencies [34114fd]
- Updated dependencies [6a6a765]
- Updated dependencies [50db523]
- Updated dependencies [5fc43c0]
- Updated dependencies [13f74d8]
- Updated dependencies [d2e17ce]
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
- Updated dependencies [e7e4f1c]
- Updated dependencies [500c048]
- Updated dependencies [c9c1c1d]
- Updated dependencies [543eda3]
- Updated dependencies [09c48b3]
- Updated dependencies [6489abb]
- Updated dependencies [c1651c6]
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
- Updated dependencies [1b39af2]
- Updated dependencies [c74e71d]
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
- Updated dependencies [f11142a]
- Updated dependencies [bef753f]
- Updated dependencies [04ea69c]
- Updated dependencies [558c255]
- Updated dependencies [96b6b80]
- Updated dependencies [523ed8a]
- Updated dependencies [ad3f0e8]
- Updated dependencies [ab4453f]
- Updated dependencies [dd330ef]
- Updated dependencies [8522b0c]
- Updated dependencies [be7408f]
- Updated dependencies [969d87e]
- Updated dependencies [6fa6843]
- Updated dependencies [b875cea]
- Updated dependencies [6069742]
- Updated dependencies [7d9c92b]
- Updated dependencies [148a35f]
- Updated dependencies [210015b]
- Updated dependencies [582b311]
- Updated dependencies [06b597e]
- Updated dependencies [0f13699]
- Updated dependencies [2dc0e85]
- Updated dependencies [16cc286]
- Updated dependencies [c64b83f]
- Updated dependencies [de9912a]
- Updated dependencies [1255323]
- Updated dependencies [1d0b204]
- Updated dependencies [bc338cc]
- Updated dependencies [734c41b]
- Updated dependencies [4d3b429]
- Updated dependencies [f445c2d]
- Updated dependencies [f2b05cf]
- Updated dependencies [2724540]
- Updated dependencies [5ba3e63]
- Updated dependencies [1216b88]
- Updated dependencies [0d662c6]
- Updated dependencies [a513c78]
- Updated dependencies [b91d384]
- Updated dependencies [ba6ba75]
- Updated dependencies [616f69e]
- Updated dependencies [1581edc]
- Updated dependencies [da23725]
- Updated dependencies [db1f8ba]
- Updated dependencies [05c9c45]
- Updated dependencies [a4eacbf]
- Updated dependencies [76be188]
- Updated dependencies [a5c0343]
- Updated dependencies [f2cf3a7]
- Updated dependencies [fd6ba57]
- Updated dependencies [1670346]
- Updated dependencies [80ddb00]
- Updated dependencies [2bcfa27]
- Updated dependencies [1989ed4]
- Updated dependencies [2cd1d14]
- Updated dependencies [d52f81f]
- Updated dependencies [849f645]
- Updated dependencies [b228e78]
- Updated dependencies [eed5e70]
- Updated dependencies [10f3601]
- Updated dependencies [bf62995]
- Updated dependencies [5dac3cc]
- Updated dependencies [3bb5093]
- Updated dependencies [0523039]
- Updated dependencies [a7b2d59]
- Updated dependencies [6f8080b]
- Updated dependencies [1f3aeb7]
- Updated dependencies [e039e2d]
- Updated dependencies [a90659b]
- Updated dependencies [976a916]
- Updated dependencies [c30879a]
- Updated dependencies [26bcc38]
- Updated dependencies [241593c]
- Updated dependencies [cfdc20a]
- Updated dependencies [0b5e89b]
- Updated dependencies [afb8544]
- Updated dependencies [e03bd40]
- Updated dependencies [e5aee59]
- Updated dependencies [7caa3ea]
- Updated dependencies [54f61ee]
- Updated dependencies [3e29376]
- Updated dependencies [1786455]
- Updated dependencies [68eb95a]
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
- Updated dependencies [0ee816f]
- Updated dependencies [67e0cbe]
- Updated dependencies [163b65c]
- Updated dependencies [e3bb85e]
- Updated dependencies [6a60235]
- Updated dependencies [8b9fa1b]
- Updated dependencies [849b007]
- Updated dependencies [fb10b5f]
- Updated dependencies [bdf13e1]
- Updated dependencies [4a15ff9]
- Updated dependencies [9dc4d5b]
- Updated dependencies [a7df589]
- Updated dependencies [bedf9f6]
- Updated dependencies [71ea304]
- Updated dependencies [12c94dc]
- Updated dependencies [dbd8b0d]
- Updated dependencies [ae26c9d]
- Updated dependencies [3c602fc]
- Updated dependencies [8c2b316]
- Updated dependencies [d975ce5]
- Updated dependencies [986ce2d]
- Updated dependencies [8630cf3]
- Updated dependencies [b175b28]
- Updated dependencies [31636bb]
- Updated dependencies [edeef70]
- Updated dependencies [7721747]
- Updated dependencies [fcb2c3c]
- Updated dependencies [f92404b]
- Updated dependencies [44fb02d]
- Updated dependencies [6d87935]
- Updated dependencies [b4e8ae4]
- Updated dependencies [1c843a5]
- Updated dependencies [c1dc054]
- Updated dependencies [a7179f2]
- Updated dependencies [45882f1]
- Updated dependencies [a8d733b]
- Updated dependencies [425f20a]
- Updated dependencies [2a6e12c]
- Updated dependencies [21c0e1c]
- Updated dependencies [370ee55]
- Updated dependencies [f0c328e]
- Updated dependencies [6bac6de]
- Updated dependencies [c631b69]
- Updated dependencies [b94097f]
- Updated dependencies [20cb828]
- Updated dependencies [796290f]
- Updated dependencies [eb2a238]
- Updated dependencies [c5a4e6d]
- Updated dependencies [efb33f9]
- Updated dependencies [4b1f8e0]
- Updated dependencies [1d935c2]
- Updated dependencies [157089a]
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
- Updated dependencies [913a115]
- Updated dependencies [16ff048]
- Updated dependencies [4c2a077]
- Updated dependencies [8147656]
- Updated dependencies [0729c1d]
- Updated dependencies [8030154]
- Updated dependencies [061d4bc]
- Updated dependencies [185a67d]
- Updated dependencies [c37617d]
- Updated dependencies [fa3d91d]
- Updated dependencies [657d8fc]
- Updated dependencies [3f99747]
- Updated dependencies [5b4c15e]
- Updated dependencies [1aa8b0e]
- Updated dependencies [5e1c956]
- Updated dependencies [6aaafc8]
- Updated dependencies [8da7f5e]
- Updated dependencies [e01478b]
- Updated dependencies [b2edc40]
- Updated dependencies [badfb5c]
- Updated dependencies [40d2f06]
- Updated dependencies [b8ce34d]
- Updated dependencies [95bdfb0]
- Updated dependencies [aa14cc5]
- Updated dependencies [464af89]
- Updated dependencies [bcc2712]
- Updated dependencies [a2353be]
- Updated dependencies [1910ff9]
- Updated dependencies [97ebbe0]
- Updated dependencies [60fa4a2]
- Updated dependencies [affa795]
- Updated dependencies [6230b8a]
- Updated dependencies [f559043]
- Updated dependencies [c18f79a]
- Updated dependencies [bd3bf6f]
- Updated dependencies [5584cd6]
- Updated dependencies [c4bea72]
- Updated dependencies [94d461c]
- Updated dependencies [4f66c5d]
- Updated dependencies [22dbe9c]
- Updated dependencies [223bbb3]
- Updated dependencies [72fbcd0]
- Updated dependencies [f2798d2]
- Updated dependencies [8208211]
- Updated dependencies [dfea286]
- Updated dependencies [d731f37]
- Updated dependencies [fb810a9]
- Updated dependencies [b38bee1]
- Updated dependencies [c7299d2]
- Updated dependencies [0530556]
- Updated dependencies [350833d]
- Updated dependencies [63ee9fc]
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
- Updated dependencies [f5503fd]
- Updated dependencies [54f9a57]
- Updated dependencies [eab516f]
- Updated dependencies [f2094bc]
- Updated dependencies [e4bfcb2]
- Updated dependencies [c57ba6e]
- Updated dependencies [e9db5a8]
- Updated dependencies [4505d13]
- Updated dependencies [c5eee6e]
- Updated dependencies [f24f196]
- Updated dependencies [cc8106d]
- Updated dependencies [4643f60]
- Updated dependencies [90133b3]
- Updated dependencies [880cd00]
- Updated dependencies [f766166]
- Updated dependencies [7d177a1]
- Updated dependencies [ce1a95b]
- Updated dependencies [a2760e3]
- Updated dependencies [afd50b0]
- Updated dependencies [10fc7b4]
- Updated dependencies [753b3cd]
- Updated dependencies [f17460a]
- Updated dependencies [d1d35ee]
- Updated dependencies [e97f694]
- Updated dependencies [ab51ace]
- Updated dependencies [593c1ef]
- Updated dependencies [dc652ab]
- Updated dependencies [a846f7e]
- Updated dependencies [1e313a1]
- Updated dependencies [26fb699]
- Updated dependencies [5575357]
- Updated dependencies [524f00c]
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
- Updated dependencies [e6cb099]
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
- Updated dependencies [115ed96]
- Updated dependencies [952f2f0]
- Updated dependencies [1b8b1d6]
- Updated dependencies [cd5fffd]
- Updated dependencies [a8bc534]
- Updated dependencies [63a4f8a]
- Updated dependencies [5c7c332]
- Updated dependencies [1a209ad]
- Updated dependencies [d1198c2]
- Updated dependencies [2742cbc]
- Updated dependencies [555d5fe]
- Updated dependencies [95cedd9]
- Updated dependencies [1d5ed40]
- Updated dependencies [3468857]
- Updated dependencies [13c98eb]
- Updated dependencies [03b19a1]
- Updated dependencies [847ecbf]
- Updated dependencies [d1f7857]
- Updated dependencies [80d86ff]
- Updated dependencies [bd95a2c]
- Updated dependencies [422326b]
- Updated dependencies [6f3c5b4]
- Updated dependencies [9163f70]
- Updated dependencies [37b79ce]
- Updated dependencies [09aeaac]
- Updated dependencies [5e57440]
- Updated dependencies [9695546]
- Updated dependencies [4c5f2b6]
- Updated dependencies [aa1924d]
- Updated dependencies [fd018ed]
- Updated dependencies [01ed4e5]
- Updated dependencies [d49daac]
- Updated dependencies [81a3d25]
- Updated dependencies [fa8eea4]
- Updated dependencies [be64cc8]
- Updated dependencies [86f354b]
- Updated dependencies [ae4a089]
- Updated dependencies [ac94fc6]
- Updated dependencies [3a9e51d]
- Updated dependencies [0026f76]
- Updated dependencies [f22f68f]
- Updated dependencies [c5fb714]
- Updated dependencies [2c68e9c]
- Updated dependencies [7c7fbde]
- Updated dependencies [86eb935]
- Updated dependencies [fccf65b]
- Updated dependencies [65f3fdc]
- Updated dependencies [da7d9e0]
- Updated dependencies [dda0a50]
- Updated dependencies [0a8650a]
- Updated dependencies [0f85719]
- Updated dependencies [d0b77fd]
- Updated dependencies [84fa44f]
- Updated dependencies [2e2f874]
- Updated dependencies [a8d5455]
- Updated dependencies [3cca753]
- Updated dependencies [3bea8bb]
- Updated dependencies [e1b6e54]
- Updated dependencies [4fe1d1e]
- Updated dependencies [28c3ab5]
- Updated dependencies [5140811]
- Updated dependencies [df1124c]
- Updated dependencies [6107afa]
- Updated dependencies [da4175c]
- Updated dependencies [7667e26]
- Updated dependencies [b2eef05]
- Updated dependencies [80f4ce9]
- Updated dependencies [0197196]
- Updated dependencies [5d9a8df]
- Updated dependencies [95be142]
- Updated dependencies [f9193be]
- Updated dependencies [6d6863f]
- Updated dependencies [28438b6]
- Updated dependencies [aa19802]
- Updated dependencies [2f21a14]
- Updated dependencies [dd4c235]
- Updated dependencies [e36d9f3]
- Updated dependencies [a7bf96e]
- Updated dependencies [e1566db]
- Updated dependencies [6754896]
- Updated dependencies [dc6c9bc]
- Updated dependencies [60270d5]
- Updated dependencies [c1ffad6]
- Updated dependencies [97ba64a]
- Updated dependencies [d0ac805]
- Updated dependencies [6542499]
- Updated dependencies [df77c86]
- Updated dependencies [c37fe7c]
- Updated dependencies [d808f9d]
- Updated dependencies [ff35df4]
- Updated dependencies [3e2e6f7]
- Updated dependencies [ea4d1d1]
- Updated dependencies [51d2d51]
- Updated dependencies [7b1505b]
- Updated dependencies [b0eb7c7]
- Updated dependencies [8c1acbd]
- Updated dependencies [aefe86a]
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
- Updated dependencies [5f9bddc]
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
- Updated dependencies [739926e]
- Updated dependencies [b65ed66]
- Updated dependencies [76e734f]
- Updated dependencies [7e88b45]
- Updated dependencies [5d93fd4]
- Updated dependencies [9123362]
- Updated dependencies [7653376]
- Updated dependencies [70fd27f]
- Updated dependencies [8e19e13]
- Updated dependencies [6d10475]
- Updated dependencies [4daea01]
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
  - @croco/openapi-spec@0.2.0
  - @croco/problems-core@1.0.0
  - @croco/transports-http@0.1.0
  - @croco/storage-core@1.0.0
  - @croco/protocols-core@0.2.0
  - @croco/framework-routes@0.0.5
  - @croco/diagnostics-core@0.1.0
  - @croco/events-core@0.1.0
  - @croco/billing-core@1.0.0
  - @croco/ratelimit-core@0.1.0
  - @croco/framework-context@0.1.0
  - @croco/telemetry-api@0.1.1
  - @croco/auth-core@0.1.0
  - @croco/events-inmemory@0.1.0
  - @croco/framework-logger@0.0.5

## 0.0.1

### Patch Changes

- 6769a7f: - fix: enforce core coverage spine baseline
- ca4c15a: - Expose shared auth provider conformance coverage with readiness diagnostics for Better Auth and Clerk adapters.
- 5403360: HTTP apps now expose a DI bootstrap validation policy that fails fast by default, with explicit warn/off migration modes for legacy unregistered providers.
- 6e165ab: Expose a shared Drizzle provider conformance suite and record initial metering and execution provider evidence for schema, transaction, tenant, and deterministic error gates.
- 513188f: Drizzle-backed SaaS adapters now publish shared conformance evidence and redacted readiness diagnostics before beta maturity.
- f8842d3: - Generated SaaS and AI SaaS apps now include failure drill smoke scripts backed by deterministic `@croco/testing` scenarios for Problem, recovery, telemetry, and audit evidence.
- 15482d7: LLM usage governance now has provider conformance coverage, versioned pricing registries, quota enforcement, and generated SaaS smoke evidence.
- 0ee7f3e: Provide the first-party OpenAI LLM provider with mocked conformance coverage, deterministic Problem normalization, telemetry events, metering-compatible usage mapping, env-gated live smoke verification, and abort-aware LLM provider conformance.
- 9fb9db9: Add billing provider conformance coverage, Polar readiness diagnostics, and stable Polar gateway failure Problems.
- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.
- 0352ccb: Add provider conformance matrix profiles for required and optional adapter capabilities.
- f27c1dd: Storage providers now share a conformance suite that verifies object lifecycle, metadata, key validation, and URL behavior.
- 14bd9f8: - Runtime capability manifests can now be emitted and compared for Node, Lambda, and Cloudflare Workers with deterministic `RuntimeCapabilityManifest v1` output.
  - Unsupported runtime capability use now carries the stable `CROCO_RUNTIME_CAPABILITY_001` diagnostic context.
  - Generated apps now write `croco-runtime-capability.manifest.json`, and doctor/smoke checks validate the manifest for supported runtime targets.
- 0618b12: Runtime capability support now includes explicit filesystem, Node API, and request lifecycle flags for Node, Lambda, and Cloudflare Workers request contexts.
- ac9118b: Add a first-class Croco application testing harness with HTTP, event dispatch, request context, transaction, and telemetry helpers, and generate an API sample test that uses it.
- 817218a: All Upstash Redis and QStash adapters now run reusable conformance coverage with redacted provider Problems and no-credential default test paths.
- Updated dependencies [4d8f094]
- Updated dependencies [6769a7f]
- Updated dependencies [d281518]
- Updated dependencies [2ceb6c4]
- Updated dependencies [51b0f14]
- Updated dependencies [a77425f]
- Updated dependencies [8b28607]
- Updated dependencies [2a9d5b0]
- Updated dependencies [2631037]
- Updated dependencies [529c7fd]
- Updated dependencies [6148ed3]
- Updated dependencies [779fa6f]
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
- Updated dependencies [4e39dc6]
- Updated dependencies [a61dcd4]
- Updated dependencies [9d6ef7c]
- Updated dependencies [0b49816]
- Updated dependencies [da861c8]
- Updated dependencies [e108899]
- Updated dependencies [c0c7215]
- Updated dependencies [42bc50e]
- Updated dependencies [9f7e769]
- Updated dependencies [15482d7]
- Updated dependencies [6ab7784]
- Updated dependencies [000e999]
- Updated dependencies [2977874]
- Updated dependencies [9ae8ab8]
- Updated dependencies [8a85c6a]
- Updated dependencies [9556d22]
- Updated dependencies [f40eb63]
- Updated dependencies [a61dcd4]
- Updated dependencies [4c7fcd9]
- Updated dependencies [1dc1607]
- Updated dependencies [8c5b00c]
- Updated dependencies [48ce207]
- Updated dependencies [6c26eb4]
- Updated dependencies [f8842d3]
- Updated dependencies [b6449cc]
- Updated dependencies [9a2040b]
- Updated dependencies [d707a0c]
- Updated dependencies [58b689a]
- Updated dependencies [eeebc70]
- Updated dependencies [cac7e99]
- Updated dependencies [aacdad6]
- Updated dependencies [9c2ac20]
- Updated dependencies [de7610e]
- Updated dependencies [14bd9f8]
- Updated dependencies [0618b12]
- Updated dependencies [41ee87a]
- Updated dependencies [c54e7b5]
- Updated dependencies [a3458cc]
- Updated dependencies [d1552a5]
- Updated dependencies [3ca4a69]
- Updated dependencies [0e7dd10]
- Updated dependencies [bb59160]
- Updated dependencies [ac9118b]
- Updated dependencies [7442f1c]
- Updated dependencies [bc5594d]
  - @croco/diagnostics-core@0.0.4
  - @croco/transports-http@0.0.4
  - @croco/openapi-spec@0.1.0
  - @croco/storage-core@0.0.4
  - @croco/events-core@0.0.4
  - @croco/framework-context@0.0.4
  - @croco/events-inmemory@0.0.4
  - @croco/telemetry-api@0.1.0
  - @croco/llm-core@0.0.4
  - @croco/problems-core@0.0.4
  - @croco/auth-core@0.0.4
  - @croco/billing-core@0.0.4
  - @croco/framework-logger@0.0.4
  - @croco/ratelimit-core@0.0.4

## 0.0.0

Initial package placeholder. Published versions are managed by Changesets.
