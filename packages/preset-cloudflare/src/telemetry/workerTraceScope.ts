import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  context,
  createContextKey,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import type { Context, Link, Span, SpanOptions, Tracer } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  SamplingDecision,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { ProblemFactory } from "@croco/problems-core";
import type { Resource } from "@opentelemetry/resources";

export const MAX_REQUEST_SPANS = 128;
const FINALIZATION_TIMEOUT_MS = 3000;
const SAFE_ATTRIBUTES = new Set(["http.response.status_code"]);
const REQUEST_SCOPE = createContextKey("@croco/preset-cloudflare/telemetry");
const spanOwners = new WeakMap<ReadableSpan, WorkerTraceScope>();
const propagator = new W3CTraceContextPropagator();
let initialized = false;

export type WorkerTraceScope = {
  sampler: TraceIdRatioBasedSampler;
  resource: Resource;
  spans: ReadableSpan[];
  closed: boolean;
  pendingSpans: number;
  onIdle?: () => void;
  sampling?: { traceId: string; decision: SamplingDecision };
  root?: Span;
  recordDrop(count: number): void;
};

function getScope(ctx: Context): WorkerTraceScope | undefined {
  return ctx.getValue(REQUEST_SCOPE) as WorkerTraceScope | undefined;
}

export function createWorkerRequestSampler(ratio: number): TraceIdRatioBasedSampler {
  return new TraceIdRatioBasedSampler(ratio);
}

export async function finalizeWorkerTraceScope(scope: WorkerTraceScope): Promise<ReadableSpan[]> {
  if (scope.pendingSpans > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FINALIZATION_TIMEOUT_MS);
      scope.onIdle = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    scope.onIdle = undefined;
  }
  scope.closed = true;
  scope.recordDrop(scope.pendingSpans);
  return scope.spans;
}

function resolveWorkerParent(parent: Context): Context {
  const root = getScope(parent)?.root;
  if (!root || !trace.getSpanContext(parent)?.isRemote) return parent;

  // Middleware may extract a remote parent with a different propagator inside the fetch scope.
  // Keep new spans in the trace owned by the Worker request.
  const activeSpan = trace.getSpan(context.active());
  const active = activeSpan?.spanContext();
  const local = active?.traceId === root.spanContext().traceId && !active.isRemote;
  return trace.setSpan(parent, local && activeSpan ? activeSpan : root);
}

type SpanCallback<T> = (span: Span) => T;

class WorkerTracerProvider extends TracerProvider {
  private readonly adaptedTracers = new WeakMap<Tracer, Tracer>();

  override getTracer(...args: Parameters<TracerProvider["getTracer"]>): Tracer {
    const tracer = super.getTracer(...args);
    const cached = this.adaptedTracers.get(tracer);
    if (cached) return cached;

    const adapted: Tracer = {
      startSpan: (name, options, parent = context.active()) =>
        tracer.startSpan(name, options, resolveWorkerParent(parent)),
      startActiveSpan<T>(
        name: string,
        ...spanArgs:
          | [run: SpanCallback<T>]
          | [options: SpanOptions, run: SpanCallback<T>]
          | [options: SpanOptions, parent: Context, run: SpanCallback<T>]
      ): T {
        const options = spanArgs.length === 1 ? {} : spanArgs[0];
        const parent = spanArgs.length === 3 ? spanArgs[1] : context.active();
        const run =
          spanArgs.length === 3 ? spanArgs[2] : spanArgs.length === 2 ? spanArgs[1] : spanArgs[0];
        return tracer.startActiveSpan(name, options, resolveWorkerParent(parent), run);
      },
    };
    this.adaptedTracers.set(tracer, adapted);
    return adapted;
  }
}

export function installWorkerTraceScope(): void {
  if (initialized) return;
  const manager = new AsyncLocalStorageContextManager().enable();
  if (!context.setGlobalContextManager(manager)) {
    manager.disable();
    throw telemetryConflict();
  }
  const provider = new WorkerTracerProvider({
    sampler: {
      shouldSample(parent, traceId) {
        const scope = getScope(parent);
        if (!scope) return { decision: SamplingDecision.NOT_RECORD };
        // The fetch root fixes this request's decision before middleware can extract headers.
        scope.sampling ??= {
          traceId,
          decision: scope.sampler.shouldSample(parent, traceId).decision,
        };
        if (scope.sampling.traceId !== traceId) return { decision: SamplingDecision.NOT_RECORD };
        const { decision } = scope.sampling;
        // Open spans count toward the same budget as spans already collected.
        if (
          decision === SamplingDecision.RECORD_AND_SAMPLED &&
          (scope.closed || scope.pendingSpans + scope.spans.length >= MAX_REQUEST_SPANS)
        ) {
          scope.recordDrop(1);
          return { decision: SamplingDecision.NOT_RECORD };
        }
        return { decision };
      },
      toString: () => "CrocoWorkerRequestSampler",
    },
    spanLimits: {
      attributeCountLimit: 16,
      attributeValueLengthLimit: 128,
      eventCountLimit: 4,
      linkCountLimit: 4,
    },
    spanProcessors: [
      {
        onStart(span, parent) {
          const scope = getScope(parent);
          if (!scope) return;
          scope.pendingSpans++;
          spanOwners.set(span, scope);
        },
        onEnd(span) {
          const scope = spanOwners.get(span);
          if (!scope) return;
          spanOwners.delete(span);
          if (scope.closed) return;
          scope.pendingSpans--;
          scope.spans.push(redactSpan(span, scope.resource));
          if (scope.pendingSpans === 0) scope.onIdle?.();
        },
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  });
  if (!trace.setGlobalTracerProvider(provider)) {
    context.disable();
    throw telemetryConflict();
  }
  if (propagation.fields().length === 0) {
    propagation.setGlobalPropagator(propagator);
  }
  initialized = true;
}

export async function runTracedWorkerRequest(
  request: Request,
  scope: WorkerTraceScope,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const upstream = trace.getSpanContext(
    propagator.extract(ROOT_CONTEXT, request.headers, {
      keys: () => ["traceparent"],
      get: (headers, key) => (key === "traceparent" ? (headers.get(key) ?? undefined) : undefined),
    }),
  );
  // A remote caller may correlate a request with its trace, but cannot choose this request's sampling decision.
  const links: Link[] = upstream ? [{ context: { ...upstream, traceFlags: TraceFlags.NONE } }] : [];
  const parent = ROOT_CONTEXT.setValue(REQUEST_SCOPE, scope);
  const tracer = trace.getTracer("@croco/preset-cloudflare");
  return tracer.startActiveSpan(
    "worker.fetch",
    { kind: SpanKind.SERVER, links },
    parent,
    async (span) => {
      scope.root = span;
      try {
        const response = await next();
        span.setAttribute("http.response.status_code", response.status);
        if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        return response;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

function redactSpan(span: ReadableSpan, resource: Resource): ReadableSpan {
  const { traceId, spanId, traceFlags } = span.spanContext();
  const attributes = Object.fromEntries(
    Object.entries(span.attributes).filter(
      ([key, value]) => SAFE_ATTRIBUTES.has(key) && typeof value === "number",
    ),
  );
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => ({ traceId, spanId, traceFlags }),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: { code: span.status.code },
    attributes,
    events: [],
    links: span.links.map(({ context }) => ({
      context: {
        traceId: context.traceId,
        spanId: context.spanId,
        traceFlags: context.traceFlags,
        isRemote: context.isRemote,
      },
    })),
    resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount:
      span.droppedAttributesCount +
      Object.keys(span.attributes).length -
      Object.keys(attributes).length,
    droppedEventsCount: span.droppedEventsCount + span.events.length,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function telemetryConflict() {
  return ProblemFactory.internalServerError(
    "CROCO_WORKER_TELEMETRY_GLOBAL_CONFLICT",
    "A different OpenTelemetry provider or context manager is already installed in this isolate.",
  );
}
