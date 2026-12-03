// croco-test-clock: controlled
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";

type OtlpSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  status: { code?: number };
  links: { traceId: string; spanId: string; flags?: number }[];
};

type OtlpRequest = {
  resourceSpans: Array<{
    resource: { attributes: { key: string; value: { stringValue: string } }[] };
    scopeSpans: { spans: OtlpSpan[] }[];
  }>;
};

it("exports scoped Croco spans from workerd without delaying Worker responses", async () => {
  const received: {
    path: string;
    method?: string;
    contentType?: string;
    authorization?: string;
    body: string;
  }[] = [];
  let releaseSlowReceiver: (() => void) | undefined;
  let acknowledgedSlow = false;
  const slowReceiver = new Promise<void>((resume) => {
    releaseSlowReceiver = resume;
  });
  const parallelRequests: ServerResponse[] = [];
  const collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      if (path === "/join-parallel") {
        parallelRequests.push(response);
        if (parallelRequests.length === 2) {
          for (const pending of parallelRequests) pending.end();
        }
        return;
      }
      received.push({
        path,
        method: request.method,
        contentType: request.headers["content-type"],
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.setHeader("content-type", "application/json");
      if (path === "/slow") {
        void slowReceiver.then(() => {
          acknowledgedSlow = true;
          response.end("{}");
        });
      } else if (path === "/timeout") {
        // The Worker deadline must cancel this request without a response.
      } else if (
        path === "/retry" &&
        received.filter((entry) => entry.path === path).length === 1
      ) {
        response.writeHead(503).end("{}");
      } else if (path === "/partial") {
        response.end(
          JSON.stringify({
            partialSuccess: { rejectedSpans: "1e0", errorMessage: "private receiver text" },
          }),
        );
      } else if (path === "/redirect") {
        response.writeHead(302, { location: "/must-not-call" }).end();
      } else if (path === "/empty-ack") {
        response.end();
      } else if (path === "/wrong-ack") {
        response.setHeader("content-type", "text/plain");
        response.end("{}");
      } else if (path === "/fractional-ack") {
        response.end(JSON.stringify({ partialSuccess: { rejectedSpans: "1e-400" } }));
      } else {
        response.end("{}");
      }
    });
  });
  await new Promise<void>((resume) => collector.listen(0, "127.0.0.1", resume));
  const address = collector.address();
  if (!address || typeof address === "string") throw new Error("Missing OTLP fixture port");
  const endpoint = `http://127.0.0.1:${address.port}`;

  let worker: Miniflare | undefined;
  let customWorker: Miniflare | undefined;
  try {
    const bundle = await build({
      stdin: {
        resolveDir: import.meta.dirname,
        sourcefile: "telemetry-worker-fixture.ts",
        contents: `
          import { createApplicationRuntime, defineCrocoApplication } from '@croco/framework-module';
          import { defineGeneratedDiGraph } from '@croco/framework-context';
          import { createFrontendTelemetryBridge, withSpan } from '@croco/telemetry-api';
          import { Controller, Get } from '@croco/protocols-rest';
          import { createApp } from '@croco/transports-http';
          import { context, propagation, trace } from '@opentelemetry/api';
          import { W3CTraceContextPropagator } from '@opentelemetry/core';
          import { createCloudflareWorkersHost } from '../fetch';
          import { CLOUDFLARE_TELEMETRY_TOKEN, cloudflareWorkersTelemetry } from '../telemetry';

          const runtimes = new Map();
          const plugins = new Map();
          const executions = new Map();
          function registerCustomPropagator() {
            const w3c = new W3CTraceContextPropagator();
            propagation.setGlobalPropagator({
              fields: () => ['traceparent', 'x-custom-traceparent'],
              inject: (...args) => w3c.inject(...args),
              extract: (ctx, carrier, getter) => w3c.extract(ctx, carrier, {
                ...getter,
                get: (value, key) => getter.get(value, key === 'traceparent' ? 'x-custom-traceparent' : key),
              }),
            });
          }
          class RouteController {
            get() {
              return withSpan(() => new Response('route body'), { name: 'business.operation' });
            }
          }
          Controller('/route')(RouteController);
          Get('/')(RouteController.prototype, 'get', Object.getOwnPropertyDescriptor(RouteController.prototype, 'get'));
          const routeGraph = defineGeneratedDiGraph({
            version: 'croco.generated-di-graph.v1',
            graphId: 'telemetry-worker-route',
            compilerVersion: 'test',
            inputHash: 'test',
            roots: [RouteController],
            providers: [{
              token: RouteController, tokenId: 'test:RouteController', debugName: 'RouteController',
              kind: 'rest-controller', scope: 'singleton', dependencies: [],
              factory: () => new RouteController(), sourceLocation: { file: 'telemetry-worker-fixture.ts' },
            }],
          });
          async function getApplication(name, env) {
            const existing = runtimes.get(name);
            if (existing) return existing;
            const key = name === 'peer' ? 'retry' : name;
            let plugin = plugins.get(key);
            if (!plugin) {
              plugin = cloudflareWorkersTelemetry({
                endpoint: env.COLLECTOR + '/' + key,
                serviceName: key,
                headers: { authorization: 'Bearer collector-only' },
                samplingRatio: key === 'unsampled' ? 0 : 1,
              });
              plugins.set(key, plugin);
            }
            const runtime = createApplicationRuntime(defineCrocoApplication({
              name,
              imports: [plugin],
            }), name === 'route' ? routeGraph : undefined);
            const ready = runtime.initialize().then(() => {
              const telemetry = runtime.get(CLOUDFLARE_TELEMETRY_TOKEN);
              if (name !== 'route') return { telemetry };
              const app = runtime.run(() => createApp({ controllers: [RouteController], securityValidation: 'off' }));
              const fetch = runtime.bindHostCallback(createCloudflareWorkersHost(app));
              return { telemetry, routeFetch: telemetry.wrapFetch(fetch) };
            });
            runtimes.set(name, ready);
            return ready;
          }

          export default {
            async fetch(request, env, ctx) {
              if (env.CUSTOM_PROPAGATION && !propagation.fields().length) registerCustomPropagator();
              const [, name, action] = new URL(request.url).pathname.split('/');
              const { telemetry, routeFetch } = await getApplication(name, env);
              if (action === 'stats') {
                return Response.json({
                  ...telemetry.getExportStats(),
                  businessExecutions: executions.get(name) ?? 0,
                  customPropagation: propagation.fields().includes('x-custom-traceparent'),
                });
              }
              if (routeFetch) return routeFetch(request, env, ctx);
              return telemetry.wrapFetch(async () => {
                executions.set(name, (executions.get(name) ?? 0) + 1);
                if (name === 'unfinished') trace.getTracer('test').startSpan('unfinished');
                if (name === 'overflow') {
                  const tracer = trace.getTracer('test');
                  const spans = Array.from({ length: 130 }, () => tracer.startSpan('work'));
                  const recording = spans.filter((span) => span.isRecording()).length;
                  for (const span of spans) span.end();
                  return new Response(String(recording));
                }
                try {
                  return await withSpan(async () => {
                    await Promise.resolve();
                    if (name === 'parallel') {
                      await (await fetch(env.COLLECTOR + '/join-parallel')).text();
                    }
                    if (name === 'unsampled') {
                      // Model HTTP middleware re-extracting the incoming sampled remote parent.
                      const remote = propagation.extract(context.active(), request.headers, {
                        keys: (headers) => [...headers.keys()],
                        get: (headers, key) => headers.get(key) ?? undefined,
                      });
                      await context.with(remote, () => withSpan(() => undefined, { name: 'foreign.operation' }));
                    }
                    if (name === 'partial') throw new Error('private exception');
                    if (name === 'slow') {
                      const downstream = createFrontendTelemetryBridge().createHeaders({
                        routeId: 'downstream', operationId: 'downstream.read', methodName: 'read',
                        method: 'GET', path: '/downstream', routeKind: 'query',
                      });
                      return new Response(name, { headers: downstream });
                    }
                    return new Response(name);
                  }, { name: 'business.operation', attributes: { tenantId: 'private tenant', authorization: 'private auth' } });
                } catch {
                  return new Response('business failure', { status: 503 });
                }
              })(request, env, ctx);
            },
          };
        `,
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      external: ["node:*", "async_hooks"],
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire('/');",
      },
      conditions: ["worker"],
      alias: {
        http: "node:http",
        http2: "node:http2",
        stream: "node:stream",
        crypto: "node:crypto",
        ...Object.fromEntries(
          [
            "framework-context",
            "framework-module",
            "problems-core",
            "protocols-rest",
            "telemetry-api",
            "transports-http",
          ].map((name) => [
            `@croco/${name}`,
            resolve(import.meta.dirname, `../../../${name}/src/index.ts`),
          ]),
        ),
      },
    });
    const script = bundle.outputFiles.at(0)?.text;
    if (!script) throw new Error("Missing Worker fixture bundle");
    const workerOptions = {
      modules: true,
      script,
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings: { COLLECTOR: endpoint },
    };
    worker = new Miniflare(workerOptions);
    const liveWorker = worker;
    const getStats = async (name: string, target = liveWorker) => {
      const response = await target.dispatchFetch(`https://worker.test/${name}/stats`);
      return response.json();
    };
    const remoteTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const remoteSpanId = "00f067aa0ba902b7";
    const headers = {
      traceparent: `00-${remoteTraceId}-${remoteSpanId}-01`,
      tracestate: "foreign=private-tracestate",
      authorization: "private request auth",
    };

    const otherRemoteId = "8fe92f3577b34da6a3ce929d0e0e4737";
    const slow = await liveWorker.dispatchFetch("https://worker.test/slow?secret=private-query", {
      headers,
    });
    expect(slow.status).toBe(200);
    expect(acknowledgedSlow).toBe(false);
    releaseSlowReceiver?.();
    expect(await slow.text()).toBe("slow");
    const route = await liveWorker.dispatchFetch("https://worker.test/route?secret=private-query", {
      headers: { ...headers, traceparent: `00-${remoteTraceId}-${remoteSpanId}-00` },
    });
    expect(await route.text()).toBe("route body");
    expect(route.status).toBe(200);
    const [
      retry,
      unsampled,
      partial,
      redirect,
      timeout,
      overflow,
      empty,
      wrong,
      fractional,
      unfinished,
      first,
      second,
    ] = await Promise.all([
      ...[
        "retry",
        "unsampled",
        "partial",
        "redirect",
        "timeout",
        "overflow",
        "empty-ack",
        "wrong-ack",
        "fractional-ack",
        "unfinished",
        "parallel",
      ].map((path) =>
        liveWorker.dispatchFetch(`https://worker.test/${path}?secret=private-query`, { headers }),
      ),
      liveWorker.dispatchFetch("https://worker.test/parallel", {
        headers: { ...headers, traceparent: `00-${otherRemoteId}-${remoteSpanId}-01` },
      }),
    ]);
    expect(await retry.text()).toBe("retry");
    expect(await unsampled.text()).toBe("unsampled");
    expect(partial.status).toBe(503);
    expect(await partial.text()).toBe("business failure");
    expect(await redirect.text()).toBe("redirect");
    expect(await timeout.text()).toBe("timeout");
    expect(await overflow.text()).toBe("127");
    expect(await empty.text()).toBe("empty-ack");
    expect(await wrong.text()).toBe("wrong-ack");
    expect(await fractional.text()).toBe("fractional-ack");
    expect(await unfinished.text()).toBe("unfinished");
    expect(await first.text()).toBe("parallel");
    expect(await second.text()).toBe("parallel");

    await vi.waitFor(
      async () => {
        expect(await getStats("slow")).toMatchObject({ exported: 2, dropped: 0, retries: 0 });
        expect(await getStats("retry")).toMatchObject({
          exported: 2,
          dropped: 0,
          retries: 1,
          businessExecutions: 1,
        });
        expect(await getStats("route")).toMatchObject({ exported: 3, dropped: 0 });
        expect(await getStats("unfinished")).toMatchObject({ exported: 2, dropped: 1 });
        expect(await getStats("partial")).toMatchObject({
          exported: 1,
          dropped: 1,
          retries: 0,
          failedBatches: 1,
        });
        expect(await getStats("redirect")).toMatchObject({
          exported: 0,
          dropped: 2,
          retries: 0,
          failedBatches: 1,
        });
        expect(await getStats("timeout")).toMatchObject({
          exported: 0,
          dropped: 2,
          retries: 0,
          failedBatches: 1,
          businessExecutions: 1,
        });
        expect(await getStats("overflow")).toMatchObject({ exported: 128, dropped: 3 });
        for (const name of ["empty-ack", "wrong-ack", "fractional-ack"]) {
          expect(await getStats(name)).toMatchObject({ exported: 0, dropped: 2, failedBatches: 1 });
        }
        expect(await getStats("parallel")).toMatchObject({ exported: 4, dropped: 0 });
      },
      { timeout: 8000 },
    );
    expect(await getStats("peer")).toMatchObject({ exported: 0, dropped: 0, retries: 0 });

    expect(
      received.filter(({ path }) => path === "/unsampled" || path === "/must-not-call"),
    ).toEqual([]);
    const retryBatches = received.filter(({ path }) => path === "/retry");
    expect(retryBatches).toHaveLength(2);
    expect(retryBatches[0]?.body).toBe(retryBatches[1]?.body);
    const traceIds = new Map<string, Set<string>>();
    const parallelLinks = new Set<string>();
    for (const { path, method, contentType, authorization, body } of received) {
      expect(method).toBe("POST");
      expect(contentType).toBe("application/json");
      expect(authorization).toBe("Bearer collector-only");
      expect(body).not.toContain("private");
      expect(body).not.toContain("collector-only");
      const groups = (JSON.parse(body) as OtlpRequest).resourceSpans;
      expect(groups).toHaveLength(1);
      expect(groups[0]?.resource.attributes).toContainEqual({
        key: "service.name",
        value: { stringValue: path.slice(1) },
      });
      const spans = groups.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans));
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.length).toBeLessThanOrEqual(32);
      const ids = traceIds.get(path) ?? new Set<string>();
      for (const span of spans) ids.add(span.traceId);
      traceIds.set(path, ids);
      if (path === "/overflow") continue;
      expect(spans).toHaveLength(path === "/route" ? 3 : 2);
      const handler = spans.find(({ name }) => name === "worker.fetch");
      const operation = spans.find(({ name }) => name === "business.operation");
      expect([remoteTraceId, otherRemoteId]).not.toContain(handler?.traceId);
      if (path === "/parallel") {
        expect(handler?.links).toHaveLength(1);
        parallelLinks.add(handler?.links[0]?.traceId ?? "");
      } else {
        expect(handler?.links).toEqual([
          expect.objectContaining({ traceId: remoteTraceId, spanId: remoteSpanId }),
        ]);
      }
      for (const link of handler?.links ?? []) expect((link.flags ?? 0) & 0xff).toBe(0);
      const routeSpan = spans.find(({ name }) => name === "HTTP GET /route");
      if (path === "/route") {
        expect(routeSpan).toMatchObject({
          traceId: handler?.traceId,
          parentSpanId: handler?.spanId,
        });
      }
      expect(operation).toMatchObject({
        traceId: handler?.traceId,
        parentSpanId: (routeSpan ?? handler)?.spanId,
      });
      if (path === "/slow") {
        expect(slow.headers.get("traceparent")).toBe(
          `00-${operation?.traceId}-${operation?.spanId}-01`,
        );
        expect(slow.headers.has("tracestate")).toBe(false);
      }
      if (path === "/partial") {
        expect(handler?.status.code).toBe(2);
        expect(operation?.status.code).toBe(2);
      }
    }
    expect(parallelLinks).toEqual(new Set([remoteTraceId, otherRemoteId]));
    expect(traceIds.get("/parallel")?.size).toBe(2);
    expect(traceIds.get("/overflow")?.size).toBe(1);
    expect(
      received.some(
        ({ path, body }) => path === "/overflow" && body.includes('"name":"worker.fetch"'),
      ),
    ).toBe(true);
    expect(traceIds.get("/slow")).not.toEqual(traceIds.get("/retry"));

    const custom = new Miniflare({
      ...workerOptions,
      bindings: { ...workerOptions.bindings, CUSTOM_PROPAGATION: true },
    });
    customWorker = custom;
    const routed = await custom.dispatchFetch("https://worker.test/route", {
      headers: { "x-custom-traceparent": `00-${remoteTraceId}-${remoteSpanId}-01` },
    });
    expect(await routed.text()).toBe("route body");
    await vi.waitFor(async () => {
      expect(await getStats("route", custom)).toMatchObject({
        customPropagation: true,
        exported: 3,
        dropped: 0,
      });
    });
    const customDelivery = received.at(-1);
    expect(customDelivery?.path).toBe("/route");
    expect(customDelivery?.body).not.toContain(remoteTraceId);
  } finally {
    releaseSlowReceiver?.();
    await customWorker?.dispose();
    await worker?.dispose();
    collector.closeAllConnections();
    await new Promise<void>((resume, reject) => {
      collector.close((error) => (error ? reject(error) : resume()));
    });
  }
}, 30_000);
