import { defineCrocoModule, defineCrocoPlugin } from "@croco/framework-module";
import { ProblemFactory } from "@croco/problems-core";
import { TASK_DISPATCHER_TOKEN } from "@croco/tasks-core";
import type { TaskDispatcher, TaskDispatchOptions, TaskDispatchResult } from "@croco/tasks-core";
import type { CloudflareFetchEnv } from "../fetch";
import { nonEmpty, readEnvelope } from "./envelope";
import type { QueueTaskEnvelope } from "./envelope";

type QueueProducer = {
  readonly send: (
    body: string,
    options: { contentType: "text"; delaySeconds?: number },
  ) => Promise<unknown>;
};

export type CloudflareQueueTaskDispatcherOptions = {
  readonly env: CloudflareFetchEnv;
  readonly binding: string;
  /** Trusted tenant authority assigned to the destination queue. */
  readonly tenantId: string;
};

function invalidDispatch() {
  return ProblemFactory.badRequest(
    "CLOUDFLARE_TASK_DISPATCH_INVALID",
    "Provide a task ID and a JSON payload within the Cloudflare Queue limits. Task headers are unsupported.",
  );
}

/** Publishes to an explicit native Queue binding and returns the accepted dispatch ID. */
export class CloudflareQueueTaskDispatcher implements TaskDispatcher {
  private readonly producer: QueueProducer;
  private readonly tenantId: string;

  constructor({ env, binding, tenantId }: CloudflareQueueTaskDispatcherOptions) {
    const producer = nonEmpty(binding) && Object.hasOwn(env, binding) ? env[binding] : undefined;
    if (
      !nonEmpty(tenantId) ||
      !producer ||
      typeof producer !== "object" ||
      !("send" in producer) ||
      typeof producer.send !== "function" ||
      !("sendBatch" in producer) ||
      typeof producer.sendBatch !== "function"
    ) {
      throw ProblemFactory.internalServerError(
        "CLOUDFLARE_TASK_QUEUE_BINDING_INVALID",
        "Select a native Queue producer binding and a trusted task tenant.",
      );
    }
    this.producer = producer as QueueProducer;
    this.tenantId = tenantId;
  }

  async execute(
    taskId: string,
    payload: unknown,
    options: TaskDispatchOptions = {},
  ): Promise<TaskDispatchResult> {
    const { delay, headers, idempotencyKey } = options;
    if (
      !nonEmpty(taskId) ||
      (headers && Object.keys(headers).length > 0) ||
      (idempotencyKey !== undefined && !nonEmpty(idempotencyKey)) ||
      (delay !== undefined && (!Number.isInteger(delay) || delay < 0 || delay > 86_400))
    ) {
      throw invalidDispatch();
    }

    const dispatchId = crypto.randomUUID();
    const envelope: QueueTaskEnvelope = {
      version: 1,
      tenantId: this.tenantId,
      taskId,
      dispatchId,
      idempotencyKey,
      payload,
    };
    let body: string;
    try {
      body = JSON.stringify(envelope);
    } catch {
      throw invalidDispatch();
    }
    if (!readEnvelope(body, this.tenantId)) throw invalidDispatch();

    try {
      await this.producer.send(body, {
        contentType: "text",
        ...(delay === undefined ? {} : { delaySeconds: delay }),
      });
    } catch {
      throw ProblemFactory.internalServerError(
        "CLOUDFLARE_TASK_QUEUE_PUBLISH_UNCONFIRMED",
        "Queue acceptance could not be confirmed. Inspect delivery before retrying.",
        { extensions: { dispatchId, outcome: "unknown", retryable: false } },
      );
    }
    return { messageId: dispatchId };
  }
}

/** Select the native Queue dispatcher for this application's TaskDispatcher token. */
export function cloudflareQueueTasks(options: CloudflareQueueTaskDispatcherOptions) {
  const dispatcher = new CloudflareQueueTaskDispatcher(options);
  return defineCrocoPlugin({
    metadata: {
      name: "cloudflare-queue-tasks",
      packageName: "@croco/preset-cloudflare",
      maturity: "alpha",
      providedContracts: ["@croco/tasks-core/TaskDispatcher"],
      capabilities: [{ id: "tasks.dispatcher", kind: "single" }],
      runtimeCompatibility: ["cloudflare-workers"],
      configuration: [
        { key: "binding", required: true, description: "Native Worker producer binding." },
        { key: "tenantId", required: true, description: "Trusted tenant assigned to the queue." },
      ],
      verification: [
        {
          command: "pnpm --filter @croco/preset-cloudflare test",
          reference: "packages/preset-cloudflare/src/tests/CloudflareQueueWorker.spec.ts",
        },
      ],
      examples: ["packages/preset-cloudflare/README.md#native-task-queues"],
    },
    modules: [
      defineCrocoModule({
        name: "@croco/preset-cloudflare/queue-dispatcher",
        providers: [{ provide: TASK_DISPATCHER_TOKEN, useValue: dispatcher }],
        exports: [TASK_DISPATCHER_TOKEN],
      }),
    ],
  });
}
