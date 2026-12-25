import { randomUUID } from "node:crypto";
import {
  Container,
  Context,
  finishRuntimeInspectionRequest,
  type ILogger,
  type RuntimeInspector,
  type RuntimeContext,
  type RuntimeTraceContext,
  recordRuntimeInspectionEvent,
  startRuntimeInspectionRequest,
} from "@croco/framework-context";
import {
  Problem,
  ProblemCategory,
  // Keep this import multiline so strict-contract baseline diagnostics retain stable locations.
  ProblemFactory,
} from "@croco/problems-core";
import type { Hono, Context as HonoContext } from "hono";
import type { ErrorHandler } from "./ErrorHandler";
import { HttpContext, preserveBufferedResponse } from "./HttpContext";
import { runWithResponseRequestScope } from "./ResponseRequestScope";
import { isMiddlewareShortCircuit } from "./middleware/MiddlewareShortCircuit";
import { getSecurityMiddlewareExportName } from "./middleware/SecurityMiddlewareMarker";
import { parseTraceParent, type TraceParent, telemetryMiddleware } from "./middleware/telemetry";
import { mergeVaryHeader } from "./middleware/VaryHeader";
import {
  createRuntimeContext,
  getRuntimeContextInitFromEnv,
  type RuntimeContextInit,
} from "./runtimeContext";
import { describeHttpPipelineGraph } from "./PipelineRunner";
import type { CompiledRoute, MiddlewareFunction } from "./types";

export type RegisterRouteOptions = {
  readonly registerHeadAsGet?: boolean;
};

const HTTP_MIDDLEWARE_MISSING_CONTINUATION_CODE = "CROCO_HTTP_MIDDLEWARE_001";
const HTTP_MIDDLEWARE_MULTIPLE_NEXT_CODE = "CROCO_HTTP_MIDDLEWARE_002";
const LEGACY_MIDDLEWARE_MULTIPLE_NEXT_PROBLEM = {
  code: "transports-http/middleware-next-called-multiple-times",
  category: ProblemCategory.InternalServerError,
} as const;

/**
 * 컴파일된 라우트를 Hono 인스턴스에 등록하고 공통 미들웨어를 적용합니다.
 */
export class CrocoRouteRegistrar {
  private runtimeInspector?: RuntimeInspector;

  constructor(
    private readonly hono: Hono,
    private readonly errorHandler: ErrorHandler,
    private readonly globalMiddlewares: MiddlewareFunction[],
    private readonly logger: ILogger,
    private readonly recordError?: (error: unknown, status: number) => void,
  ) {}

  setRuntimeInspector(inspector: RuntimeInspector): void {
    this.runtimeInspector = inspector;
  }

  register(route: CompiledRoute, options: RegisterRouteOptions = {}): void {
    const method = route.method.toLowerCase();
    const globalMiddlewares = [...this.globalMiddlewares];

    route.pipelineGraph = describeHttpPipelineGraph({
      ...route.pipelineGraphConfig,
      target: route.pipelineGraphConfig?.target ?? `${route.method.toUpperCase()} ${route.path}`,
      middlewares: [telemetryMiddleware(route.path), ...globalMiddlewares],
    });

    const honoHandler = async (c: HonoContext) => {
      const ctx = new HttpContext(c);
      const runtime = resolveRequestRuntimeContext(c, ctx, this.logger);
      const inspector = this.runtimeInspector;
      const inspection = startRuntimeInspectionRequest(
        inspector,
        {
          requestId: runtime.requestId,
          method: ctx.req.method,
          path: ctx.req.path,
          route: route.path,
          url: ctx.req.url,
          headers: ctx.req.headers,
          query: ctx.req.query,
          runtime: this.describeRuntime(runtime),
          trace: this.describeTrace(runtime.trace),
        },
        (error) => this.reportInspectorFailure(error),
      );
      const requestContext = {
        requestId: runtime.requestId,
        inspectionId: inspection?.id,
        traceId: runtime.trace?.traceId,
        spanId: runtime.trace?.spanId,
        traceFlags: runtime.trace?.traceFlags,
        runtime,
        runtimeInspector: inspector,
      };
      return runWithResponseRequestScope(
        requestContext,
        c.req.raw,
        async (releaseAfterFailure, observeResponseTrace) => {
          const middlewares = [
            telemetryMiddleware(route.path, observeResponseTrace),
            ...globalMiddlewares,
          ];
          let middlewareStartedAt: number | undefined;
          try {
            this.recordInspectionEvent(inspector, {
              kind: "request.context",
              outcome: "started",
              details: {
                requestId: runtime.requestId,
                runtimePlatform: runtime.platform,
                traceId: runtime.trace?.traceId,
                spanId: runtime.trace?.spanId,
              },
            });
            this.recordInspectionEvent(inspector, {
              kind: "di.snapshot",
              outcome: "started",
              details: this.getDiagnosticsSnapshot(),
            });
            middlewareStartedAt = Date.now();
            this.recordInspectionEvent(inspector, {
              kind: "middleware.start",
              outcome: "started",
              details: {
                count: middlewares.length,
              },
            });
            let response = await executeMiddlewares(
              ctx,
              middlewares,
              async () => {
                const handlerStartedAt = Date.now();
                this.recordInspectionEvent(inspector, {
                  kind: "handler.start",
                  outcome: "started",
                  name: String(route.methodName),
                  details: {
                    route: route.path,
                    method: route.method,
                  },
                });

                const result = await route.handler(ctx);
                const handlerResponse = this.toResponse(ctx, result, route);
                const resultOutcome = handlerResponse.status >= 400 ? "failed" : "succeeded";
                this.recordInspectionEvent(inspector, {
                  kind: "handler.end",
                  outcome: resultOutcome,
                  name: String(route.methodName),
                  durationMs: Date.now() - handlerStartedAt,
                  details: {
                    resultType: this.describeResult(result),
                    responseStatus: handlerResponse.status,
                  },
                });

                return handlerResponse;
              },
              (record) => this.recordMiddlewareShortCircuit(inspector, record),
            );
            response = withContextResponseHeaders(ctx, response);
            const responseOutcome = response.status >= 400 ? "failed" : "succeeded";
            this.recordInspectionEvent(inspector, {
              kind: "middleware.end",
              outcome: "succeeded",
              durationMs: Date.now() - middlewareStartedAt,
              details: {
                traceId: ctx.get("traceId"),
                telemetryDegraded: ctx.get("telemetryDegraded") ?? false,
                responseStatus: response.status,
              },
            });
            this.finishInspection(inspector, inspection?.id, response, responseOutcome, ctx);
            return response;
          } catch (error) {
            if (error instanceof Response) {
              const response = withContextResponseHeaders(ctx, error);
              const outcome = response.status >= 400 ? "failed" : "succeeded";
              this.recordInspectionEvent(inspector, {
                kind: "middleware.end",
                outcome,
                ...(middlewareStartedAt !== undefined
                  ? { durationMs: Date.now() - middlewareStartedAt }
                  : {}),
                details: {
                  traceId: ctx.get("traceId"),
                  telemetryDegraded: ctx.get("telemetryDegraded") ?? false,
                  responseStatus: response.status,
                },
              });
              this.finishInspection(inspector, inspection?.id, response, outcome, ctx);
              return response;
            }

            this.recordRouteError(inspector, error);
            const response = withContextResponseHeaders(
              ctx,
              this.errorHandler.handleError(error, ctx),
            );
            this.recordError?.(error, response.status);
            this.finishInspection(inspector, inspection?.id, response, "failed", ctx, error);
            releaseAfterFailure(error);
            return response;
          }
        },
        (error) => this.logger.error("Response cancellation failed", { error }),
      );
    };

    const headHandler = async (c: HonoContext) => {
      const response = await honoHandler(c);

      return new Response(null, {
        status: response.status,
        headers: response.headers,
      });
    };

    switch (method) {
      case "get":
        this.hono.get(route.path, honoHandler);
        break;
      case "post":
        this.hono.post(route.path, honoHandler);
        break;
      case "put":
        this.hono.put(route.path, honoHandler);
        break;
      case "patch":
        this.hono.patch(route.path, honoHandler);
        break;
      case "delete":
        this.hono.delete(route.path, honoHandler);
        break;
      case "options":
        this.hono.options(route.path, honoHandler);
        break;
      case "head":
        if (options.registerHeadAsGet) {
          this.hono.get(route.path, headHandler);
        } else {
          this.hono.on("HEAD", route.path, headHandler);
        }
        break;
      case "all":
        this.hono.all(route.path, honoHandler);
        break;
      default:
        throw ProblemFactory.internalServerError(
          "transports-http/unsupported-route-method",
          `Unsupported route method: ${route.method}`,
        );
    }
  }

  private toResponse(ctx: HttpContext, result: unknown, route: CompiledRoute): Response {
    if (result instanceof Response) {
      ctx.res.status = result.status;
      ctx.clearBufferedResponseBody();
      return result;
    }

    if (result === undefined || (result === null && !route.hasResponseBody)) {
      ctx.res.status = route.successStatus ?? 204;
      return toEmptyResponse(ctx, ctx.res.status);
    }
    const successStatus = route.successStatus ?? 200;
    return ctx.jsonResponse(result, isNullBodyStatus(successStatus) ? 200 : successStatus);
  }

  private recordMiddlewareShortCircuit(
    inspector: RuntimeInspector | undefined,
    input: MiddlewareShortCircuitRecord,
  ): void {
    const middlewareName =
      input.middleware === undefined
        ? `middleware[${input.middlewareIndex}]`
        : describeMiddleware(input.middleware, input.middlewareIndex);

    this.recordInspectionEvent(inspector, {
      kind: "middleware.short-circuit",
      outcome: input.outcome,
      name: middlewareName,
      details: {
        middleware: middlewareName,
        middlewareIndex: input.middlewareIndex,
        reason: input.reason,
        ...(input.responseStatus !== undefined ? { responseStatus: input.responseStatus } : {}),
        ...(input.diagnosticCode !== undefined ? { diagnosticCode: input.diagnosticCode } : {}),
      },
    });
  }

  private describeRuntime(runtime: RuntimeContext): Record<string, unknown> {
    return {
      platform: runtime.platform,
      requestId: runtime.requestId,
      capabilities: runtime.capabilities,
    };
  }

  private recordInspectionEvent(
    inspector: RuntimeInspector | undefined,
    input: Parameters<typeof recordRuntimeInspectionEvent>[1],
  ): void {
    recordRuntimeInspectionEvent(inspector, input, (error) => this.reportInspectorFailure(error));
  }

  private getDiagnosticsSnapshot(): Record<string, unknown> {
    try {
      return Container.getDiagnosticsSnapshot();
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      this.reportInspectorFailure(normalizedError);
      return {
        unavailable: true,
        error: {
          name: normalizedError.name,
          message: normalizedError.message,
        },
      };
    }
  }

  private describeTrace(
    traceContext: RuntimeTraceContext | undefined,
  ): Record<string, unknown> | undefined {
    if (!traceContext) {
      return undefined;
    }

    return {
      traceId: traceContext.traceId,
      spanId: traceContext.spanId,
      traceFlags: traceContext.traceFlags,
    };
  }

  private describeResult(result: unknown): string {
    if (result instanceof Response) {
      return "Response";
    }

    if (result === null) {
      return "null";
    }

    if (Array.isArray(result)) {
      return "array";
    }

    return typeof result;
  }

  private recordRouteError(inspector: RuntimeInspector | undefined, error: unknown): void {
    if (!inspector) {
      return;
    }

    if (error instanceof Problem) {
      this.recordInspectionEvent(inspector, {
        kind: "problem",
        outcome: "failed",
        name: error.code,
        details: {
          code: error.code,
          category: error.category,
          status: error.status,
          title: error.title,
          detail: error.detail,
        },
      });
      return;
    }

    const normalizedError = error instanceof Error ? error : new Error(String(error));
    this.recordInspectionEvent(inspector, {
      kind: "error",
      outcome: "failed",
      name: normalizedError.name,
      details: {
        name: normalizedError.name,
        message: normalizedError.message,
      },
    });
  }

  private finishInspection(
    inspector: RuntimeInspector | undefined,
    inspectionId: string | undefined,
    response: Response,
    outcome: "succeeded" | "failed",
    ctx: HttpContext,
    error?: unknown,
  ): void {
    if (!inspector) {
      return;
    }

    this.recordInspectionEvent(inspector, {
      kind: "di.snapshot",
      outcome,
      details: this.getDiagnosticsSnapshot(),
    });
    finishRuntimeInspectionRequest(
      inspector,
      {
        inspectionId,
        status: response.status,
        outcome,
        details: {
          traceId: ctx.get("traceId"),
          telemetryDegraded: ctx.get("telemetryDegraded") ?? false,
          error:
            error instanceof Error
              ? {
                  name: error.name,
                  message: error.message,
                }
              : undefined,
        },
      },
      (error) => this.reportInspectorFailure(error),
    );
  }

  private reportInspectorFailure(error: Error): void {
    try {
      this.logger.warn("Dev Inspector instrumentation failed", {
        name: error.name,
        message: error.message,
      });
    } catch (loggingError) {
      console.warn("Dev Inspector failure logging failed", {
        inspectorErrorName: error.name,
        loggingErrorName: getErrorName(loggingError),
      });
    }
  }

  registerPreflight(path: string): void {
    this.register({
      method: "OPTIONS",
      path,
      methodName: "corsPreflight",
      handler: async () => new Response(null, { status: 404 }),
    });
  }
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "NonErrorThrown";
}

function resolveRequestRuntimeContext(
  c: HonoContext,
  ctx: HttpContext,
  logger: ILogger,
): RuntimeContext {
  const traceContext = parseTraceParent(ctx.header("traceparent") ?? null);
  const fallbackRequestId = ctx.header("x-request-id") ?? randomUUID();
  const existingRuntimeContext = getRuntimeContextInitFromEnv(c.env);
  const init = existingRuntimeContext ?? inferRuntimeContext(c);
  const trace = resolveTrace(init.trace, traceContext);

  return createRuntimeContext(
    withResolvedRuntimeContext(init, { fallbackRequestId, trace, logger }),
  );
}

function withResolvedRuntimeContext(
  init: RuntimeContextInit,
  {
    fallbackRequestId,
    trace,
    logger,
  }: {
    readonly fallbackRequestId: string;
    readonly trace: RuntimeTraceContext | undefined;
    readonly logger: ILogger;
  },
): RuntimeContextInit {
  const capabilities = {
    ...init.capabilities,
    logger: init.capabilities?.logger ?? true,
    trace: init.capabilities?.trace ?? trace !== undefined,
  } as NonNullable<RuntimeContextInit["capabilities"]>;

  return {
    ...init,
    requestId: init.requestId ?? fallbackRequestId,
    logger: init.logger ?? logger,
    trace,
    capabilities,
  } as RuntimeContextInit;
}

function resolveTrace(
  currentTrace: RuntimeTraceContext | undefined,
  traceContext: TraceParent | null,
): RuntimeTraceContext | undefined {
  if (!traceContext) {
    return currentTrace;
  }

  return {
    traceId: traceContext.traceId,
    spanId: traceContext.spanId,
    traceFlags: traceContext.traceFlags,
  };
}

function inferRuntimeContext(c: HonoContext): RuntimeContextInit {
  const executionContext = getExecutionContext(c);

  if (executionContext) {
    return {
      platform: "cloudflare-workers",
      abortSignal: c.req.raw.signal,
      env: toRecord(c.env),
      native: { executionContext },
      waitUntil: (promise) => executionContext.waitUntil(promise),
      capabilities: {
        env: true,
        filesystem: false,
        waitUntil: true,
        flush: false,
        nodeApi: false,
        requestLifecycle: true,
        streamingResponse: true,
        deadline: false,
        abortSignal: true,
        shutdown: false,
      },
    };
  }

  return {
    platform: "node",
    abortSignal: c.req.raw.signal,
    env: process.env,
    capabilities: {
      env: true,
      filesystem: true,
      waitUntil: false,
      flush: false,
      nodeApi: true,
      requestLifecycle: true,
      streamingResponse: true,
      deadline: false,
      abortSignal: true,
      shutdown: false,
    },
  };
}

function getExecutionContext(
  c: HonoContext,
): { waitUntil: (promise: Promise<unknown>) => void } | undefined {
  const candidate = readExecutionContext(c);

  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "waitUntil" in candidate &&
    typeof candidate.waitUntil === "function"
  ) {
    const waitUntil = candidate.waitUntil as (promise: Promise<unknown>) => void;

    return {
      waitUntil: (promise) => waitUntil.call(candidate, promise),
    };
  }

  return undefined;
}

function readExecutionContext(c: HonoContext): unknown {
  try {
    return (c as HonoContext & { executionCtx?: unknown }).executionCtx;
  } catch {
    return undefined;
  }
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  return value as Record<string, unknown>;
}

type MiddlewareShortCircuitRecord = {
  readonly middleware: MiddlewareFunction | undefined;
  readonly middlewareIndex: number;
  readonly outcome: "succeeded" | "failed";
  readonly reason: string;
  readonly responseStatus?: number;
  readonly diagnosticCode?: string;
};

type ResponseOutsideRoute = {
  readonly respond: () => Promise<Response>;
  readonly handleMiddlewareError: (error: unknown) => Response;
};

/**
 * Runs middlewares around a response produced outside a compiled route, such as a static file, and
 * applies the headers they set on the context to that response.
 */
export async function runMiddlewaresAroundResponse(
  ctx: HttpContext,
  middlewares: readonly MiddlewareFunction[],
  { respond, handleMiddlewareError }: ResponseOutsideRoute,
): Promise<Response> {
  const produced: { response?: Response; failure?: { readonly error: unknown } } = {};
  const respondTracked = async () => {
    try {
      produced.response = await respond();
    } catch (error) {
      produced.failure = { error };
      throw error;
    }
    ctx.res.status = produced.response.status;
    return produced.response;
  };

  let response: Response;
  try {
    response = await executeMiddlewares(ctx, middlewares, respondTracked, () => undefined);
  } catch (error) {
    // Failures from producing the response keep the caller's error path, which does not depend on
    // whether middleware is configured; only middleware failures follow the controller-route model.
    if (produced.failure && produced.failure.error === error) {
      throw error;
    }

    response = error instanceof Response ? error : handleMiddlewareError(error);
  }

  await cancelUnsentBody(produced.response, response);
  return withContextResponseHeaders(ctx, response);
}

type ResponseOutsideRouteInRequestContext = {
  readonly logger: ILogger;
  readonly middlewares: readonly MiddlewareFunction[];
  readonly respond: () => Promise<Response>;
  readonly handleMiddlewareError: (error: unknown, ctx: HttpContext) => Response;
};

/**
 * Runs middlewares around a response produced outside a compiled route inside the request context
 * a compiled route gets. Middleware that reads the runtime, such as the rate-limit client identity
 * that comes from the Lambda event or the Workers `cf-connecting-ip` header, then sees the same
 * request the way a controller route does.
 */
export async function runMiddlewaresInRequestContext(
  c: HonoContext,
  { logger, middlewares, respond, handleMiddlewareError }: ResponseOutsideRouteInRequestContext,
): Promise<Response> {
  const ctx = new HttpContext(c);
  const runtime = resolveRequestRuntimeContext(c, ctx, logger);
  return Context.run({ ...runtime.trace, requestId: runtime.requestId, runtime }, () =>
    runMiddlewaresAroundResponse(ctx, middlewares, {
      respond,
      handleMiddlewareError: (error) => handleMiddlewareError(error, ctx),
    }),
  );
}

// A streamed file keeps its descriptor open until the stream is read or cancelled, so a produced
// body that middleware replaced is cancelled instead of being left unread.
async function cancelUnsentBody(produced: Response | undefined, sent: Response): Promise<void> {
  const body = produced?.body;
  if (!body || body === sent.body || body.locked) {
    return;
  }

  // cancel() rejects only for a stream that already failed, which has released its source.
  await body.cancel().catch(() => undefined);
}

async function executeMiddlewares(
  ctx: HttpContext,
  middlewares: readonly MiddlewareFunction[],
  terminal: () => Promise<Response>,
  recordShortCircuit: (record: MiddlewareShortCircuitRecord) => void,
): Promise<Response> {
  let index = -1;
  let response: Response | undefined;

  const dispatch = async (nextIndex: number): Promise<Response> => {
    if (nextIndex <= index) {
      const middlewareIndex = Math.max(0, nextIndex - 1);
      const middleware = middlewares[middlewareIndex];
      recordShortCircuit({
        middleware,
        middlewareIndex,
        outcome: "failed",
        reason: "next-called-multiple-times",
        diagnosticCode: HTTP_MIDDLEWARE_MULTIPLE_NEXT_CODE,
      });
      throw ProblemFactory.internalServerError(
        HTTP_MIDDLEWARE_MULTIPLE_NEXT_CODE,
        "Middleware called next() multiple times",
        {
          extensions: {
            legacyCode: LEGACY_MIDDLEWARE_MULTIPLE_NEXT_PROBLEM.code,
          },
        },
      );
    }

    index = nextIndex;

    const middleware = middlewares[nextIndex];
    if (!middleware) {
      response = await terminal();
      return response;
    }

    let nextCalled = false;
    let downstreamResponse: Response | undefined;
    const middlewareResponse = await middleware(ctx, async () => {
      nextCalled = true;
      downstreamResponse = preserveBufferedResponse(await dispatch(nextIndex + 1));
      return downstreamResponse;
    });
    if (middlewareResponse instanceof Response) {
      if (!nextCalled) {
        recordShortCircuit({
          middleware,
          middlewareIndex: nextIndex,
          outcome: "succeeded",
          reason: "response-returned",
          responseStatus: middlewareResponse.status,
        });
      }

      if (downstreamResponse && middlewareResponse !== downstreamResponse) {
        ctx.clearBufferedResponseBody();
      }
      ctx.res.status = middlewareResponse.status;
      response = middlewareResponse;
      return middlewareResponse;
    }

    if (isMiddlewareShortCircuit(middlewareResponse)) {
      if (nextCalled) {
        recordShortCircuit({
          middleware,
          middlewareIndex: nextIndex,
          outcome: "failed",
          reason: "short-circuit-after-next",
          diagnosticCode: HTTP_MIDDLEWARE_MISSING_CONTINUATION_CODE,
        });
        throw createInvalidMiddlewareResultProblem(middleware, nextIndex);
      }

      response = toShortCircuitResponse(ctx);
      recordShortCircuit({
        middleware,
        middlewareIndex: nextIndex,
        outcome: "succeeded",
        reason: middlewareResponse.reason,
        responseStatus: response.status,
      });
      return response;
    }

    if (nextCalled) {
      if (downstreamResponse) {
        return downstreamResponse;
      }

      if (response) {
        return response;
      }
    }

    recordShortCircuit({
      middleware,
      middlewareIndex: nextIndex,
      outcome: "failed",
      reason: middlewareResponse === undefined ? "missing-next" : "invalid-return",
      diagnosticCode: HTTP_MIDDLEWARE_MISSING_CONTINUATION_CODE,
    });
    throw createInvalidMiddlewareResultProblem(middleware, nextIndex);
  };

  return dispatch(0);
}

function createInvalidMiddlewareResultProblem(
  middleware: MiddlewareFunction,
  middlewareIndex: number,
): Problem {
  return ProblemFactory.internalServerError(
    HTTP_MIDDLEWARE_MISSING_CONTINUATION_CODE,
    "Middleware must return a Response, return shortCircuit(reason), or call next() exactly once.",
    {
      extensions: {
        middleware: describeMiddleware(middleware, middlewareIndex),
        middlewareIndex,
      },
    },
  );
}

function toShortCircuitResponse(ctx: HttpContext): Response {
  if (isNullBodyStatus(ctx.res.status)) {
    return toEmptyResponse(ctx, ctx.res.status);
  }

  return ctx.text("", ctx.res.status);
}

function toEmptyResponse(ctx: HttpContext, status = 204): Response {
  return new Response(null, {
    status,
    headers: ctx.raw.res.headers,
  });
}

function isNullBodyStatus(status: number): boolean {
  // Fetch Response can preserve final null-body statuses in the 2xx-5xx constructor range.
  return status === 204 || status === 205 || status === 304;
}

function describeMiddleware(middleware: MiddlewareFunction, fallbackIndex: number): string {
  const securityExportName = getSecurityMiddlewareExportName(middleware);
  if (securityExportName) {
    return securityExportName;
  }

  if (middleware.name.length > 0) {
    return middleware.name;
  }

  return `middleware[${fallbackIndex}]`;
}

function withContextResponseHeaders(ctx: HttpContext, response: Response): Response {
  const headers = new Headers(response.headers);
  const cookies = new Set(headers.getSetCookie());
  let hasContextHeaders = false;

  const appendCookie = (value: string) => {
    if (!cookies.has(value)) {
      headers.append("set-cookie", value);
      cookies.add(value);
    }
  };

  ctx.raw.res.headers.forEach((value, key) => {
    if (key === "vary") {
      mergeVaryHeader(headers, value);
    } else if (key !== "set-cookie") {
      headers.set(key, value);
    }
    hasContextHeaders = true;
  });

  for (const cookie of ctx.raw.res.headers.getSetCookie()) {
    appendCookie(cookie);
  }

  for (const [key, value] of Object.entries(ctx.res.headers)) {
    if (key.toLowerCase() === "vary") {
      mergeVaryHeader(headers, value);
    } else if (key.toLowerCase() === "set-cookie") {
      appendCookie(value);
    } else {
      headers.set(key, value);
    }
    hasContextHeaders = true;
  }

  if (!hasContextHeaders) {
    return response;
  }

  const vary = headers.get("Vary");
  if (vary) {
    ctx.raw.header("Vary", vary);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
