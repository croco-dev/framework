# @croco/esbuild-plugin

## 0.1.0

### Minor Changes

- 3342494: Discover Croco components by TypeScript symbol identity and generate deterministic application-scoped factories, dependency manifests, and lifecycle-aware runtime graphs during server builds.

  `@Component`, `@Inject`, REST controllers, and GraphQL resolvers remain the authoring surface, but their imports no longer register services in a process-global container. Applications using custom builds must enable `crocoPlugin()` or pass a generated graph to `ApplicationRuntime`. TypeDI-specific identifiers, runtime fallback, and package dependencies are removed; dynamically computed injection tokens must migrate to concrete class types, statically referenced Croco tokens, or explicit module/plugin factories.

  Business services now receive optional collaborators and loggers through constructors or function options instead of process-global container lookups. Provider inheritance is rejected by the first compiler schema; declare injected constructors and properties directly on the decorated provider. Static `di.bindings` selects token implementations, while `di.modules` defines provider ownership and import/export visibility before generated code is emitted.

  `@Auditable` now requires a receiver dependency selector and `AuditInterceptor` receives its logger through its constructor. `@BatchLoad` requires a receiver factory selector, and `@BlockDuringImpersonation` requires a receiver configuration selector. Inject these collaborators into the owning instance and pass an accessor to the decorator; process-global lookup and missing-provider fallback are no longer supported. `registerBatchLoaderFactory()` is removed; construct or inject `BatchLoaderFactory` into the repository instead.

  RLS adapters with `debug: true` now require an explicitly supplied logger; they no longer resolve one from the process-global container.

  `@Metered` accepts an explicit logger option instead of resolving one globally. Without a reporter, local metering failures propagate rather than being silently ignored; billing-required failures remain fail-closed.

  PostHog configuration is now validated with `createPostHogConfig()` and passed to an application-owned provider; `registerPostHogConfig()` no longer writes to a process-global container.

  Transaction managers are now held by an application-owned `TxManagerRegistry` instance, and `@Transactional` receives a manager selector for its service instance. `EventPublisher` receives its transaction context explicitly for after-commit publication; neither path resolves a process-global transaction service.

  Event subscriptions resolve class handlers through an explicitly supplied resolver; a subscription may also provide its handler directly. In-memory event buses, task runners, and QStash trigger handlers no longer read handlers or loggers from a process-global container. Supply the resolver and other collaborators at the application boundary; missing required class resolution now fails explicitly.

### Patch Changes

- ec0a465: Generate clients, schemas, contract graphs and manifests in a stable ordinal order regardless of the execution locale.
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- 2737eaa: Keep published runtime peer compatibility on the dependency versions Croco verifies, and reject unbounded future dependency trains.
- b3c018b: Emit valid registry imports for TSX components by deriving decorated export
  symbol names from scanner output instead of the file basename, and normalize
  both `.ts` and `.tsx` module suffixes in generated import paths.
- b231c37: Treat omitted esbuild platform as browser so default browser builds skip server DI graph generation and runtime binding requirements.
- eca7a6f: Generate NodeNext DI graph imports with their emitted JavaScript extensions while retaining extensionless TypeScript source imports for existing bundlers. Validate the graph using the consumer's module settings so NodeNext ESM applications can include generated graphs in normal project typechecks without breaking source bundler builds.
- b9b1274: Resolve static namespace imports in DI tokens to the same providers and bindings as named imports. Generated graphs no longer embed workspace paths in these token IDs.
- babdb4b: Fail DI generation when TypeScript cannot parse the selected configuration, resolve its inheritance, or read its compiler options. The build error includes the TypeScript diagnostic code and configuration location.
- 2ee02cb: Mark intentionally unawaited promises in transaction abort tracking and page experience flushing, and name the
  discarded bindings in generated DI manifests. Runtime behavior is unchanged.
- 8b95827: Compile GraphQL resolvers with object type class references while preserving their generated DI scope and GraphQL binding.
- d44392d: Resolve scanned DI providers imported through TypeScript path aliases to the same provider tokens used by relative imports.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 26266f3: Compile decorated providers exposed through named export declarations and aliases using their public runtime export names, including generated dependency references. Continue rejecting default-only, private, and type-only provider exports.
- 67e0cbe: fix: resolve published package types before runtime conditions
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- 157089a: Remove package-local registry publish commands so releases can only write through the protected Changesets workflow.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 9b69e98: DI consumer validation uses built published artifacts with explicit development dependencies,
  preserving TypeScript diagnostics and existing test time limits.
- 0729c1d: Next.js-hosted tRPC development regenerates the compiled DI graph after service and configuration edits, rejects invalid or stale graphs, and disposes replaced application scopes after active callbacks finish.

  The Problem registry includes `CROCO_DI_DEVELOPMENT_UNAVAILABLE` for failed or stale development graphs.

- e6172a0: Malformed DI package descriptor dependencies and provider options fail with stable compiler diagnostics pointing to the invalid descriptor field before generated artifacts are written.
- 6d1c3d8: Reject legacy plan version references that disagree with the expected plan ID in the base and Drizzle entitlement registries. Matching references and lookups without an expected plan retain the existing legacy fallback.

  DI consumer import checks use built public runtime declarations while preserving consumer diagnostics and JavaScript/JSX emission checks.

- e52c5bb: Preserve callback arguments when local bindings shadow imported application runtime factories during server builds.
- 4b636e2: Reject unsupported generateRegistry configuration with an explicit migration diagnostic instead of silently ignoring it. Use di.enabled and di.outFile for generated application graphs, including output next to component sources.
- 68ee98a: Report a source diagnostic when a scanned provider declares constructor overloads so the generated graph cannot omit its constructor injections.
- 5c60aa3: Split slow DI compiler contract tests so each test stays within its measured compile budget. No compiler or shipped API changes.
- 6287dea: Preserve protocol provider roles regardless of Component decorator order and reject conflicting protocol stereotypes during DI compilation.
- 7b0afc7: Preserve TSX parsing when the Croco plugin injects metadata or component imports into JSX entry points.
- a75563f: Require TypeScript 6 consumers while preserving Croco 1.x legacy decorator metadata and generated application
  compiler settings.
- 3925d08: Rebuild the DI graph when the selected TypeScript configuration or an inherited configuration changes. Watch mode also recovers when a missing inherited configuration is created.
- 2c5dbab: Run Cloudflare Cron declarations through native scheduled callbacks with application-owned DI and common task execution semantics. Generated Workers validate UTC schedules and refuse stale Wrangler output before deployment.
  Collect metadata in local workerd for Worker-only imports, validate named-environment schedules, preserve CRLF ownership blocks, and bind execution recovery to its original provider and method.

## 0.0.4

### Patch Changes

- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.

## 0.0.3

### Patch Changes

- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
