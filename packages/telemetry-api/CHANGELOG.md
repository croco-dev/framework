# @croco/telemetry-api

## 0.1.1

### Patch Changes

- 38cba9c: - fix: enforce full strict contract spine
- b278729: - fix: block critical test tooling advisories
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- b9c981a: - fix: end async-iterable spans and record cleanup failures when iterator cancellation rejects
- 6a6a765: Generated RPC requests now propagate installed OpenTelemetry context without fabricating sampled
  trace headers, support an opt-in bridge-owned CLIENT span lifecycle, and isolate telemetry failures
  from business results. Existing fetch or HTTP instrumentation remains the default span owner and
  receives the selected parent context without a duplicate bridge span.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- c5a4e6d: Problem errors expose their stable code, category, and HTTP status as span attributes.
- 157089a: Remove package-local registry publish commands so releases can only write through the protected Changesets workflow.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 60fa4a2: Let repeated and concurrent traversals of a plain AsyncIterable returned by `@Trace` consume the full sequence independently. Each distinct source iterator gets its own span and is cleaned up at most once.
- 63a4f8a: OpenTelemetry runtime dependencies now use the patched Jaeger propagation train so malformed propagation headers cannot trigger the known denial-of-service path.
- 847ecbf: Align 1.0 spine package manifests with the checked source-root entrypoint policy and direct-dist exceptions.
- 7c7fbde: Expose asynchronous frontend telemetry sink completion and rejection to direct bridge callers.
- dc6c9bc: Preserve synchronous return values from @Trace methods and end their spans immediately. Promise results remain traced until settlement, and synchronous exceptions retain their identity and error recording.
- df77c86: Preserve stream and async generator APIs in @Trace return values. Thenable async iterables follow the Promise path, while plain async iterables keep iteration-scoped spans.
- 9123362: - fix: treat valid unsampled span contexts as valid

## 0.1.0

### Minor Changes

- 9d6ef7c: Generated frontend RPC clients can propagate browser correlation headers and emit provider-neutral request, Problem, external failure, cancel, retry, and mutation lifecycle telemetry events through a browser-safe telemetry bridge.

### Patch Changes

- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.

## 0.0.3

### Patch Changes

- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
