import { context as telemetryContext, trace } from "@opentelemetry/api";
import { Context } from "@croco/framework-context";
import type { ApplicationRuntime } from "@croco/framework-module";
import type { CreateExecutionParams, ExecutionManager } from "@croco/execution-core";
import { ProblemFactory } from "@croco/problems-core";
import { TaskRunner } from "@croco/tasks-core";
import type { TaskRegistry } from "@croco/tasks-core";
import { CLOUDFLARE_ENV_TOKEN } from "./application";
import type { CloudflareFetchEnv } from "./fetch";
import { nonEmpty, readEnvelope } from "./queue/envelope";
import type { QueueTaskEnvelope } from "./queue/envelope";

export {
  CloudflareQueueTaskDispatcher,
  cloudflareQueueTasks,
} from "./queue/CloudflareQueueTaskDispatcher";
export type { CloudflareQueueTaskDispatcherOptions } from "./queue/CloudflareQueueTaskDispatcher";

/** The subset of the native Worker queue event used by this adapter. */
export type CloudflareTaskQueueBatch = {
  readonly queue: string;
  readonly messages: readonly {
    readonly id: string;
    readonly body: unknown;
    readonly ack: () => void;
    readonly retry: () => void;
  }[];
};

export type CloudflareTaskQueueContext = {
  readonly waitUntil: (promise: Promise<unknown>) => void;
};

export type CloudflareTaskQueueHandler = (
  batch: CloudflareTaskQueueBatch,
  env: CloudflareFetchEnv,
  context: CloudflareTaskQueueContext,
) => Promise<void>;

export type CloudflareTaskQueueHandlerOptions = {
  /** Application containing cloudflareWorkersHost for this queue consumer. */
  readonly runtime: ApplicationRuntime;
  /** Exact native consumer queue name, configured by the owning deployment. */
  readonly queueName: string;
  /** Trusted tenant for this consumer. Message contents cannot select a tenant. */
  readonly tenantId: string;
  /** Stable namespace shared by replicas using this ExecutionManager. */
  readonly applicationId: string;
  readonly registry: TaskRegistry;
  /** Use an app-owned durable store with atomic admission and attempt transitions. */
  readonly executionManager: ExecutionManager;
};

function queueOwnerMismatch() {
  return ProblemFactory.internalServerError(
    "CLOUDFLARE_TASK_QUEUE_OWNER_MISMATCH",
    "The delivery or execution does not belong to this Worker task queue.",
  );
}

/** Ack stored successes. Retry failed and poison messages for native redrive to the configured DLQ. */
export function createCloudflareQueueHandler(
  options: CloudflareTaskQueueHandlerOptions,
): CloudflareTaskQueueHandler {
  const { runtime, applicationId, queueName, tenantId, executionManager, registry } = options;
  if (
    !nonEmpty(queueName) ||
    !nonEmpty(tenantId) ||
    !nonEmpty(applicationId) ||
    !executionManager
  ) {
    throw ProblemFactory.internalServerError(
      "CLOUDFLARE_TASK_QUEUE_CONSUMER_INVALID",
      "Configure a queue name, tenant, application ID and application-owned ExecutionManager.",
    );
  }
  const env = runtime.get(CLOUDFLARE_ENV_TOKEN);
  const owner = { provider: "cloudflare-queues", applicationId, queueName, tenantId };
  // The facade can wrap methods even when the application supplied an immutable manager.
  const facade = Object.create(executionManager) as ExecutionManager;
  const ownedExecutionManager = new Proxy(facade, {
    get(_target, property) {
      if (property === "create") {
        return async ({ legacyIdempotencyKeys: _legacyKeys, ...params }: CreateExecutionParams) => {
          // Queue executions have no legacy key. Only the scoped identity can admit a replay.
          const execution = await executionManager.create(params);
          if (
            execution.idempotencyKey !== params.idempotencyKey ||
            execution.type !== params.type ||
            Object.entries(owner).some(([key, value]) => execution.metadata?.[key] !== value)
          ) {
            throw queueOwnerMismatch();
          }
          return execution;
        };
      }
      const value: unknown = Reflect.get(executionManager, property, executionManager);
      return typeof value === "function" ? value.bind(executionManager) : value;
    },
  });
  const runner = new TaskRunner(ownedExecutionManager, registry, undefined, {
    serviceResolver: (target) => runtime.get(target),
  });

  async function settleMessage(
    message: CloudflareTaskQueueBatch["messages"][number],
    envelope: QueueTaskEnvelope,
    idempotencyKey: string,
  ): Promise<void> {
    let executionId: string | undefined;
    let outcome: "processed" | "replayed" | "failed" = "failed";
    let cleanupFailed = false;
    try {
      const scope = Context.createRequestScope({ requestId: message.id, tenantId });
      try {
        // Common task diagnostics can include private causes. Keep them off a parent delivery span.
        const taskContext = trace.deleteSpan(telemetryContext.active());
        await scope.run(() =>
          telemetryContext.with(taskContext, () =>
            runner.executeTracked(
              envelope.taskId,
              envelope.payload,
              {
                idempotencyKey,
                metadata: { ...owner, dispatchId: envelope.dispatchId },
                onCompleted: (disposition) => {
                  outcome = disposition;
                },
              },
              (id) => {
                executionId = id;
              },
            ),
          ),
        );
      } finally {
        // Dispose without a primary error so Context cannot log unredacted failure details.
        try {
          scope.dispose();
        } catch {
          cleanupFailed = true;
        }
      }
    } catch {
      outcome = "failed";
    }

    if (outcome === "failed") message.retry();
    else message.ack();
    console.info("Cloudflare task queue delivery settled", {
      dispatchId: envelope.dispatchId,
      executionId,
      outcome,
      ...(cleanupFailed ? { cleanupFailed: true } : {}),
    });
  }

  const consume = runtime.bindHostCallback(
    async (batch: CloudflareTaskQueueBatch, invocationEnv: CloudflareFetchEnv) => {
      if (invocationEnv !== env || batch.queue !== queueName) {
        throw queueOwnerMismatch();
      }

      const latestByKey = new Map<string, Promise<void>>();
      const settlements: Promise<void>[] = [];
      let invalid = 0;
      for (const message of batch.messages) {
        const envelope = readEnvelope(message.body, tenantId);
        if (!envelope || !registry.has(envelope.taskId)) {
          invalid++;
          settlements.push(Promise.resolve().then(() => message.retry()));
          continue;
        }
        const key = JSON.stringify([
          "cloudflare-queues:v1",
          applicationId,
          queueName,
          tenantId,
          envelope.taskId,
          envelope.idempotencyKey === undefined ? "dispatch" : "caller",
          envelope.idempotencyKey ?? envelope.dispatchId,
        ]);
        // Parallelize independent work while keeping duplicate deliveries in arrival order.
        const previous = latestByKey.get(key);
        const settle = () => settleMessage(message, envelope, key);
        const current = previous ? previous.then(settle, settle) : settle();
        latestByKey.set(key, current);
        settlements.push(current);
      }
      if (invalid) console.warn("Cloudflare task queue poison messages", { invalid });

      const results = await Promise.allSettled(settlements);
      const nativeFailure = results.find((result) => result.status === "rejected");
      if (nativeFailure) throw nativeFailure.reason;
    },
  );

  return async (batch, invocationEnv, context) => {
    const completion = consume(batch, invocationEnv);
    context.waitUntil(completion);
    await completion;
  };
}
