# Scheduled application services

Put Worker-compatible `@Component` classes here. Add `@Cron` to a string-named method;
the Worker compiler discovers it without a second handler/provider list.
The generated Worker API package uses ESM so decorated services, the generated graph and
the native Host read the same metadata module. Keep that module boundary when adding services.
Inject `CLOUDFLARE_ENV_TOKEN` from `@croco/preset-cloudflare/application` for native bindings.
The method receives `{ cron, scheduledTime }` and the common `TaskExecutionContext`.

Schedules use Cloudflare's five-field UTC syntax: numeric weekdays are **1=Sunday through
7=Saturday**. Named weekdays avoid ambiguity with other schedulers. The supported subset
is wildcards, lists, ranges and steps, with named months/weekdays; Quartz extensions are rejected.
Use `@Task({ timeout, maxAttempts, timeoutRetry })` on the same method to select common task
policy. The default timeout is 30 seconds; zero/unbounded or over-15-minute timeouts fail.
Long work belongs on a durable task/workflow transport, not inside a scheduled invocation.

Before enabling a Cron, implement `createWorkerExecutionManager` in `workerScheduling.ts`
using an explicitly selected Worker-compatible durable execution store. No in-memory store is
selected by this template. The shared store must implement atomic identity/attempt fencing.
Keep `applicationId` stable across replicas and different across independent applications.
Duplicate deliveries share identity by application, binding, Cron and scheduled time; this
does not guarantee exactly-once side effects. Failures and timeouts remain in the common
execution ledger. The callback returned by `createWorkerApplication` exposes
`scheduled.retry(executionId)` and `scheduled.recoverTimeout(executionId, reason)` using the same
application registry and DI scope. Invoke them from an application-owned operator boundary after
inspecting effects; no HTTP recovery route or automatic host retry loop is supplied.
Cooperative abort does not undo or forcibly stop an external effect.

Run `pnpm worker:crons:write` after changing declarations; review the manifest and
Wrangler `[triggers].crons` diff. Build, dev and smoke run `worker:crons:check` and refuse stale
output. Unsupported timezones/expressions and duplicate identities fail before deployment.
Metadata collection runs a local workerd instance through the existing Wrangler toolchain,
so services can statically import Worker modules such as `cloudflare:sockets`. It evaluates
modules and decorators without constructing providers or invoking Cron methods. Keep import-time
code free of resource access and side effects. No application bindings or secrets are attached.
Named Wrangler environments inherit the compiled schedules unless they declare the same Cron list;
divergent environment overrides fail both write and check. LF and CRLF ownership blocks are supported.
Recovery also requires the persisted provider and method identity to match the current binding;
reassigning a Cron name or missing identity evidence is rejected before recovery changes state.
Native redelivery also validates the target returned by common atomic execution admission;
the original target can still resume retrying attempts under the shared task policy.
The scaffold remains bootstrap-only for SaaS capabilities. Local scheduled execution does
not certify a live Cloudflare deployment or a persistence provider.

## Run tasks through Cloudflare Queues

The generated `task_queue` Wrangler environment declares the `CROCO_TASK_QUEUE`
producer, consumer, bounded retries and a dead-letter queue. The generated provider profile
declares the binding contract that Worker code generation checks against Wrangler. Set
`CROCO_TASK_QUEUE_TENANT` to the deployment's trusted tenant. Keep
`CROCO_TASK_QUEUE_NAME` and both queue declarations in sync when renaming the queue.

1. Select a durable Worker-compatible `ExecutionManager` in `workerScheduling.ts`.
2. Add `@Component()` services with `@Task({ name: "your-task" })` methods in `src/worker`.
   The generated Worker graph supplies the application's queue task registry. Use a separate
   method for queue work when a Cron method already carries a task policy decorator.
3. From `apps/api-server`, run `pnpm di:generate` and then
   `pnpm exec wrangler dev --env task_queue`. Trusted application code can resolve
   `TASK_DISPATCHER_TOKEN` with `@InjectOptional`. The same generated services can
   load with the default configuration, where this capability is absent. Handle an
   absent dispatcher explicitly. In the Queue environment, call `execute` with the task
   name, payload and a stable idempotency key.

Create the two Cloudflare queues before deploying that environment. It updates the same
Worker as the default configuration and keeps one owner for its Cron schedules. Both
configurations use the generated `src/worker.ts` entry in the same account and require
`nodejs_compat`. Protect both the
producer binding and dead-letter messages as application resources.

Keep deploying with `pnpm exec wrangler deploy --env task_queue` while the native
consumer is attached to this Worker. Before returning to the default configuration,
stop new publication, drain outstanding deliveries and explicitly detach the native
consumer. A default deployment removes the binding from the Worker while Cloudflare
keeps the consumer attached.

For the delivery
contract and recovery behavior, see the
[Workers host documentation](https://github.com/croco-dev/framework/tree/trunk/packages/preset-cloudflare#native-task-queues).
