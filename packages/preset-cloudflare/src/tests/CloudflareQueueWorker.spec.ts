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
      import { Context, defineGeneratedDiGraph } from '@croco/framework-context';
      import { createApplicationRuntime, defineCrocoApplication } from '@croco/framework-module';
      import { ExecutionManagerImpl } from '@croco/execution-core';
      import { ProblemFactory } from '@croco/problems-core';
      import { TaskRegistry, Task, TASK_DISPATCHER_TOKEN } from '@croco/tasks-core';
      import { cloudflareWorkersHost, CLOUDFLARE_ENV_TOKEN } from '../application';
      import { cloudflareQueueTasks, createCloudflareQueueHandler } from '../queue';
      import { MemoryExecutionStore } from './fixtures/MemoryExecutionStore';

      const store = new MemoryExecutionStore();
      const observations = [];
      const deliveries = {};
      class Handler {
        constructor(env) { this.env = env; }
        async run(payload, task) {
          observations.push({ payload, requestId: Context.getRequestId(), tenantId: Context.getTenantId(),
            binding: this.env.MARKER, attempt: task.attempt });
          if (payload.fail) throw ProblemFactory.badRequest('FIXTURE_TASK_FAILED', 'private-task-failure');
          return 'done';
        }
      }
      Task({ name: 'run' })(Handler.prototype, 'run', Object.getOwnPropertyDescriptor(Handler.prototype, 'run'));
      const graph = defineGeneratedDiGraph({ version:'croco.generated-di-graph.v1', graphId:'queue', compilerVersion:'fixture', inputHash:'fixture',
        providers:[{ token:Handler, tokenId:'handler', debugName:'Handler',scope:'request',dependencies:[{token:CLOUDFLARE_ENV_TOKEN,tokenId:'env',parameterIndex:0}],
          factory:(resolver)=>new Handler(resolver.get(CLOUDFLARE_ENV_TOKEN)),sourceLocation:{file:'worker.ts',line:1,column:1}}],roots:[Handler] });
      let ready;
      function app(env) {
        return ready ??= (async () => {
          const queue = {env, binding:'TASKS', tenantId:'tenant-a'};
          const runtime = createApplicationRuntime(defineCrocoApplication({
            name:'queue-fixture', imports:[cloudflareWorkersHost(env), cloudflareQueueTasks(queue)] }),graph);
          await runtime.initialize();
          return {
            dispatcher: runtime.get(TASK_DISPATCHER_TOKEN),
            handle: createCloudflareQueueHandler({ ...queue, runtime, queueName:'tasks', applicationId:'fixture',
              registry:TaskRegistry.fromMetadata(), executionManager:new ExecutionManagerImpl(store) }),
          };
        })();
      }
      export default {
        async fetch(request,env) {
          if (request.method === 'POST') {
            const { payload, idempotencyKey } = await request.json();
            return Response.json(await (await app(env)).dispatcher.execute('run', payload, { idempotencyKey }));
          }
          return Response.json({ observations, deliveries });
        },
        async queue(batch,env,ctx) {
          for (const message of batch.messages) deliveries[message.id] = (deliveries[message.id] ?? 0) + 1;
          await (await app(env)).handle(batch,env,ctx);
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
    alias: Object.fromEntries(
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
            maxBatchSize: 4,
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
    const dispatch = async (payload: unknown, idempotencyKey: string) => {
      const response = await mf.dispatchFetch("https://fixture.test/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload, idempotencyKey }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { messageId: string };
    };
    const [first, duplicate] = await Promise.all([
      dispatch({ value: "success" }, "same-work"),
      dispatch({ value: "success" }, "same-work"),
      dispatch({ fail: true }, "failed-work"),
    ]);
    expect(first.messageId).not.toBe(duplicate.messageId);
    const producer = await mf.getQueueProducer<string>("TASKS", "main");
    await producer.send(
      JSON.stringify({
        version: 1,
        tenantId: "unexpected-tenant",
        taskId: "run",
        dispatchId: "poison",
        payload: "private-poison-payload",
      }),
      { contentType: "text" },
    );
    const dlq = await mf.getWorker("dead-letters");
    await expect
      .poll(async () => (await dlq.fetch("https://fixture.test/")).json(), {
        timeout: 15_000,
      })
      .toEqual(
        expect.arrayContaining([
          expect.stringContaining('"dispatchId":"poison"'),
          expect.stringContaining('"idempotencyKey":"failed-work"'),
        ]),
      );
    const state = await mf.dispatchFetch("https://fixture.test/");
    const body = (await state.json()) as {
      observations: unknown[];
      deliveries: Record<string, number>;
    };
    expect(body.observations).toEqual(
      expect.arrayContaining([
        {
          payload: { value: "success" },
          requestId: expect.any(String),
          tenantId: "tenant-a",
          binding: "queue-fixture-binding",
          attempt: 1,
        },
        {
          payload: { fail: true },
          requestId: expect.any(String),
          tenantId: "tenant-a",
          binding: "queue-fixture-binding",
          attempt: 1,
        },
      ]),
    );
    expect(body.observations).toHaveLength(2);
    expect(Object.values(body.deliveries).sort()).toEqual([1, 1, 2, 2]);
    expect(runtimeLogs).toContain("Cloudflare task queue messages requested retry");
    expect(runtimeLogs).not.toContain("private-poison-payload");
    expect(runtimeLogs).not.toContain("private-task-failure");
  } finally {
    await mf.dispose();
  }
}, 30_000);
