# @croco/preset-cloudflare

Cloudflare Workers host and build-target compatibility facade.

`@croco/preset-cloudflare` is host-primary: it binds an application to the Workers
`fetch(request, env, ctx)` lifecycle and creates the corresponding runtime context. It also exposes
a Workers build target for compatibility with existing `preset-*` configuration. HTTP protocol
execution remains separate.

## Public API

- `createCloudflareWorkersHost` - creates the canonical Workers fetch host.
- `createCloudflareBuildTarget` - creates the Workers build target.
- `CloudflareBuildTargetOptions` - canonical build-target options.
- `createWorkerFetchHandler` - deprecated compatibility adapter with the legacy runtime-context shape.
- `createCloudflarePreset` - deprecated compatibility alias for `createCloudflareBuildTarget`.
- `CloudflarePresetOptions` - deprecated compatibility alias for `CloudflareBuildTargetOptions`.
- `createRawHonoWorkerFetchHandler` - explicit compatibility path for raw Hono forwarding.
- Worker fetch and runtime context types.

## Usage

```typescript
import { createCloudflareBuildTarget } from "@croco/preset-cloudflare";

export default createCloudflareBuildTarget({
  entry: "./src/fetch.ts",
});
```

Runtime composition is independent of the build target:

```typescript
import { createApplicationRuntime } from "@croco/framework-module";
import { createCloudflareWorkersHost } from "@croco/preset-cloudflare";
import { createApp } from "@croco/transports-http";

const runtime = createApplicationRuntime();
await runtime.initialize();

const app = runtime.run(() => createApp({ controllers: [] }));
const fetch = runtime.bindHostCallback(createCloudflareWorkersHost(app));

export default { fetch };
```

For a raw Hono application, select Hono argument forwarding explicitly:

```typescript
const fetch = createCloudflareWorkersHost(honoApp, { mode: "raw-hono" });
export default { fetch };
```

Raw mode forwards `request`, `env`, and `ctx` directly, preserving `c.env` bindings and
`c.executionCtx.waitUntil()`. Croco routes mounted in the Hono application infer the
`cloudflare-workers` runtime from the execution context. The default mode accepts a Croco
application's `fetch(request, runtimeContext, options)` contract; it must not receive a raw
Hono dispatcher. The deprecated `createWorkerFetchHandler` also supports `{ mode: "raw-hono" }`,
and `createRawHonoWorkerFetchHandler(honoApp)` selects that forwarding path directly.

The preset facade owns the Workers lifecycle, `@croco/transports-http` owns HTTP execution, and
`createCloudflareBuildTarget()` only describes the deployable artifact.

## Verification

```bash
pnpm --filter @croco/preset-cloudflare test
pnpm --filter @croco/preset-cloudflare typecheck
```

## Native Worker application bindings

`cloudflareWorkersHost(env)` from `@croco/preset-cloudflare/application` installs `CLOUDFLARE_ENV_TOKEN` in an application-owned
module. Compose it with `defineCrocoApplication`, initialize `createApplicationRuntime`,
and bind callbacks with that runtime before calling `createCloudflareWorkersHost`.
Create one runtime for each native env identity; never copy secrets into `process.env`.
The plugin is alpha and provides only `runtime.host`. It selects no SaaS providers and
does not certify auth, persistence, billing, metering, storage, tasks, telemetry or webhooks.
Native Workers execution still requires `nodejs_compat` for framework AsyncLocalStorage.

The application subpath also exports `createCloudflareWorkersHost`. Its ESM module
can be loaded by the generated CommonJS tooling on Node.js 24. The existing fetch
entrypoint keeps its independent dependency boundary.

## Native scheduled callbacks

`@croco/preset-cloudflare/scheduled` exports `compileCloudflareCrons`,
`normalizeCloudflareCron` and `createCloudflareScheduledHandler`. The compiler selects
`@Cron` methods only from the application's generated DI graph and emits deterministic
provider/method bindings plus deduplicated schedules. The handler verifies this manifest
against the current graph before accepting invocations.

The `saas-cloudflare` scaffold supplies a separate `src/worker` scan root, the native
`scheduled(event, env, ctx)` entry and `worker:crons:write` / `worker:crons:check` commands.
Add a Worker-compatible `@Component` service under that root and annotate its method with
`@Cron`. No second service, dependency or handler list is required. Inject
`CLOUDFLARE_ENV_TOKEN` for native bindings. Select an application-owned `ExecutionManager`
in `workerScheduling.ts` before enabling a schedule; the scaffold supplies no default store.

The generated Worker API package is ESM. Keep services, codegen and the ESM-only scheduled
entrypoint on that module boundary: mixing CommonJS and ESM copies of the metadata registry
cannot discover the same decorators. The separate Worker build configuration scans only its
native services and preserves the `dist/worker.mjs` artifact. Node/Lambda generation is unchanged.

`worker:crons:write` updates the reviewed `worker-crons.manifest.json` and the owned
Wrangler `[triggers].crons` block. The check rebuilds DI/runtime artifacts and fails when
the declaration or Wrangler output is stale. Build, development and smoke run this check;
they never adopt changed schedules automatically. Runtime imports start no scheduler.

The supported syntax is five-field UTC cron with wildcards, lists, ascending ranges and
positive steps, including named months and weekdays. It follows Cloudflare's native weekday
numbering, **1=Sunday through 7=Saturday**; use names when migrating from another dialect.
Non-UTC timezones, seconds fields, `L`, `W`, `#`, `?`, duplicate/blank binding names and
static/symbol methods fail with `CLOUDFLARE_CRON_UNSUPPORTED` before deployment. Disabled Cron
methods are omitted. See the [Cloudflare Cron contract](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

A Cron method receives `{ cron, scheduledTime }` and the common `TaskExecutionContext`.
The adapter binds the callback to its `ApplicationRuntime`, forwards completion to
`waitUntil`, and uses TaskRunner for identity, attempt fencing, exceptions and timeouts.
Repeated firings share identity by application id, binding id, cron and scheduled time.
Native dispatch checks the execution returned by the common manager's atomic admission
against the current provider and method before TaskRunner starts an attempt. This also
rejects redelivery to a reassigned target while preserving the original firing identity.
Independent applications need distinct stable ids or stores. Atomic durable identity and
attempt fencing remain the selected execution store's responsibility; local fixtures do not
prove distributed persistence or exactly-once effects.

The default timeout is 30 seconds. An optional `@Task` on the same method retains its
`maxAttempts`, retry classifier and timeout/recovery policy. Timeouts must be positive and
at most 15 minutes. Abort is cooperative and cannot undo external effects. Long work should
dispatch through the common task/workflow transport. Retryable failures follow TaskRunner's
existing retry state; terminal failures and indeterminate timeouts require its existing recovery
policy. There is no separate host retry loop or ledger.

The returned scheduled callback also exposes `retry(executionId)` and
`recoverTimeout(executionId, reason)`. Call these from an application-owned operator or
transport boundary after inspecting the execution; the native entry exposes no HTTP recovery
route. Both reuse the original Cron registry, task options and application DI scope, and reject
executions from another application namespace before changing recovery state. Timeout recovery
records the operator's reason through the common execution manager before retrying.
The execution also records its provider token and method name. Recovery rejects reassigned
Cron names or missing target evidence before mutating execution state, even within the same application.

The native scheduled adapter is Workers-only with `nodejs_compat`; Node and Lambda do not
gain a scheduler. Local workerd tests cover DI/env forwarding, repeated firings, exception and
timeout evidence, generated drift and the existing fetch path. Live Cloudflare deployment,
execution-store certification and full SaaS provider integration remain unverified.

## Worker OTLP traces

Add `cloudflareWorkersTelemetry({ endpoint, serviceName, samplingRatio, headers })`
from `@croco/preset-cloudflare/telemetry` to your Cloudflare application imports.
Initialize the runtime and use
`runtime.get(CLOUDFLARE_TELEMETRY_TOKEN).wrapFetch(handler)` around the native Worker
fetch callback. Keep Wrangler's `nodejs_compat` flag for async context. The plugin
uses the same OpenTelemetry instrumentation API as `@Trace` and `withSpan`.
Give spans static operation names. Use an HTTPS collector URL including the trace
path. A local receiver can use loopback HTTP.

Sampling defaults to 100% when enabled. A valid incoming `traceparent` is linked
to a new locally sampled request trace. Route and application spans stay in
that trace when the Croco HTTP transport extracts a remote context. Only spans
in that local trace are eligible for export. The plugin provides W3C Trace Context
propagation for downstream instrumentation when no propagator is configured.
The exporter sends only the numeric HTTP
response status attribute. It strips other attributes, events, exception messages,
incoming trace state, and incoming link flags. Collector credentials belong in the options or in a
Worker secret when using the generated SaaS profile.

The fetch callback returns its response while `waitUntil` keeps telemetry alive.
The exporter includes HTTP spans that finish when the response body closes within
three seconds of the handler returning. It drops pending spans at the
end of that window. Each request records at most 128 spans, including open
spans, and exports batches of at most 32 spans within a separate three-second
deadline. A transient transport failure or OTLP-retryable status can retry a
batch once using `Retry-After` when present or a randomized delay otherwise.
`getExportStats()` returns isolate-local totals for
exported and dropped spans, retries, and incomplete batches. These are best-effort
traces. Queue and scheduled callbacks have separate lifecycles.

The Worker test sends spans to an actual HTTP receiver from a local workerd
instance. Live Cloudflare deployment and collector authentication are separate
from that check.

## Native task queues

Import `cloudflareQueueTasks({ env, binding, tenantId })` from
`@croco/preset-cloudflare/queue` and select it in the application imports. It supplies
`TASK_DISPATCHER_TOKEN` from `@croco/tasks-core`. Give each deployment an explicit
native Queue producer binding and a trusted tenant. Queue publishers are trusted by the
consumer. Authenticate and authorize a request before it can dispatch a task.

The dispatcher sends a versioned JSON envelope as a native text message. It rejects
non-empty task headers, delays outside 0–86,400 seconds and envelopes over 127,900
UTF-8 bytes, reserving space for [Cloudflare's message metadata](https://developers.cloudflare.com/queues/platform/limits/).
`execute()` returns the dispatch ID after the Queue confirms acceptance. The ID identifies
the dispatch and provides no execution outcome. An unconfirmed-acceptance Problem
includes the dispatch ID for diagnostic correlation and disables automatic retry.
Reconcile delivery before publishing again. For a deduplicated republish, confirm the
original execution record remains available in the same store. Reuse the original
application-supplied key and payload with the same application, queue, tenant, task and
idempotency policy. If the key or record is unavailable, establish non-acceptance or use
an independent effect deduplication mechanism before republishing.

Bind `createCloudflareQueueHandler` to the Worker's native `queue(batch, env, ctx)`
export with the owning runtime, exact queue name, stable application ID, tenant, explicit
TaskRegistry and a Worker-compatible durable ExecutionManager. The handler checks the native
callback environment against the one owned by the runtime's cloudflareWorkersHost plugin. Use a store that admits
idempotency keys atomically and fences attempts across isolates. The TaskRunner scopes
execution identity by application, queue, tenant, task and idempotency key. With no caller
key, a dispatch ID deduplicates redelivery of an accepted message in its own namespace.
The consumer checks the admitted execution's persisted Queue ownership before replaying
or starting it, even with an ExecutionManager shared by other transports.

Each message gets its own task context. Messages with distinct execution keys run
concurrently within a batch, while duplicate keys are handled in order within that
delivery. Set the Wrangler batch size to bound concurrency per invocation. The consumer
acknowledges a stored success, including a replay. Per-message diagnostics correlate each
valid dispatch ID with the stored execution ID when available, and label the delivery
processed, replayed or failed. Scope cleanup failures have a separate flag. Stored
successes remain eligible for acknowledgement. Poison messages are counted without
exposing their contents. Malformed, unknown, foreign-tenant and failed messages request
native retry independently. Configure a dead-letter queue and a bounded retry count in
Wrangler. The DLQ retains original messages, so restrict access and set retention for
their payloads. The adapter keeps internal TaskRunner errors off any parent delivery span.
Application instrumentation and the execution ledger have their own data access controls.

Set finite task timeouts below the Workers Queue wall-clock limit. Operators authorized
for the entire execution store can use `ExecutionManager.reconcileTimedOut()` to mark
expired attempts indeterminate. On a shared store, a queue-scoped operator must validate
the provider, application, queue, tenant and task of each record before changing it.
An interrupted task without a timeout can remain running after redelivery ends. Confirm
the invocation has stopped before marking the record indeterminate with
`ExecutionManager.timeout(executionId)`.

Inspect external effects before calling `TaskRunner.recoverTimeout(executionId, reason)`.
Use the deployment's task registry, Worker service resolver and tenant request scope.
If no attempts remain, recovery can record the operator decision and still refuse
another attempt. A replay requires a separate application decision. Queue redelivery
cannot restart terminal or indeterminate work.

This alpha path requires Workers with `nodejs_compat`. The workerd test runs native
publication, queue callbacks, partial retries and DLQ delivery with a fixture execution
store. Live Cloudflare deployment and distributed store guarantees require separate
verification. Cloudflare's transport is at least once, so task side effects need their own
idempotency when the execution store cannot commit them atomically.

- [Cloudflare Queues API](https://developers.cloudflare.com/queues/configuration/javascript-apis/)
- [Cloudflare retries and dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)
