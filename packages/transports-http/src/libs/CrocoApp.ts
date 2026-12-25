import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { DiagnosticsCollector } from "@croco/diagnostics-core";
import {
  Container,
  getDeclaredComponentScope,
  type ILogger,
  LOGGER_TOKEN,
  type RequestPipelineGraph,
} from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import { Problem, ProblemCategory, ProblemFactory } from "@croco/problems-core";
import { extractRouteIR } from "@croco/protocols-core";
import {
  getControllerMeta,
  getFilters,
  getGuards,
  getInterceptors,
  getParamsMeta,
  getPipes,
  type Constructor,
} from "@croco/protocols-rest";
import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import { type Context, type Handler, Hono } from "hono";
import { getMimeType } from "hono/utils/mime";
import { CrocoLambdaAdapter, type LambdaHandlerOptions } from "./CrocoLambdaAdapter";
import {
  CrocoRouteRegistrar,
  runMiddlewaresAroundResponse,
  runMiddlewaresInRequestContext,
} from "./CrocoRouteRegistrar";
import { HttpContext } from "./HttpContext";
import { isGracefulShutdownActive } from "./middleware/GracefulShutdownMiddleware.js";
import {
  DEV_INSPECTOR_ENDPOINT_PATH,
  type DevInspectorExposureMode,
  authorizeDevInspectorRequest,
  resolveDevInspector,
  resolveDevInspectorEndpointPolicy,
} from "./devInspectorEndpoint";
import { ErrorHandler } from "./ErrorHandler";
import { HealthCheckRegistry } from "./HealthCheckRegistry";
import { PipelineRunner } from "./PipelineRunner";
import {
  DIAGNOSTICS_ENDPOINT_PATH,
  METRICS_ENDPOINT_PATH,
  STANDARD_DIAGNOSTICS_ENDPOINT_PATH,
  type DiagnosticsExposureMode,
  authorizeDiagnosticsRequest,
  createOperationalMetricsResponse,
  createDefaultDiagnosticsCollector,
  resolveDiagnosticsEndpointPolicy,
  sanitizeHealthCheckResult,
  sanitizeDiagnosticsReport,
} from "./operationalEndpoints";

import {
  hasSecurityMiddlewareCapability,
  type SecurityMiddlewareCapability,
  type SecurityMiddlewareExportName,
} from "./middleware/SecurityMiddlewareMarker";
import {
  assertNoOperationalRouteConflicts,
  type CompileOptions,
  RouteCompiler,
} from "./RouteCompiler";
import { type RuntimeContextInit, withRuntimeContextEnv } from "./runtimeContext";
import type {
  AppConfig,
  BootstrapValidationPolicy,
  CompiledRoute,
  LambdaHandler,
  ListenOptions,
  NodeRequestHandler,
} from "./types";
import type { NodeServerHandle } from "./types";
type SecurityValidationMode = NonNullable<AppConfig["securityValidation"]>;
type DiValidationMode = NonNullable<AppConfig["diValidation"]>;
type HonoFetchExecutionContext = Parameters<Hono["fetch"]>[2];
type FetchRuntimeOptions = {
  env?: Record<string, unknown>;
  executionContext?: HonoFetchExecutionContext;
};
type NodeServerEnv = HttpBindings | Http2Bindings;

type StaticFileServingOptions = {
  readonly cacheControl: string | false;
  readonly streamThresholdBytes: number;
  readonly spaFallbackCacheControl: string | false;
};

type DiBootstrapDiagnostic = {
  readonly code: string;
  readonly message: string;
  readonly provider?: string;
  readonly usages?: readonly string[];
  readonly causeCode?: string;
};

type RequiredSecurityMiddleware = {
  readonly capability: SecurityMiddlewareCapability;
  readonly exportName: SecurityMiddlewareExportName;
};

const SECURITY_MIDDLEWARE_VALIDATION_CODE = "CROCO_HTTP_SECURITY_001";
const DIAGNOSTICS_RECORD_FAILURE_CODE = "CROCO_HTTP_DIAGNOSTICS_001";
const LEGACY_SECURITY_MIDDLEWARE_VALIDATION_CODE = "transports-http/security-middleware-validation";
const LEGACY_SECURITY_MIDDLEWARE_VALIDATION_PROBLEM = {
  code: LEGACY_SECURITY_MIDDLEWARE_VALIDATION_CODE,
  category: ProblemCategory.InternalServerError,
} as const;

const STATIC_DEFAULT_MAX_AGE_SECONDS = 3600;
const STATIC_SPA_FALLBACK_MAX_AGE_SECONDS = 0;
const STATIC_DEFAULT_STREAM_THRESHOLD_BYTES = 1024 * 1024;

const REQUIRED_SECURITY_MIDDLEWARES: readonly RequiredSecurityMiddleware[] = [
  {
    capability: "security-headers",
    exportName: "securityHeadersMiddleware",
  },
  {
    capability: "cors",
    exportName: "corsMiddleware",
  },
  {
    capability: "body-limit",
    exportName: "bodyLimitMiddleware",
  },
  {
    capability: "rate-limit",
    exportName: "rateLimitHttpMiddleware",
  },
] as const;

function createFetchRuntimeOptions(
  env: Record<string, unknown> | undefined,
  executionContext?: HonoFetchExecutionContext,
): FetchRuntimeOptions {
  const options: FetchRuntimeOptions = {};

  if (env) {
    options.env = env;
  }
  if (executionContext) {
    options.executionContext = executionContext;
  }

  return options;
}

/**
 * 컨트롤러를 컴파일해 Hono 앱, Lambda 핸들러, Node 서버로 실행하는 HTTP 애플리케이션입니다.
 */
export class CrocoApp {
  private hono: Hono;
  private readonly honoFetch: Hono["fetch"];
  private explicitHeadHono: Hono;
  private readonly explicitHeadHonoFetch: Hono["fetch"];
  private readonly explicitHeadRouteMisses = new WeakMap<Request, number>();
  private routes: CompiledRoute[] = [];
  private booted = false;
  private nodeStaticRoutesRegistered = false;
  private routeRegistrar: CrocoRouteRegistrar;
  private explicitHeadRouteRegistrar: CrocoRouteRegistrar;
  private lambdaAdapter: CrocoLambdaAdapter;
  private diagnosticsCollector?: DiagnosticsCollector;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: ILogger,
    private readonly errorHandler: ErrorHandler,
    private readonly healthCheckRegistry: HealthCheckRegistry,
  ) {
    const generatedControllers = Container.getGeneratedProviderTokens(
      "rest-controller",
    ) as readonly Constructor[];
    this.config = {
      ...config,
      controllers: [...new Set([...config.controllers, ...generatedControllers])],
    };
    this.hono = new Hono();
    this.honoFetch = this.hono.fetch.bind(this.hono) as Hono["fetch"];
    this.hono.fetch = ((request, env, executionContext) =>
      this.dispatch(
        request,
        undefined,
        createFetchRuntimeOptions(env as Record<string, unknown> | undefined, executionContext),
      )) as Hono["fetch"];
    this.explicitHeadHono = new Hono();
    this.explicitHeadHonoFetch = this.explicitHeadHono.fetch.bind(
      this.explicitHeadHono,
    ) as Hono["fetch"];
    this.routeRegistrar = new CrocoRouteRegistrar(
      this.hono,
      this.errorHandler,
      this.config.middlewares ?? [],
      this.logger,
      (error, status) => this.recordDiagnosticsError(error, status),
    );
    this.explicitHeadRouteRegistrar = new CrocoRouteRegistrar(
      this.explicitHeadHono,
      this.errorHandler,
      this.config.middlewares ?? [],
      this.logger,
      (error, status) => this.recordDiagnosticsError(error, status),
    );
    this.lambdaAdapter = new CrocoLambdaAdapter({
      fetch: (request, env, executionContext) =>
        this.dispatch(
          request,
          undefined,
          createFetchRuntimeOptions(env as Record<string, unknown> | undefined, executionContext),
        ),
    });
  }

  private boot(options: CompileOptions = {}): void {
    if (this.booted) return;

    this.validateSecurityMiddlewareContract();
    this.restoreControllerRegistrations();
    const diValidationMode = this.validateDiBootstrapContract();

    const systemRoutes = this.createSystemRoutes();

    const compiler = new RouteCompiler(
      this.logger,
      new PipelineRunner(this.errorHandler, this.logger, (error, status) =>
        this.recordDiagnosticsError(error, status),
      ),
    );
    this.routes = compiler.compile(this.config.controllers, {
      ...options,
      container:
        options.container ??
        createRouteCompileContainer({ allowImplicitConstruction: diValidationMode !== "enforce" }),
      ...(this.config.globalGuards === undefined ? {} : { globalGuards: this.config.globalGuards }),
      ...(this.config.globalInterceptors === undefined
        ? {}
        : { globalInterceptors: this.config.globalInterceptors }),
      ...(this.config.globalFilters === undefined
        ? {}
        : { globalFilters: this.config.globalFilters }),
      ...(this.config.globalPipes === undefined ? {} : { globalPipes: this.config.globalPipes }),
    });

    assertNoOperationalRouteConflicts(this.routes, systemRoutes);

    for (const [path, handler] of systemRoutes) {
      this.hono.get(path, handler);
    }

    const registrationRoutes = [...this.routes].sort(compareRoutePathSpecificity);

    for (const route of registrationRoutes.filter((r) => r.method.toUpperCase() === "HEAD")) {
      this.explicitHeadRouteRegistrar.register(route, { registerHeadAsGet: true });
    }
    this.explicitHeadHono.get("*", (c) => {
      this.markExplicitHeadRouteMiss(c.req.raw);
      return new Response(null, { status: 404 });
    });

    for (const route of registrationRoutes) {
      if (route.method.toUpperCase() !== "HEAD") {
        this.routeRegistrar.register(route);
      }
    }

    if (
      this.config.middlewares?.some((middleware) =>
        hasSecurityMiddlewareCapability(middleware, "cors"),
      )
    ) {
      const explicitOptionsPaths = new Set(
        this.routes
          .filter((route) => ["OPTIONS", "ALL"].includes(route.method.toUpperCase()))
          .map((route) => route.path),
      );
      for (const path of new Set(this.routes.map((route) => route.path))) {
        if (!explicitOptionsPaths.has(path)) {
          this.routeRegistrar.registerPreflight(path);
        }
      }
    }

    this.booted = true;
  }

  private restoreControllerRegistrations(): void {
    for (const controller of this.config.controllers) {
      const metadata = getControllerMeta(controller);
      if (metadata === undefined || Container.getComponentMetadata(controller) !== undefined) {
        continue;
      }

      Container.register(controller, getDeclaredComponentScope(controller) ?? "singleton");
      if (metadata.sourceLocation) {
        Container.setComponentSourceLocation(controller, {
          file: metadata.sourceLocation.path,
          ...(metadata.sourceLocation.line === undefined
            ? {}
            : { line: metadata.sourceLocation.line }),
          ...(metadata.sourceLocation.column === undefined
            ? {}
            : { column: metadata.sourceLocation.column }),
        });
      }
    }
  }

  private validateSecurityMiddlewareContract(): void {
    const validationMode = this.getSecurityValidationMode();

    if (validationMode === "off") {
      return;
    }

    const middlewares = this.config.middlewares ?? [];
    const missingMiddlewares = REQUIRED_SECURITY_MIDDLEWARES.filter(
      (requiredMiddleware) =>
        !middlewares.some((middleware) =>
          hasSecurityMiddlewareCapability(middleware, requiredMiddleware.capability),
        ),
    );

    if (missingMiddlewares.length === 0) {
      return;
    }

    const middlewareList = missingMiddlewares.map(({ exportName }) => exportName).join(", ");
    const message =
      `Missing required security middleware: ${middlewareList}. ` +
      "Add the required middleware or set securityValidation: 'off' (or unsafeSkipSecurityValidation: true) during migration.";

    if (validationMode === "warn") {
      this.logger.warn(message);
      return;
    }

    throw ProblemFactory.internalServerError(SECURITY_MIDDLEWARE_VALIDATION_CODE, message, {
      extensions: {
        legacyCode: LEGACY_SECURITY_MIDDLEWARE_VALIDATION_PROBLEM.code,
      },
    });
  }

  private validateDiBootstrapContract(): DiValidationMode {
    const validationMode = this.getDiValidationMode();

    if (validationMode === "off") {
      return validationMode;
    }

    const diagnostics = this.collectDiBootstrapDiagnostics();

    try {
      Container.validate({
        force: true,
        ...(Container.getActiveScopeId()
          ? { roots: [...this.collectDiBootstrapProviders().keys()] }
          : {}),
      });
    } catch (error) {
      diagnostics.push(this.createContainerValidationDiagnostic(error));
    }

    if (diagnostics.length === 0) {
      return validationMode;
    }

    const message =
      `DI bootstrap validation failed: ${diagnostics
        .map((diagnostic) => diagnostic.message)
        .join("; ")}. ` +
      "Register the missing provider(s) or set diValidation: 'off' (or unsafeSkipDiValidation: true) during migration.";

    if (validationMode === "warn") {
      this.logger.warn(message);
      return validationMode;
    }

    throw ProblemFactory.internalServerError("transports-http/di-bootstrap-validation", message, {
      extensions: {
        diagnostics,
      },
    });
  }

  private getDiValidationMode(): DiValidationMode {
    if (this.config.unsafeSkipDiValidation) {
      return "off";
    }

    if (this.config.diValidation) {
      return this.config.diValidation;
    }

    const envMode = process.env["CROCO_HTTP_DI_VALIDATION"];

    if (envMode === "off" || envMode === "warn" || envMode === "enforce") {
      return envMode;
    }

    return process.env["NODE_ENV"] === "development" || process.env["NODE_ENV"] === "test"
      ? "warn"
      : "enforce";
  }

  private collectDiBootstrapDiagnostics(): DiBootstrapDiagnostic[] {
    return Array.from(this.collectDiBootstrapProviders().entries())
      .filter(([provider]) => !this.isDiProviderRegistered(provider))
      .map(([provider, usages]) => ({
        code: "transports-http/di-missing-provider",
        provider: provider.name || "<anonymous>",
        usages: Array.from(usages).sort(),
        message: `Provider ${provider.name || "<anonymous>"} is not registered for ${Array.from(
          usages,
        )
          .sort()
          .join(", ")}`,
      }));
  }

  private collectDiBootstrapProviders(): ReadonlyMap<Constructor, ReadonlySet<string>> {
    const providerUsages = new Map<Constructor, Set<string>>();
    const addProvider = (provider: unknown, usage: string): void => {
      if (typeof provider !== "function") {
        return;
      }

      const constructor = provider as Constructor;
      const usages = providerUsages.get(constructor) ?? new Set<string>();
      usages.add(usage);
      providerUsages.set(constructor, usages);
    };

    this.config.controllers.forEach((controller) => {
      addProvider(controller, `controller ${controller.name || "<anonymous>"}`);

      for (const routeIR of extractRouteIR(controller)) {
        const route = `${routeIR.httpMethod.toUpperCase()} ${routeIR.path}`;

        getGuards(controller, routeIR.methodName).forEach((guard) =>
          addProvider(guard, `guard ${guard.name || "<anonymous>"} for ${route}`),
        );
        getInterceptors(controller, routeIR.methodName).forEach((interceptor) =>
          addProvider(interceptor, `interceptor ${interceptor.name || "<anonymous>"} for ${route}`),
        );
        getFilters(controller, routeIR.methodName).forEach((filter) =>
          addProvider(filter, `filter ${filter.name || "<anonymous>"} for ${route}`),
        );
        getPipes(controller, routeIR.methodName).forEach((pipe) =>
          addProvider(pipe, `pipe ${pipe.name || "<anonymous>"} for ${route}`),
        );
        getParamsMeta(controller, routeIR.methodName).forEach((param) => {
          param.pipes?.forEach((pipe) =>
            addProvider(pipe, `parameter pipe for ${route} argument ${param.index}`),
          );
        });
      }
    });

    this.config.globalGuards?.forEach((guard) => addProvider(guard, "global guard"));
    this.config.globalInterceptors?.forEach((interceptor) =>
      addProvider(interceptor, "global interceptor"),
    );
    this.config.globalFilters?.forEach((filter) => addProvider(filter, "global filter"));
    this.config.globalPipes?.forEach((pipe) => addProvider(pipe, "global pipe"));

    return providerUsages;
  }

  private isDiProviderRegistered(provider: Constructor): boolean {
    return Container.getComponentMetadata(provider) !== undefined || Container.has(provider);
  }

  private createContainerValidationDiagnostic(error: unknown): DiBootstrapDiagnostic {
    const cause = error instanceof Error ? error : undefined;
    const causeCode = error instanceof Problem ? error.code : undefined;
    const detail = error instanceof Problem ? error.detail : cause?.message;
    const message = detail ?? "Container.validate() failed during HTTP bootstrap.";

    return {
      code: "transports-http/di-bootstrap-validation",
      message,
      ...(causeCode ? { causeCode } : {}),
    };
  }

  private getSecurityValidationMode(): SecurityValidationMode {
    if (this.config.unsafeSkipSecurityValidation) {
      return "off";
    }

    if (this.config.securityValidation) {
      return this.config.securityValidation;
    }

    const envMode = process.env["CROCO_HTTP_SECURITY_VALIDATION"];

    if (envMode === "off" || envMode === "warn" || envMode === "enforce") {
      return envMode;
    }

    return "enforce";
  }

  private createSystemRoutes(): ReadonlyMap<string, Handler> {
    const routes = new Map<string, Handler>();
    routes.set("/health", async (c) => {
      const result = sanitizeHealthCheckResult(
        await this.healthCheckRegistry.check({ signal: c.req.raw.signal }),
      );
      return c.json(result, result.status === "up" ? 200 : 503);
    });

    routes.set("/health/live", (c) => c.json({ status: "ok" }, 200));

    const readinessHandler = async (c: Context) => {
      if (isGracefulShutdownActive(this.config.middlewares)) {
        return c.json({ status: "down", results: [] }, 503);
      }
      const result = sanitizeHealthCheckResult(
        await this.healthCheckRegistry.checkReadiness({ signal: c.req.raw.signal }),
      );
      if (isGracefulShutdownActive(this.config.middlewares)) {
        return c.json({ status: "down", results: [] }, 503);
      }
      return c.json(result, result.status === "up" ? 200 : 503);
    };

    routes.set("/health/ready", readinessHandler);
    routes.set("/ready", readinessHandler);

    const diagnosticsPolicy = resolveDiagnosticsEndpointPolicy(this.config.diagnostics);
    if (diagnosticsPolicy.exposure !== "off") {
      this.diagnosticsCollector =
        diagnosticsPolicy.collector ??
        createDefaultDiagnosticsCollector(diagnosticsPolicy.providers ?? []);
      const collector = this.diagnosticsCollector;

      const registerDiagnosticsRoute = (path: string): void => {
        routes.set(
          path,
          this.withConfiguredRateLimit(diagnosticsPolicy.exposure, async (c) => {
            if (!(await authorizeDiagnosticsRequest(c, diagnosticsPolicy))) {
              return c.json({ error: "Forbidden" }, 403, { "Cache-Control": "no-store" });
            }

            const report = await collector.getReport();
            return c.json(sanitizeDiagnosticsReport(report, diagnosticsPolicy), 200, {
              "Cache-Control": "no-store",
            });
          }),
        );
      };

      registerDiagnosticsRoute(STANDARD_DIAGNOSTICS_ENDPOINT_PATH);
      registerDiagnosticsRoute(DIAGNOSTICS_ENDPOINT_PATH);
    }

    const devInspectorPolicy = resolveDevInspectorEndpointPolicy(this.config.devInspector);
    if (devInspectorPolicy.exposure !== "off") {
      const inspector = resolveDevInspector(devInspectorPolicy);
      this.routeRegistrar.setRuntimeInspector(inspector);
      this.explicitHeadRouteRegistrar.setRuntimeInspector(inspector);

      routes.set(
        DEV_INSPECTOR_ENDPOINT_PATH,
        this.withConfiguredRateLimit(devInspectorPolicy.exposure, async (c) => {
          if (!(await authorizeDevInspectorRequest(c, devInspectorPolicy))) {
            return c.json({ error: "Forbidden" }, 403, { "Cache-Control": "no-store" });
          }

          return c.json(inspector.snapshot(), 200, { "Cache-Control": "no-store" });
        }),
      );
    }

    routes.set(METRICS_ENDPOINT_PATH, (c) =>
      c.json(
        createOperationalMetricsResponse(this.healthCheckRegistry.getRegisteredCheckCount()),
        200,
        { "Cache-Control": "no-store" },
      ),
    );
    return routes;
  }

  // Token and custom exposure authenticate callers that may be untrusted, so each attempt is charged
  // to the app's own rate limiter before authorization runs. Health, readiness and metrics checks and
  // private exposure have no credential to guess and stay unlimited.
  private withConfiguredRateLimit(
    exposure: DiagnosticsExposureMode | DevInspectorExposureMode,
    handler: (c: Context) => Promise<Response>,
  ): Handler {
    const rateLimitMiddlewares = (this.config.middlewares ?? []).filter((middleware) =>
      hasSecurityMiddlewareCapability(middleware, "rate-limit"),
    );
    if ((exposure !== "token" && exposure !== "custom") || rateLimitMiddlewares.length === 0) {
      return handler;
    }

    return (c) =>
      runMiddlewaresInRequestContext(c, {
        logger: this.logger,
        middlewares: rateLimitMiddlewares,
        respond: () => handler(c),
        handleMiddlewareError: (error, ctx) => this.handleOutsideRouteMiddlewareError(error, ctx),
      });
  }

  private handleOutsideRouteMiddlewareError(error: unknown, ctx: HttpContext): Response {
    const response = this.errorHandler.handleError(error, ctx);
    this.recordDiagnosticsError(error, response.status);
    return response;
  }

  private recordDiagnosticsError(error: unknown, status: number): void {
    if (status < 500 || !this.diagnosticsCollector) {
      return;
    }

    try {
      this.diagnosticsCollector.recordError({
        timestamp: new Date().toISOString(),
        component: "http",
        code: error instanceof Problem ? error.code : "UNHANDLED_ERROR",
        message: error instanceof Error ? error.message : "An unexpected error occurred",
      });
    } catch (recordingError) {
      const warning = {
        code: DIAGNOSTICS_RECORD_FAILURE_CODE,
        errorType: typeof recordingError,
      };
      const fallbackWarning = (): void => {
        try {
          console.warn("Diagnostics error recording warning failed", warning);
        } catch {
          return;
        }
      };

      try {
        const loggingResult: unknown = this.logger.warn(
          "Diagnostics error recording failed",
          warning,
        );
        void Promise.resolve(loggingResult).catch(fallbackWarning);
      } catch {
        fallbackWarning();
      }
    }
  }

  lambdaHandler(options: LambdaHandlerOptions = {}): LambdaHandler {
    this.boot();
    return this.lambdaAdapter.createHandler({ ...options, logger: options.logger ?? this.logger });
  }

  getHono(): Hono {
    this.boot();
    return this.hono;
  }

  describeRequestPipelineGraphs(): readonly RequestPipelineGraph[] {
    this.boot();
    return this.routes
      .map((route) => route.pipelineGraph)
      .filter((graph): graph is RequestPipelineGraph => graph !== undefined);
  }

  describeBootstrapValidationPolicy(): BootstrapValidationPolicy {
    return {
      di: this.getDiValidationMode(),
      security: this.getSecurityValidationMode(),
    };
  }

  nodeHandler(): NodeRequestHandler {
    this.boot();
    return (request, env) => this.dispatch(request, undefined, createFetchRuntimeOptions(env));
  }

  async listen(
    port: number,
    options?: ListenOptions | (() => void),
    callback?: () => void,
  ): Promise<NodeServerHandle> {
    this.boot();

    const listenOptions = typeof options === "function" ? undefined : options;
    const onListen = typeof options === "function" ? options : callback;

    this.registerNodeStaticRoutes(listenOptions);

    const { createAdaptorServer } = await import("@hono/node-server");
    const { bindGracefulShutdownServer } =
      await import("./middleware/GracefulShutdownMiddleware.js");
    const handler = this.nodeHandler();
    const server = createAdaptorServer({
      fetch: (request: Request, env: NodeServerEnv) =>
        handler(request, env as Record<string, unknown> | undefined),
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          server.off("error", onError);
          server.off("listening", onListening);
        };
        const onError = (error: unknown) => {
          cleanup();
          reject(error);
        };
        const onListening = () => {
          cleanup();
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        try {
          server.listen(port);
        } catch (error) {
          onError(error);
        }
      });

      for (const middleware of this.config.middlewares ?? []) {
        bindGracefulShutdownServer(middleware, server);
      }
      this.logger.info(`Server running on http://localhost:${port}`);
      onListen?.();
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw ProblemFactory.internalServerError(
        "transports-http/listen-failed",
        "The Node HTTP listener could not start.",
        error instanceof Error ? { cause: error } : {},
      );
    }

    return server;
  }

  async fetch(
    request: Request,
    runtimeContext?: RuntimeContextInit,
    options: FetchRuntimeOptions = {},
  ): Promise<Response> {
    this.boot();

    return this.dispatch(request, runtimeContext, options);
  }

  private async dispatch(
    request: Request,
    runtimeContext?: RuntimeContextInit,
    options: FetchRuntimeOptions = {},
  ): Promise<Response> {
    const env = runtimeContext ? withRuntimeContextEnv(options.env, runtimeContext) : options.env;

    if (request.method.toUpperCase() === "HEAD") {
      const explicitHeadResponse = await this.explicitHeadHonoFetch(
        request,
        env,
        options.executionContext,
      );

      if (!this.consumeExplicitHeadRouteMiss(request)) {
        return explicitHeadResponse;
      }
    }

    return this.honoFetch(request, env, options.executionContext);
  }

  private markExplicitHeadRouteMiss(request: Request): void {
    const count = this.explicitHeadRouteMisses.get(request) ?? 0;
    this.explicitHeadRouteMisses.set(request, count + 1);
  }

  private consumeExplicitHeadRouteMiss(request: Request): boolean {
    const count = this.explicitHeadRouteMisses.get(request);

    if (!count) {
      return false;
    }

    if (count === 1) {
      this.explicitHeadRouteMisses.delete(request);
    } else {
      this.explicitHeadRouteMisses.set(request, count - 1);
    }

    return true;
  }

  private registerNodeStaticRoutes(options?: ListenOptions): void {
    if (this.nodeStaticRoutesRegistered || !options?.staticDir) {
      return;
    }

    const staticDir = resolve(options.staticDir);
    const spaFallback = options.spaFallback ?? false;
    const servingOptions = this.resolveStaticFileServingOptions(options);
    // Controller routes run every global middleware; static documents only take the configured
    // security headers so the same anti-framing and nosniff policy covers the app shell.
    const securityHeaderMiddlewares = (this.config.middlewares ?? []).filter((middleware) =>
      hasSecurityMiddlewareCapability(middleware, "security-headers"),
    );
    const withSecurityHeaders = (c: Context, respond: () => Promise<Response>) => {
      if (securityHeaderMiddlewares.length === 0) {
        return respond();
      }

      const ctx = new HttpContext(c);
      return runMiddlewaresAroundResponse(ctx, securityHeaderMiddlewares, {
        respond,
        handleMiddlewareError: (error) => this.handleOutsideRouteMiddlewareError(error, ctx),
      });
    };

    this.hono.get("*", async (c, next) => {
      const requestPath = this.normalizeRequestPath(c.req.path);
      const filePath = await this.resolveStaticFilePath(staticDir, requestPath);

      if (filePath) {
        return withSecurityHeaders(c, () =>
          this.respondWithStaticFile(
            filePath,
            c.req.raw,
            servingOptions.cacheControl,
            servingOptions.streamThresholdBytes,
          ),
        );
      }

      if (!spaFallback || this.shouldSkipSpaFallback(c.req.path, c.req.header("accept"))) {
        return next();
      }

      const indexPath = await this.resolveStaticFilePath(staticDir, "/index.html");

      if (!indexPath) {
        return next();
      }

      return withSecurityHeaders(c, () =>
        this.respondWithStaticFile(
          indexPath,
          c.req.raw,
          servingOptions.spaFallbackCacheControl,
          servingOptions.streamThresholdBytes,
        ),
      );
    });

    this.nodeStaticRoutesRegistered = true;
  }

  private normalizeRequestPath(requestPath: string): string {
    if (requestPath === "/") {
      return "/index.html";
    }

    return requestPath;
  }

  private async resolveStaticFilePath(
    staticDir: string,
    requestPath: string,
  ): Promise<string | null> {
    const normalizedRelativePath = normalize(requestPath).replace(/^([/\\])+/, "");
    const filePath = resolve(join(staticDir, normalizedRelativePath));

    if (
      !this.isPathInsideDirectory(staticDir, filePath) ||
      this.isHiddenStaticPath(normalizedRelativePath)
    ) {
      return null;
    }

    try {
      if (!(await stat(filePath)).isFile()) {
        return null;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") {
        return null;
      }
      throw error;
    }

    return filePath;
  }

  // Dot segments usually hold deployment metadata (.env, .git) rather than assets, so they are
  // answered like missing paths. RFC 8615 places only the root `.well-known` segment in URL space.
  private isHiddenStaticPath(relativePath: string): boolean {
    return relativePath
      .split(/[/\\]/)
      .some(
        (segment, index) => segment.startsWith(".") && !(index === 0 && segment === ".well-known"),
      );
  }

  private isPathInsideDirectory(baseDir: string, targetPath: string): boolean {
    return targetPath === baseDir || targetPath.startsWith(`${baseDir}${sep}`);
  }

  private shouldSkipSpaFallback(requestPath: string, acceptHeader?: string): boolean {
    if (extname(requestPath) !== "") {
      return true;
    }

    if (!acceptHeader) {
      return false;
    }

    const acceptedTypes = acceptHeader
      .split(",")
      .map((value) => value.split(";", 1)[0]?.trim().toLowerCase())
      .filter((value): value is string => Boolean(value));

    return !acceptedTypes.some((value) => value === "text/html" || value === "*/*");
  }

  private resolveStaticFileServingOptions(options?: ListenOptions): StaticFileServingOptions {
    const streamThresholdBytes =
      options?.staticStreamThresholdBytes ?? STATIC_DEFAULT_STREAM_THRESHOLD_BYTES;

    return {
      cacheControl:
        options?.staticCacheControl ?? `public, max-age=${STATIC_DEFAULT_MAX_AGE_SECONDS}`,
      streamThresholdBytes:
        Number.isFinite(streamThresholdBytes) && streamThresholdBytes >= 0
          ? streamThresholdBytes
          : STATIC_DEFAULT_STREAM_THRESHOLD_BYTES,
      spaFallbackCacheControl:
        options?.staticSpaFallbackCacheControl ??
        `public, max-age=${STATIC_SPA_FALLBACK_MAX_AGE_SECONDS}, must-revalidate`,
    };
  }

  private async respondWithStaticFile(
    filePath: string,
    request: Request,
    cacheControl: string | false,
    streamThresholdBytes: number,
  ): Promise<Response> {
    let stats: { size: number; mtime: Date; mtimeMs: number };
    try {
      stats = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return new Response("404 Not Found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=UTF-8" },
        });
      }
      throw error;
    }
    const etag = `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
    const lastModified = stats.mtime.toUTCString();
    const headers: Record<string, string> = {
      "content-type": getMimeType(filePath) ?? "application/octet-stream",
      etag,
      "last-modified": lastModified,
    };

    if (cacheControl !== false) {
      headers["cache-control"] = cacheControl;
    }

    if (this.matchesStaticPrecondition(request, etag, stats.mtime)) {
      return new Response(null, { status: 304, headers });
    }

    if (request.method.toUpperCase() === "HEAD") {
      return new Response(null, {
        headers: { ...headers, "content-length": stats.size.toString() },
      });
    }

    if (stats.size >= streamThresholdBytes) {
      const body = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;

      return new Response(body, {
        headers: { ...headers, "content-length": stats.size.toString() },
      });
    }

    const file = await readFile(filePath);

    return new Response(file, { headers });
  }

  private matchesStaticPrecondition(request: Request, etag: string, mtime: Date): boolean {
    const ifNoneMatch = request.headers.get("if-none-match");

    if (ifNoneMatch) {
      const expected = etag.replace(/^W\//, "");

      return splitEntityTagList(ifNoneMatch)
        .map((value) => value.trim().replace(/^W\//, ""))
        .some((value) => value === "*" || value === expected);
    }

    const ifModifiedSince = request.headers.get("if-modified-since");

    if (ifModifiedSince) {
      const sinceTime = Date.parse(ifModifiedSince);

      if (Number.isNaN(sinceTime)) {
        return false;
      }

      return Math.floor(mtime.getTime() / 1000) <= Math.floor(sinceTime / 1000);
    }

    return false;
  }
}

function splitEntityTagList(header: string): string[] {
  const tags: string[] = [];
  let current = "";
  let inQuotes = false;

  for (const char of header) {
    if (char === '"') {
      inQuotes = !inQuotes;
      current += char;
      continue;
    }

    if (char === "," && !inQuotes) {
      tags.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  tags.push(current);

  return tags;
}

function routeSegmentRank(segment: string): number {
  if (segment === "*" || (segment.startsWith(":") && segment.endsWith("{.+}"))) return 2;
  if (segment.startsWith(":")) return 1;
  return 0;
}

function compareRoutePathSpecificity(left: CompiledRoute, right: CompiledRoute): number {
  const leftSegments = left.path.split("/").filter(Boolean);
  const rightSegments = right.path.split("/").filter(Boolean);

  for (let index = 0; index < Math.max(leftSegments.length, rightSegments.length); index++) {
    const leftSegment = leftSegments[index];
    const rightSegment = rightSegments[index];
    if (leftSegment === undefined) return -1;
    if (rightSegment === undefined) return 1;

    const difference = routeSegmentRank(leftSegment) - routeSegmentRank(rightSegment);
    if (difference !== 0) return difference;
  }

  return 0;
}

/**
 * 기본 의존성을 해석해 CrocoApp 인스턴스를 생성합니다.
 */
export function createApp(config: AppConfig): CrocoApp {
  const logger = resolveLogger();

  return new CrocoApp(config, logger, resolveErrorHandler(logger), resolveHealthCheckRegistry());
}

function resolveLogger(): ILogger {
  const registeredLogger = Container.getOptional(LOGGER_TOKEN);
  if (registeredLogger) {
    return registeredLogger;
  }

  const logger = Container.has(Logger) ? Container.get(Logger) : new SilentLogger();
  Container.set(LOGGER_TOKEN, logger);
  return logger;
}

function resolveErrorHandler(logger: ILogger): ErrorHandler {
  const registeredErrorHandler = Container.getOptional(ErrorHandler);
  if (registeredErrorHandler) {
    return registeredErrorHandler;
  }

  return Container.set(ErrorHandler, new ErrorHandler(logger));
}

function resolveHealthCheckRegistry(): HealthCheckRegistry {
  return (
    Container.getOptional(HealthCheckRegistry) ??
    Container.set(HealthCheckRegistry, new HealthCheckRegistry())
  );
}

function createRouteCompileContainer(options: {
  readonly allowImplicitConstruction: boolean;
}): NonNullable<CompileOptions["container"]> {
  return {
    get<T>(type: Constructor<T>): T {
      if (!options.allowImplicitConstruction) {
        return Container.get(type);
      }

      return Container.getOptional(type) ?? new type();
    },
  };
}

class SilentLogger implements ILogger {
  debug(): void {}

  info(): void {}

  warn(): void {}

  error(): void {}

  fatal(): void {}

  child(): ILogger {
    return this;
  }
}
