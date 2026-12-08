import { Context } from "@croco/framework-context";
import type { ApplicationRuntime } from "@croco/framework-module";
import type { ExecutionManager } from "@croco/execution-core";
import { ProblemFactory } from "@croco/problems-core";
import { TaskRunner } from "@croco/tasks-core";
import type { TaskRegistry } from "@croco/tasks-core";
import type { CloudflareFetchEnv } from "./fetch";
import { nonEmpty, readEnvelope } from "./queue/envelope";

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
  readonly runtime: ApplicationRuntime;
  readonly env: CloudflareFetchEnv;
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

/** Ack stored successes. Retry failed and poison messages for native redrive to the configured DLQ. */
export function createCloudflareQueueHandler(
  options: CloudflareTaskQueueHandlerOptions,
): CloudflareTaskQueueHandler {
  const { runtime, env, applicationId, queueName, tenantId, executionManager, registry } = options;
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
  const runner = new TaskRunner(executionManager, registry, undefined, {
    serviceResolver: (target) => runtime.get(target),
  });

  const consume = runtime.bindHostCallback(
    async (batch: CloudflareTaskQueueBatch, invocationEnv: CloudflareFetchEnv) => {
      if (invocationEnv !== env || batch.queue !== queueName) {
        throw ProblemFactory.internalServerError(
          "CLOUDFLARE_TASK_QUEUE_OWNER_MISMATCH",
          "The queue delivery does not belong to this Worker application.",
        );
      }

      let invalid = 0;
      let failed = 0;
      for (const message of batch.messages) {
        const envelope = readEnvelope(message.body, tenantId);
        if (!envelope || !registry.has(envelope.taskId)) {
          invalid++;
          message.retry();
          continue;
        }
        try {
          await Context.run({ requestId: message.id, tenantId }, () =>
            runner.executeTracked(envelope.taskId, envelope.payload, {
              idempotencyKey: JSON.stringify([
                "cloudflare-queues:v1",
                applicationId,
                queueName,
                tenantId,
                envelope.taskId,
                envelope.idempotencyKey ?? envelope.dispatchId,
              ]),
              metadata: { provider: "cloudflare-queues", dispatchId: envelope.dispatchId },
            }),
          );
        } catch {
          failed++;
          message.retry();
          continue;
        }
        message.ack();
      }
      if (invalid || failed) {
        console.warn("Cloudflare task queue messages requested retry", { invalid, failed });
      }
    },
  );

  return async (batch, invocationEnv, context) => {
    const completion = consume(batch, invocationEnv);
    context.waitUntil(completion);
    await completion;
  };
}
