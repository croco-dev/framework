import { resourceFromAttributes } from "@opentelemetry/resources";
import { Token } from "@croco/framework-context";
import { defineCrocoModule, defineCrocoPlugin } from "@croco/framework-module";
import { ProblemFactory } from "@croco/problems-core";
import type { CloudflareHostFetchHandler } from "./fetch";
import { exportWorkerTraces } from "./telemetry/workerTraceExport";
import type { TraceExportResult } from "./telemetry/workerTraceExport";
import {
  createWorkerRequestSampler,
  finalizeWorkerTraceScope,
  installWorkerTraceScope,
  runTracedWorkerRequest,
} from "./telemetry/workerTraceScope";
import type { WorkerTraceScope } from "./telemetry/workerTraceScope";

export type CloudflareWorkersTelemetryOptions = {
  /** Complete OTLP/HTTP traces endpoint. HTTP is allowed only on loopback for local receivers. */
  readonly endpoint: string;
  readonly serviceName: string;
  readonly headers?: HeadersInit;
  /** Fraction of new traces to record. Incoming traceparent is linked independently of sampling. */
  readonly samplingRatio?: number;
};

export type CloudflareWorkersTelemetry = {
  wrapFetch(fetch: CloudflareHostFetchHandler): CloudflareHostFetchHandler;
  /** Isolate-local delivery totals for this application, with no collector payload or credentials. */
  getExportStats(): Readonly<TraceExportResult>;
};

export const CLOUDFLARE_TELEMETRY_TOKEN = new Token<CloudflareWorkersTelemetry>(
  "CloudflareWorkersTelemetry",
);

export function cloudflareWorkersTelemetry(options?: CloudflareWorkersTelemetryOptions) {
  const config = options && readOptions(options);
  return defineCrocoPlugin({
    metadata: {
      name: "cloudflare-workers-telemetry",
      packageName: "@croco/preset-cloudflare",
      maturity: "alpha",
      providedContracts: ["@croco/telemetry-api/Trace"],
      capabilities: [{ id: "telemetry.runtime", kind: "single" }],
      runtimeCompatibility: ["cloudflare-workers"],
      configuration: [
        {
          key: "endpoint",
          required: false,
          description: "Explicit OTLP HTTP trace endpoint, enabling export.",
        },
      ],
      verification: [
        {
          command: "pnpm --filter @croco/preset-cloudflare test",
          reference: "packages/preset-cloudflare/src/tests/CloudflareTelemetryWorker.spec.ts",
        },
      ],
      examples: ["packages/preset-cloudflare/README.md#worker-otlp-traces"],
    },
    modules: [
      defineCrocoModule({
        name: "@croco/preset-cloudflare/telemetry",
        providers: [
          { provide: CLOUDFLARE_TELEMETRY_TOKEN, useFactory: () => createTelemetryRuntime(config) },
        ],
        exports: [CLOUDFLARE_TELEMETRY_TOKEN],
        start: () => {
          if (config) installWorkerTraceScope();
        },
      }),
    ],
  });
}

function createTelemetryRuntime(
  config: ReturnType<typeof readOptions> | undefined,
): CloudflareWorkersTelemetry {
  const totals: TraceExportResult = { exported: 0, dropped: 0, retries: 0, failedBatches: 0 };
  return {
    getExportStats: () => ({ ...totals }),
    wrapFetch(fetchHandler) {
      if (!config) return fetchHandler;
      return async (request, env, ctx) => {
        const scope: WorkerTraceScope = {
          sampler: config.sampler,
          resource: config.resource,
          spans: [],
          closed: false,
          pendingSpans: 0,
          recordDrop: (count) => {
            totals.dropped += count;
          },
        };
        try {
          return await runTracedWorkerRequest(request, scope, () =>
            fetchHandler(request, env, ctx),
          );
        } finally {
          if (scope.spans.length > 0) {
            ctx.waitUntil(
              finalizeWorkerTraceScope(scope).then((spans) =>
                exportWorkerTraces(spans, config.endpoint, config.headers, totals),
              ),
            );
          } else {
            scope.closed = true;
          }
        }
      };
    },
  };
}

function readOptions(options: CloudflareWorkersTelemetryOptions) {
  try {
    const endpoint = new URL(options.endpoint);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    const sampling = options.samplingRatio ?? 1;
    const serviceName = options.serviceName.trim();
    if (
      (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      !serviceName ||
      !Number.isFinite(sampling) ||
      sampling < 0 ||
      sampling > 1
    ) {
      throw invalidConfiguration();
    }
    const headers = new Headers(options.headers);
    headers.set("content-type", "application/json");
    return {
      endpoint,
      headers,
      resource: resourceFromAttributes({ "service.name": serviceName }),
      sampler: createWorkerRequestSampler(sampling),
    };
  } catch {
    throw invalidConfiguration();
  }
}

function invalidConfiguration() {
  return ProblemFactory.internalServerError(
    "CROCO_WORKER_TELEMETRY_CONFIG_INVALID",
    "Worker telemetry requires a valid OTLP traces endpoint, service name, headers and sampling ratio.",
  );
}
