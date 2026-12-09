// croco-test-clock: controlled
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";

it("acks completed native Queue deliveries and redrives only failed messages in workerd", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      sourcefile: "queue-worker-fixture.ts",
      contents: `
      import { Container, Context, defineGeneratedDiGraph } from '@croco/framework-context';
      import { createApplicationRuntime, defineCrocoApplication } from '@croco/framework-module';
      import { ExecutionManagerImpl } from '@croco/execution-core';
      import { ProblemFactory } from '@croco/problems-core';
      import { TaskRegistry, Task, TASK_DISPATCHER_TOKEN } from '@croco/tasks-core';
      import { cloudflareWorkersHost, CLOUDFLARE_ENV_TOKEN } from '../application';
      import { cloudflareQueueTasks, createCloudflareQueueHandler } from '../queue';
      import { MemoryExecutionStore } from './fixtures/MemoryExecutionStore';
      import { context as telemetryContext, trace } from '@opentelemetry/api';
      import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';

      class FixtureStore extends MemoryExecutionStore {
        create(params) {
          if (params.payload?.unowned) {
            return super.create({ ...params, metadata: { ...params.metadata, tenantId: 'other-tenant' } });
          }
          return super.create(params);
        }
      }

      const store = new FixtureStore();
      const executionManager = new ExecutionManagerImpl(store);
      Object.defineProperty(executionManager, 'create', { value: executionManager.create.bind(executionManager) });
      Object.freeze(executionManager);
      telemetryContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
      const deliverySpan = trace.wrapSpanContext({
        traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: 1,
      });
      let exceptionsOnDeliverySpan = 0;
      deliverySpan.recordException = () => { exceptionsOnDeliverySpan++; };
      const observations = [];
      const deliveries = {};
      const batches = [];
      let cleanupFailures = 0;
      let releaseSibling;
      const siblingCompleted = new Promise((resolve) => { releaseSibling = resolve; });
      let siblingProceeded = false;
      const outcomes = {};
      const log = console.info.bind(console);
      console.info = (message, data) => {
        if (message === 'Cloudflare task queue delivery settled') outcomes[data.dispatchId] = data;
        log(message, data);
      };
      class Handler {
        constructor(env) { this.env = env; }
        async run(payload, task) {
          observations.push({ payload, requestId: Context.getRequestId(), tenantId: Context.getTenantId(),
            binding: Container.get(CLOUDFLARE_ENV_TOKEN).MARKER, attempt: task.attempt });
          this.failCleanup = payload.failCleanup;
          if (payload.fail) {
            this.failCleanup = true;
            throw ProblemFactory.badRequest('FIXTURE_TASK_FAILED', 'private-task-failure');
          }
          if (payload.value === 'mixed') releaseSibling(true);
          if (payload.retryOnce && task.attempt === 1) {
            siblingProceeded = await Promise.race([
              siblingCompleted,
              new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
            ]);
            throw ProblemFactory.internalServerError('FIXTURE_TASK_RETRY', 'private-retry-cause');
          }
          return 'done';
        }
        [Symbol.dispose]() {
          if (this.failCleanup) {
            cleanupFailures++;
            throw new Error('private-cleanup-cause');
          }
        }
      }
      class BrokenHandler {
        constructor() { throw new Error('private-constructor-cause'); }
        run() {}
      }
      Task({ name: 'broken' })(BrokenHandler.prototype, 'run', Object.getOwnPropertyDescriptor(BrokenHandler.prototype, 'run'));
      Task({ name: 'run', maxAttempts: 2 })(Handler.prototype, 'run', Object.getOwnPropertyDescriptor(Handler.prototype, 'run'));
      const graph = defineGeneratedDiGraph({ version:'croco.generated-di-graph.v1', graphId:'queue', compilerVersion:'fixture', inputHash:'fixture',
        providers:[{ token:Handler, tokenId:'handler', debugName:'Handler',scope:'request',dependencies:[{token:CLOUDFLARE_ENV_TOKEN,tokenId:'env',parameterIndex:0}],
          factory:(resolver)=>new Handler(resolver.get(CLOUDFLARE_ENV_TOKEN)),sourceLocation:{file:'worker.ts',line:1,column:1}},
          {token:BrokenHandler, tokenId:'broken', debugName:'BrokenHandler',scope:'request',dependencies:[],
            factory:()=>new BrokenHandler(),sourceLocation:{file:'worker.ts',line:1,column:1}}],roots:[Handler,BrokenHandler] });
      let ready;
      function app(env) {
        return ready ??= (async () => {
          const queue = {env, binding:'TASKS', tenantId:'tenant-a'};
          const runtime = createApplicationRuntime(defineCrocoApplication({
            name:'queue-fixture', imports:[cloudflareWorkersHost(env), cloudflareQueueTasks(queue)] }),graph);
          await runtime.initialize();
          return {
            dispatcher: runtime.get(TASK_DISPATCHER_TOKEN),
            handle: createCloudflareQueueHandler({ tenantId:queue.tenantId, runtime, queueName:'tasks', applicationId:'fixture',
              registry:TaskRegistry.fromMetadata(), executionManager }),
          };
        })();
      }
      export default {
        async fetch(request,env) {
          if (request.method === 'POST') {
            const { payload, idempotencyKey } = await request.json();
            return Response.json(await (await app(env)).dispatcher.execute('run', payload, { idempotencyKey }));
          }
          const executions = (await store.list()).map(({ id, status, attempts, metadata }) => ({
            id, status, attempts, dispatchId: metadata.dispatchId,
          }));
          return Response.json({ observations, batches, deliveries, executions, outcomes, cleanupFailures, siblingProceeded, exceptionsOnDeliverySpan });
        },
        async queue(batch,env,ctx) {
          const dispatches = batch.messages.map((message) => {
            try {
              return JSON.parse(message.body).dispatchId;
            } catch {
              return 'malformed';
            }
          });
          batches.push(dispatches);
          for (const id of dispatches) deliveries[id] = (deliveries[id] ?? 0) + 1;
          const { handle } = await app(env);
          await telemetryContext.with(trace.setSpan(telemetryContext.active(), deliverySpan), () => handle(batch,env,ctx));
        },
      };
    `,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    external: ["node:*"],
    mainFields: ["module", "main"],
    conditions: ["worker", "browser"],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire('/');",
    },
    alias: {
      async_hooks: "node:async_hooks",
      ...Object.fromEntries(
        [
          "framework-context",
          "framework-module",
          "problems-core",
          "execution-core",
          "tasks-core",
          "telemetry-api",
          "events-core",
        ].map((name) => [
          "@croco/" + name,
          resolve(import.meta.dirname, "../../../" + name + "/src/index.ts"),
        ]),
      ),
    },
  });
  const output = bundle.outputFiles.at(0);
  if (!output) throw new Error("Missing Worker fixture bundle");
  let runtimeLogs = "";
  const mf = new Miniflare({
    handleRuntimeStdio(stdout: Readable, stderr: Readable) {
      stdout.on("data", (data: Buffer) => {
        runtimeLogs += data.toString();
      });
      stderr.on("data", (data: Buffer) => {
        runtimeLogs += data.toString();
      });
    },
    workers: [
      {
        name: "main",
        modules: true,
        script: output.text,
        compatibilityDate: "2026-09-01",
        compatibilityFlags: ["nodejs_compat"],
        bindings: { MARKER: "queue-fixture-binding" },
        queueProducers: { TASKS: "tasks" },
        queueConsumers: {
          tasks: {
            maxBatchSize: 7,
            maxBatchTimeout: 1,
            maxRetries: 1,
            deadLetterQueue: "tasks-dlq",
          },
        },
      },
      {
        name: "dead-letters",
        modules: true,
        script: `
          const bodies = [];
          export default {
            async queue(batch) { for (const message of batch.messages) bodies.push(message.body); },
            async fetch() { return Response.json(bodies); },
          };
        `,
        compatibilityDate: "2026-09-01",
        queueConsumers: { "tasks-dlq": { maxBatchSize: 2, maxBatchTimeout: 1 } },
      },
    ],
  });
  try {
    const dispatch = async (payload: unknown, idempotencyKey?: string) => {
      const response = await mf.dispatchFetch("https://fixture.test/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload, idempotencyKey }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { messageId: string };
    };
    const initial = await dispatch({ value: "success" });
    const producer = await mf.getQueueProducer<string>("TASKS", "main");
    const keyed: string[] = [crypto.randomUUID(), crypto.randomUUID()];
    await producer.sendBatch(
      keyed.map((dispatchId) => ({
        contentType: "text",
        body: JSON.stringify({
          version: 1,
          tenantId: "tenant-a",
          taskId: "run",
          dispatchId,
          idempotencyKey: initial.messageId,
          payload: { value: "success" },
        }),
      })),
    );
    const state = async () =>
      (await (await mf.dispatchFetch("https://fixture.test/")).json()) as {
        observations: unknown[];
        batches: string[][];
        deliveries: Record<string, number>;
        cleanupFailures: number;
        siblingProceeded: boolean;
        exceptionsOnDeliverySpan: number;
        executions: { id: string; status: string; attempts: number; dispatchId: string }[];
        outcomes: Record<string, { dispatchId: string; executionId: string; outcome: string }>;
      };
    await expect
      .poll(
        async () => {
          const { outcomes } = await state();
          return Object.keys(outcomes).sort();
        },
        { timeout: 5_000 },
      )
      .toEqual([initial.messageId, ...keyed].sort());

    const success = crypto.randomUUID();
    const retry = crypto.randomUUID();
    const failure = crypto.randomUUID();
    const poison = crypto.randomUUID();
    const unowned = crypto.randomUUID();
    const broken = crypto.randomUUID();
    const malformed = "{private-malformed-payload";
    const mixed = [
      { dispatchId: retry, tenantId: "tenant-a", payload: { retryOnce: true } },
      { dispatchId: success, tenantId: "tenant-a", payload: { value: "mixed", failCleanup: true } },
      { dispatchId: failure, tenantId: "tenant-a", payload: { fail: true } },
      { dispatchId: poison, tenantId: "unexpected-tenant", payload: "private-poison-payload" },
      { dispatchId: unowned, tenantId: "tenant-a", payload: { unowned: true } },
    ];
    await producer.sendBatch([
      ...mixed.map((item) => ({
        body: JSON.stringify({ version: 1, taskId: "run", ...item }),
        contentType: "text" as const,
      })),
      { body: malformed, contentType: "text" },
      {
        body: JSON.stringify({
          version: 1,
          taskId: "broken",
          tenantId: "tenant-a",
          dispatchId: broken,
          payload: null,
        }),
        contentType: "text",
      },
    ]);
    const deadLetters = await mf.getWorker("dead-letters");
    await expect
      .poll(
        async () => {
          const delivered = (await (
            await deadLetters.fetch("https://fixture.test/")
          ).json()) as string[];
          return delivered
            .map((body) =>
              body === malformed
                ? "malformed"
                : (JSON.parse(body) as { dispatchId: string }).dispatchId,
            )
            .sort();
        },
        { timeout: 15_000 },
      )
      .toEqual([failure, poison, unowned, broken, "malformed"].sort());

    await expect
      .poll(async () => (await state()).outcomes[retry]?.outcome, { timeout: 5_000 })
      .toBe("processed");
    const result = await state();
    expect(result.batches).toContainEqual(
      expect.arrayContaining([success, retry, failure, poison, unowned, broken, "malformed"]),
    );
    expect(result.deliveries).toMatchObject({
      [success]: 1,
      [retry]: 2,
      [failure]: 2,
      [poison]: 2,
      [unowned]: 2,
      [broken]: 2,
      malformed: 2,
    });
    expect(result.executions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dispatchId: retry, status: "completed", attempts: 2 }),
        expect.objectContaining({ dispatchId: failure, status: "failed", attempts: 1 }),
      ]),
    );
    expect(result.executions).toHaveLength(7);
    expect(result.executions).toContainEqual(
      expect.objectContaining({ dispatchId: unowned, status: "pending", attempts: 0 }),
    );
    expect(result.outcomes[unowned]).toMatchObject({ outcome: "failed" });
    expect(result.outcomes[unowned]).not.toHaveProperty("executionId");
    expect(result.exceptionsOnDeliverySpan).toBe(0);
    expect(result.observations).toHaveLength(6);
    expect(result.cleanupFailures).toBe(2);
    expect(result.siblingProceeded).toBe(true);
    expect(result.outcomes[success]).toMatchObject({ outcome: "processed", cleanupFailed: true });
    expect(result.observations).toContainEqual({
      payload: { retryOnce: true },
      requestId: expect.any(String),
      tenantId: "tenant-a",
      binding: "queue-fixture-binding",
      attempt: 2,
    });

    const coDelivery = result.batches.find((batch) => keyed.every((id) => batch.includes(id)));
    expect(coDelivery).toBeDefined();
    const inDeliveryOrder = coDelivery?.filter((id) => keyed.includes(id)) ?? [];
    const correlated = inDeliveryOrder.map((id) => result.outcomes[id]);
    expect(correlated.map(({ outcome }) => outcome)).toEqual(["processed", "replayed"]);
    expect(keyed.map((id) => result.deliveries[id])).toEqual([1, 1]);
    expect(correlated[0].executionId).toBe(correlated[1].executionId);
    expect(result.outcomes[initial.messageId].executionId).not.toBe(correlated[0].executionId);
    expect(result.outcomes[failure].outcome).toBe("failed");
    expect(result.outcomes).not.toHaveProperty(poison);
    expect(runtimeLogs).toContain("Cloudflare task queue delivery settled");
    for (const sensitive of [
      "private-poison-payload",
      "private-malformed-payload",
      "private-constructor-cause",
      "private-task-failure",
      "private-cleanup-cause",
      "private-retry-cause",
    ]) {
      expect(runtimeLogs).not.toContain(sensitive);
    }
  } finally {
    await mf.dispose();
  }
}, 30_000);
