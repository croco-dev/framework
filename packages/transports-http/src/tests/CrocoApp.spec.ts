import "reflect-metadata";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  Component,
  Container,
  Context as FrameworkContext,
  GENERATED_DI_GRAPH_VERSION,
  defineGeneratedDiGraph,
  type ILogger,
  LOGGER_TOKEN,
  Token,
  type RuntimeInspectorSnapshot,
} from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import {
  buildContractGraph,
  createContractGraphSnapshot,
  createContractGraphV1,
  diffContractGraphSnapshots,
} from "@croco/protocols-core";
import { Problem, ProblemCategory } from "@croco/problems-core";
import {
  All,
  type ArgumentMetadata,
  Body,
  Controller,
  Get,
  Head,
  HttpExceptionFilter,
  Options,
  Param,
  type ParamMetadata,
  ParamType,
  type PipeTransform,
  type PipeTransformConstructor,
  Post,
  Raw,
  REST_PARAMS_KEY,
  REST_ROUTES_KEY,
  type RouteMetadata,
  UseFilters,
} from "@croco/protocols-rest";
import {
  createSlidingWindowPolicy,
  RateLimiter,
  RateLimitKeyBuilder,
  SlidingWindowInMemoryStore,
} from "@croco/ratelimit-core";
import { createAdaptorServer, type Http2Bindings, type HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { setCookie } from "hono/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp as createCrocoApp } from "../libs/CrocoApp";
import {
  CrocoLambdaAdapter,
  getLambdaContext,
  getLambdaEvent,
  type LambdaExecutionContext,
} from "../libs/CrocoLambdaAdapter";
import { toLambdaHandler } from "../libs/adapters/LambdaAdapter";
import { CrocoRouteRegistrar } from "../libs/CrocoRouteRegistrar";
import { ErrorHandler } from "../libs/ErrorHandler";
import { HealthCheckRegistry } from "../libs/HealthCheckRegistry";
import { bodyLimitMiddleware, mb } from "../libs/middleware/BodyLimitMiddleware";
import { compressionMiddleware } from "../libs/middleware/CompressionMiddleware";
import { corsMiddleware } from "../libs/middleware/CorsMiddleware";
import { shortCircuit } from "../libs/middleware/MiddlewareShortCircuit";
import { rateLimitHttpMiddleware } from "../libs/middleware/RateLimitMiddleware";
import { securityHeadersMiddleware } from "../libs/middleware/SecurityHeadersMiddleware";
import {
  declareSecurityMiddlewareCapabilities,
  getSecurityMiddlewareCapabilities,
} from "../libs/middleware/SecurityMiddlewareMarker";
import { getRuntimeContextInitFromEnv } from "../libs/runtimeContext";
import type { LambdaContext, LambdaEvent, MiddlewareFunction } from "../libs/types";

vi.mock("@hono/node-server", () => ({
  createAdaptorServer: vi.fn((_options: unknown) => {
    const server = new EventEmitter();
    return Object.assign(server, {
      listen: () => {
        server.emit("listening");
      },
    });
  }),
}));

function createApp(config: Parameters<typeof createCrocoApp>[0]) {
  return createCrocoApp({ securityValidation: "off", ...config });
}

type ProblemCorrelationResponse = {
  title: string;
  status: number;
  code: string;
  detail: string;
  instance: string;
  traceId?: string;
  requestId?: string;
};

type NodeServerOptions = {
  readonly fetch: (
    request: Request,
    env: HttpBindings | Http2Bindings,
  ) => Response | Promise<Response>;
};

class TestProblem extends Problem {
  constructor(detail: string) {
    super("test/problem", ProblemCategory.BadRequest, detail);
  }
}

describe("CrocoApp", () => {
  let lambdaWaitUntilCompleted = false;

  beforeEach(() => {
    Container.reset();
    lambdaWaitUntilCompleted = false;
    vi.mocked(createAdaptorServer).mockClear();
    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      fatal: vi.fn(),
      child: () => logger,
    } as unknown as Logger;
    Container.set(Logger, logger);
    Container.set(ErrorHandler, new ErrorHandler(logger));
    Container.set(HealthCheckRegistry, new HealthCheckRegistry());
  });

  @Controller("/api")
  class TestController {
    @Get("/hello")
    hello() {
      return { message: "Hello, World!" };
    }

    @Options("/hello")
    helloOptions() {
      return { handler: "options" };
    }

    @Get("/empty")
    empty() {
      return null;
    }

    @Get("/runtime-context")
    getRuntimeContext() {
      const runtime = FrameworkContext.getRuntimeContext();

      return {
        platform: runtime?.platform ?? null,
        requestId: runtime?.requestId ?? null,
        traceId: runtime?.trace?.traceId ?? null,
        waitUntil: runtime?.capabilities.waitUntil ?? null,
        env: runtime?.capabilities.env ?? null,
        filesystem: runtime?.capabilities.filesystem ?? null,
        logger: runtime?.capabilities.logger ?? null,
        nodeApi: runtime?.capabilities.nodeApi ?? null,
        requestLifecycle: runtime?.capabilities.requestLifecycle ?? null,
      };
    }

    @Get("/problem")
    getProblem() {
      throw new TestProblem("Transport problem for correlation metadata");
    }

    @Get("/users/:id")
    getUser(@Param("id") id: string) {
      return { id, name: "Test User" };
    }

    @Get("/assets/:...id")
    getAsset(@Param("id") id: string) {
      return { id };
    }

    @Post("/users")
    createUser(@Body() body: unknown) {
      return { created: true, data: body };
    }
  }

  @Controller("/lambda")
  class LambdaController {
    @Post("/binary-echo")
    async binaryEcho(@Raw() raw: unknown): Promise<Response> {
      const request = (raw as { req: { raw: Request } }).req.raw;
      const body = await request.arrayBuffer();
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "image/png",
        },
      });
    }

    @Get("/single-cookie")
    singleCookie(): Response {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["set-cookie", "session=abc; Path=/; HttpOnly"],
          ["x-cookie-test", "single"],
        ],
      });
    }

    @Get("/multiple-cookies")
    multipleCookies(): Response {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["set-cookie", "session=abc; Path=/; HttpOnly"],
          ["set-cookie", "theme=dark; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/"],
          ["x-cookie-test", "multiple"],
        ],
      });
    }

    @Get("/trace-context")
    getTraceContext(): Record<string, string | null> {
      const context = FrameworkContext.get() as {
        traceId?: string;
        spanId?: string;
        traceFlags?: string;
      } | null;

      return {
        traceId: context?.traceId ?? null,
        spanId: context?.spanId ?? null,
        traceFlags: context?.traceFlags ?? null,
      };
    }

    @Get("/event-metadata")
    getEventMetadata(@Raw() raw: unknown) {
      const env =
        typeof raw === "object" && raw !== null && "env" in raw
          ? (
              raw as {
                env?: {
                  event?: {
                    cookies?: string[];
                    requestContext?: {
                      stage?: string;
                      authorizer?: Record<string, unknown>;
                    };
                  };
                  lambdaContext?: {
                    awsRequestId?: string;
                  };
                };
              }
            ).env
          : undefined;

      return {
        stage: env?.event?.requestContext?.stage ?? null,
        cookies: env?.event?.cookies ?? [],
        authorizer: env?.event?.requestContext?.authorizer ?? null,
        awsRequestId: env?.lambdaContext?.awsRequestId ?? null,
      };
    }

    @Get("/helper-metadata")
    getHelperMetadata(@Raw() raw: unknown) {
      const lambdaRaw = raw as LambdaExecutionContext;
      const event = getLambdaEvent(lambdaRaw);
      const context = getLambdaContext(lambdaRaw);

      return {
        stage: event?.requestContext?.stage ?? null,
        cookies: event?.cookies ?? [],
        awsRequestId: context?.awsRequestId ?? null,
      };
    }

    @Get("/request-headers")
    getRequestHeaders(@Raw() raw: unknown) {
      const request = (raw as { req: { raw: Request } }).req.raw;

      return {
        cookie: request.headers.get("cookie"),
        customHeader: request.headers.get("x-custom-header"),
      };
    }

    @Get("/runtime-context")
    getRuntimeContext() {
      const runtime = FrameworkContext.getRuntimeContext();
      const native = runtime?.native;
      const lambdaContext =
        native && "lambdaContext" in native
          ? (native.lambdaContext as { awsRequestId?: string })
          : undefined;

      runtime?.waitUntil(
        Promise.resolve().then(() => {
          lambdaWaitUntilCompleted = true;
        }),
      );

      return {
        platform: runtime?.platform ?? null,
        requestId: runtime?.requestId ?? null,
        awsRequestId: lambdaContext?.awsRequestId ?? null,
        waitUntil: runtime?.capabilities.waitUntil ?? null,
        flush: runtime?.capabilities.flush ?? null,
        env: runtime?.capabilities.env ?? null,
        filesystem: runtime?.capabilities.filesystem ?? null,
        nodeApi: runtime?.capabilities.nodeApi ?? null,
        requestLifecycle: runtime?.capabilities.requestLifecycle ?? null,
      };
    }

    @Get("/runtime-context-rejected-wait-until")
    getRuntimeContextRejectedWaitUntil() {
      const runtime = FrameworkContext.getRuntimeContext();

      runtime?.waitUntil(
        Promise.resolve().then(() => {
          throw new Error("lambda waitUntil failed");
        }),
      );

      return { ok: true };
    }

    @Get("/problem")
    getProblem() {
      throw new TestProblem("Lambda transport problem for correlation metadata");
    }
  }

  @Controller("/cookies")
  class CookieController {
    @Get("/context")
    contextCookies(@Raw() raw: Context) {
      setCookie(raw, "session", "abc", { path: "/", httpOnly: true });
      setCookie(raw, "csrf", "xyz", { path: "/" });
      return { ok: true };
    }

    @Get("/plain")
    plain() {
      return { ok: true };
    }

    @Get("/response")
    response(): Response {
      return new Response(JSON.stringify({ ok: true }), {
        headers: [
          ["content-type", "application/json"],
          ["set-cookie", "theme=dark; Path=/"],
        ],
      });
    }
  }

  class UnregisteredController {}

  const lambdaContext: LambdaContext = {
    callbackWaitsForEmptyEventLoop: false,
    functionName: "test-function",
    functionVersion: "$LATEST",
    invokedFunctionArn: "arn:aws:lambda:ap-northeast-2:123456789012:function:test-function",
    logGroupName: "/aws/lambda/test-function",
    logStreamName: "2026/03/17/[$LATEST]abcdef",
    memoryLimitInMB: "128",
    awsRequestId: "req-123",
    done: () => undefined,
    getRemainingTimeInMillis: () => 5000,
    fail: () => undefined,
    succeed: () => undefined,
  };

  function createLambdaEvent(overrides: Partial<LambdaEvent> = {}): LambdaEvent {
    return {
      version: "2.0",
      routeKey: "$default",
      rawPath: "/",
      rawQueryString: "",
      headers: {},
      requestContext: {
        accountId: "123456789012",
        apiId: "api-123",
        domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
        domainPrefix: "example",
        http: {
          method: "GET",
          path: "/",
          protocol: "HTTP/1.1",
          sourceIp: "127.0.0.1",
          userAgent: "vitest",
        },
        requestId: "gateway-req-123",
        routeKey: "$default",
        stage: "$default",
        time: "17/Mar/2026:12:00:00 +0000",
        timeEpoch: 1710676800000,
      },
      isBase64Encoded: false,
      ...overrides,
    };
  }

  function createRequestContext(method: string, path: string): LambdaEvent["requestContext"] {
    const baseEvent = createLambdaEvent();

    return {
      ...baseEvent.requestContext,
      http: {
        ...baseEvent.requestContext.http,
        method,
        path,
      },
    };
  }

  function createRequiredSecurityMiddlewares() {
    const rateLimiter = new RateLimiter(
      new SlidingWindowInMemoryStore(),
      new RateLimitKeyBuilder(["ip"]),
      {
        failOpen: false,
      },
    );

    return [
      securityHeadersMiddleware(),
      corsMiddleware({ origins: ["https://example.com"] }),
      bodyLimitMiddleware({ limit: mb(1) }),
      rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("test", 100, 60000),
      }),
    ];
  }

  function hideMiddlewareSource(middleware: MiddlewareFunction): MiddlewareFunction {
    Object.defineProperty(middleware, "toString", {
      configurable: true,
      value: () => "async()=>{}",
    });

    return middleware;
  }

  function wrapSecurityMiddlewareWithDeclaredCapabilities(
    middleware: MiddlewareFunction,
  ): MiddlewareFunction {
    const wrapped: MiddlewareFunction = async (ctx, next) => middleware(ctx, next);

    declareSecurityMiddlewareCapabilities(wrapped, getSecurityMiddlewareCapabilities(middleware));

    return hideMiddlewareSource(wrapped);
  }

  function createSourceSpoofingMiddleware(source: string): MiddlewareFunction {
    const middleware: MiddlewareFunction = async (_ctx, next) => {
      await next();
    };

    Object.defineProperty(middleware, "toString", {
      configurable: true,
      value: () => source,
    });

    return middleware;
  }

  function createSourceSpoofingSecurityMiddlewares(): MiddlewareFunction[] {
    return [
      createSourceSpoofingMiddleware("X-Content-Type-Options"),
      createSourceSpoofingMiddleware("Access-Control-Allow-Origin"),
      createSourceSpoofingMiddleware("content-length"),
      createSourceSpoofingMiddleware("rateLimitHeaders applyRateLimitHeaders"),
    ];
  }

  async function createStaticFixture(files: Record<string, string>): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "croco-transports-http-"));

    await Promise.all(
      Object.entries(files).map(async ([filePath, contents]) => {
        const absolutePath = join(directory, filePath);
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, contents);
      }),
    );

    return directory;
  }

  it("should bootstrap operational routes without pre-registered transport services", async () => {
    Container.reset();
    Container.register(Logger, "singleton");

    const app = createApp({
      controllers: [],
      securityValidation: "off",
    });

    const health = await app.fetch(new Request("http://localhost/health"));
    const ready = await app.fetch(new Request("http://localhost/ready"));
    const metrics = await app.fetch(new Request("http://localhost/metrics"));

    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
    expect(metrics.status).toBe(200);
    expect(Container.has(LOGGER_TOKEN)).toBe(true);
    expect(Container.has(ErrorHandler)).toBe(true);
    expect(Container.has(HealthCheckRegistry)).toBe(true);
  });

  it("should fail bootstrap when the registered logger has a missing dependency", () => {
    const missing = new Token<ILogger>("bootstrap.logger.required");
    Container.installGeneratedGraph(
      defineGeneratedDiGraph({
        version: GENERATED_DI_GRAPH_VERSION,
        graphId: "broken-bootstrap-logger",
        compilerVersion: "test",
        inputHash: "broken-bootstrap-logger",
        providers: [
          {
            token: LOGGER_TOKEN,
            tokenId: "test:bootstrap-logger",
            debugName: "BrokenBootstrapLogger",
            scope: "singleton",
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            dependencies: [{ token: missing, tokenId: "test:bootstrap-logger-required" }],
            factory: (resolver) => resolver.get(missing),
          },
        ],
        roots: [LOGGER_TOKEN],
      }),
    );

    expect(() => createApp({ controllers: [] })).toThrow(
      expect.objectContaining({
        code: "framework-context/di-resolution-failed",
        reason: "missing-provider",
        detail: expect.stringContaining("bootstrap.logger.required"),
      }),
    );
  });

  it("should fail bootstrap when the registered error handler has a missing dependency", () => {
    const missing = new Token<ErrorHandler>("bootstrap.error-handler.required");
    Container.remove(ErrorHandler);
    Container.registerLazy(ErrorHandler, () => Container.get(missing));

    expect(() => createApp({ controllers: [] })).toThrow(
      expect.objectContaining({
        code: "framework-context/di-resolution-failed",
        reason: "missing-provider",
        detail: expect.stringContaining("bootstrap.error-handler.required"),
      }),
    );
  });

  it("should fail bootstrap when the registered health registry has a missing dependency", () => {
    const missing = new Token<HealthCheckRegistry>("bootstrap.health-registry.required");
    Container.remove(HealthCheckRegistry);
    Container.registerLazy(HealthCheckRegistry, () => Container.get(missing));

    expect(() => createApp({ controllers: [] })).toThrow(
      expect.objectContaining({
        code: "framework-context/di-resolution-failed",
        reason: "missing-provider",
        detail: expect.stringContaining("bootstrap.health-registry.required"),
      }),
    );
  });

  it("should handle GET request", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toEqual({ message: "Hello, World!" });
  });

  it("should apply declared route success statuses to JSON and empty responses", async () => {
    @Controller("/success-status")
    class SuccessStatusController {
      @Post("/created")
      create() {
        return { created: true };
      }

      @Get("/default")
      defaultStatus() {
        return { ok: true };
      }

      @Post("/empty")
      empty() {
        return null;
      }

      @Post("/accepted")
      accepted() {
        return undefined;
      }
    }

    const routeMetadata = Reflect.getMetadata(
      REST_ROUTES_KEY,
      SuccessStatusController,
    ) as RouteMetadata[];
    const createdRoute = routeMetadata.find((route) => route.methodName === "create");
    if (!createdRoute) {
      throw new TypeError("Expected metadata for SuccessStatusController.create.");
    }
    createdRoute.statusCode = 201;
    const acceptedRoute = routeMetadata.find((route) => route.methodName === "accepted");
    if (!acceptedRoute) {
      throw new TypeError("Expected metadata for SuccessStatusController.accepted.");
    }
    acceptedRoute.statusCode = 202;

    const app = createApp({ controllers: [SuccessStatusController] });
    const createdResponse = await app.fetch(
      new Request("http://localhost/success-status/created", { method: "POST" }),
    );
    const defaultResponse = await app.fetch(new Request("http://localhost/success-status/default"));
    const emptyResponse = await app.fetch(
      new Request("http://localhost/success-status/empty", { method: "POST" }),
    );
    const acceptedResponse = await app.fetch(
      new Request("http://localhost/success-status/accepted", { method: "POST" }),
    );

    expect(createdResponse.status).toBe(201);
    await expect(createdResponse.json()).resolves.toEqual({ created: true });
    expect(defaultResponse.status).toBe(200);
    expect(emptyResponse.status).toBe(204);
    expect(acceptedResponse.status).toBe(202);
    await expect(acceptedResponse.text()).resolves.toBe("");
  });

  it("should detect actual HTTP 201 to 202 drift in both contract artifacts", async () => {
    @Controller("/status-drift")
    class StatusDriftController {
      @Post("/")
      create() {
        return { ok: true };
      }
    }

    const metadata = Reflect.getMetadata(REST_ROUTES_KEY, StatusDriftController) as RouteMetadata[];
    const route = metadata.find((entry) => entry.methodName === "create");
    if (!route) {
      throw new TypeError("Expected StatusDriftController.create metadata.");
    }
    route.statusCode = 201;
    const baselineGraph = buildContractGraph([StatusDriftController]);
    const baseline = createContractGraphSnapshot(baselineGraph);
    const baselineV1 = createContractGraphV1(baselineGraph);
    const before = await createApp({ controllers: [StatusDriftController] }).fetch(
      new Request("http://localhost/status-drift", { method: "POST" }),
    );

    route.statusCode = 202;
    const currentGraph = buildContractGraph([StatusDriftController]);
    const current = createContractGraphSnapshot(currentGraph);
    const currentV1 = createContractGraphV1(currentGraph);
    const after = await createApp({ controllers: [StatusDriftController] }).fetch(
      new Request("http://localhost/status-drift", { method: "POST" }),
    );

    expect(before.status).toBe(201);
    expect(after.status).toBe(202);
    await expect(before.json()).resolves.toEqual({ ok: true });
    await expect(after.json()).resolves.toEqual({ ok: true });
    expect(JSON.stringify(current)).not.toBe(JSON.stringify(baseline));
    expect(JSON.stringify(currentV1)).not.toBe(JSON.stringify(baselineV1));
    expect(diffContractGraphSnapshots(baseline, current).breakingChanges).toContainEqual(
      expect.objectContaining({ code: "contract-success-status-changed", severity: "breaking" }),
    );
  });

  it("should run HTTP middlewares around the controller handler", async () => {
    const afterStatuses: number[] = [];
    const app = createApp({
      controllers: [TestController],
      middlewares: [
        async (ctx, next) => {
          await next();
          afterStatuses.push(ctx.res.status);
        },
      ],
      securityValidation: "off",
    });

    const response = await app.fetch(new Request("http://localhost/api/empty"));

    expect(response.status).toBe(204);
    expect(afterStatuses).toEqual([204]);
  });

  it("should expose registered request pipeline graphs with telemetry and app middleware", () => {
    function appMiddleware() {}

    const app = createApp({
      controllers: [TestController],
      middlewares: [appMiddleware],
      securityValidation: "off",
    });

    const graph = app
      .describeRequestPipelineGraphs()
      .find((entry) => entry.target === "GET /api/hello");

    expect(graph?.successOrder).toEqual([
      "middleware:0:before",
      "middleware:1:before",
      "handler:TestController.hello",
      "middleware:1:after",
      "middleware:0:after",
    ]);
    expect(graph?.errorOrder).toEqual(graph?.successOrder);
    expect(graph?.nodes.find((node) => node.id === "middleware:0:before")?.label).toBe(
      "middleware[0].before",
    );
    expect(graph?.nodes.find((node) => node.id === "middleware:1:before")?.label).toBe(
      "appMiddleware.before",
    );
  });

  it("should preserve middleware short-circuit responses", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: [bodyLimitMiddleware({ limit: 4, statusCode: 422 })],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/api/users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "16",
        },
        body: JSON.stringify({ ok: true }),
      }),
    );

    expect(response.status).toBe(422);
    const body = (await response.json()) as Record<string, unknown>;
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(body).toMatchObject({
      type: "https://croco.dev/problems/transports-http/request-body-too-large",
      title: "Payload Too Large",
      status: 422,
      code: "transports-http/request-body-too-large",
      detail: "Request body too large",
      instance: "http://localhost/api/users",
      limit: 4,
    });
    expect(body).not.toHaveProperty("received");
    expect(snapshot.requests[0]).toMatchObject({
      path: "/api/users",
      status: 422,
      outcome: "failed",
    });
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "problem",
          outcome: "failed",
          name: "transports-http/request-body-too-large",
          details: expect.objectContaining({ status: 422 }),
        }),
      ]),
    );
  });

  describe("response cookies", () => {
    it("keeps both cookies in a plain Hono response", async () => {
      const hono = new Hono();
      hono.get("/cookies/context", (raw) => {
        setCookie(raw, "session", "abc", { path: "/", httpOnly: true });
        setCookie(raw, "csrf", "xyz", { path: "/" });
        return raw.json({ ok: true });
      });

      const response = await hono.fetch(new Request("http://localhost/cookies/context"));

      expect(response.headers.getSetCookie()).toEqual([
        "session=abc; Path=/; HttpOnly",
        "csrf=xyz; Path=/",
      ]);
    });

    it("keeps both cookies set by a controller through the raw Hono context", async () => {
      const app = createApp({ controllers: [CookieController] });

      const response = await app.fetch(new Request("http://localhost/cookies/context"));

      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([
        "session=abc; Path=/; HttpOnly",
        "csrf=xyz; Path=/",
      ]);
    });

    it("keeps both cookies appended by middleware", async () => {
      const appendCookies: MiddlewareFunction = (ctx, next) => {
        ctx.raw.header("Set-Cookie", "session=renewed; Path=/", { append: true });
        ctx.raw.header("Set-Cookie", "refresh=r1; Path=/", { append: true });
        return next();
      };
      const app = createApp({ controllers: [CookieController], middlewares: [appendCookies] });

      const response = await app.fetch(new Request("http://localhost/cookies/plain"));

      expect(response.headers.getSetCookie()).toEqual([
        "session=renewed; Path=/",
        "refresh=r1; Path=/",
      ]);
    });

    it("keeps a handler Response cookie alongside a middleware cookie", async () => {
      const appendCookie: MiddlewareFunction = (ctx, next) => {
        ctx.raw.header("Set-Cookie", "session=renewed; Path=/", { append: true });
        return next();
      };
      const app = createApp({ controllers: [CookieController], middlewares: [appendCookie] });

      const response = await app.fetch(new Request("http://localhost/cookies/response"));

      expect(response.headers.getSetCookie().sort()).toEqual([
        "session=renewed; Path=/",
        "theme=dark; Path=/",
      ]);
    });

    it("keeps cookies from context and the response header record without duplicating a handler cookie", async () => {
      const setContextHeaders: MiddlewareFunction = (ctx, next) => {
        ctx.raw.header("Set-Cookie", "session=renewed; Path=/", { append: true });
        ctx.res.headers["Set-Cookie"] = "record=one; Path=/";
        return next();
      };
      const app = createApp({ controllers: [CookieController], middlewares: [setContextHeaders] });

      const response = await app.fetch(new Request("http://localhost/cookies/response"));

      expect(response.headers.getSetCookie().sort()).toEqual([
        "record=one; Path=/",
        "session=renewed; Path=/",
        "theme=dark; Path=/",
      ]);
    });

    it("does not emit the same cookie twice when the handler Response already has it", async () => {
      const appendExistingCookie: MiddlewareFunction = (ctx, next) => {
        ctx.raw.header("Set-Cookie", "theme=dark; Path=/", { append: true });
        return next();
      };
      const app = createApp({
        controllers: [CookieController],
        middlewares: [appendExistingCookie],
      });

      const response = await app.fetch(new Request("http://localhost/cookies/response"));

      expect(response.headers.getSetCookie()).toEqual(["theme=dark; Path=/"]);
    });

    it("keeps context cookies on a thrown Response", async () => {
      const throwResponse: MiddlewareFunction = (ctx) => {
        ctx.raw.header("Set-Cookie", "session=renewed; Path=/", { append: true });
        ctx.raw.header("Set-Cookie", "refresh=r1; Path=/", { append: true });
        throw new Response("rejected", {
          status: 401,
          headers: { "Set-Cookie": "attempt=blocked; Path=/" },
        });
      };
      const app = createApp({ controllers: [CookieController], middlewares: [throwResponse] });

      const response = await app.fetch(new Request("http://localhost/cookies/plain"));

      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie().sort()).toEqual([
        "attempt=blocked; Path=/",
        "refresh=r1; Path=/",
        "session=renewed; Path=/",
      ]);
    });

    it("keeps context cookies on a Problem response", async () => {
      const throwProblem: MiddlewareFunction = (ctx) => {
        ctx.raw.header("Set-Cookie", "session=renewed; Path=/", { append: true });
        ctx.raw.header("Set-Cookie", "refresh=r1; Path=/", { append: true });
        throw new TestProblem("cookie response failed");
      };
      const app = createApp({ controllers: [CookieController], middlewares: [throwProblem] });

      const response = await app.fetch(new Request("http://localhost/cookies/plain"));

      expect(response.status).toBe(400);
      expect(response.headers.getSetCookie()).toEqual([
        "session=renewed; Path=/",
        "refresh=r1; Path=/",
      ]);
    });

    it("maps every context cookie into the API Gateway v2 cookies array", async () => {
      const app = createApp({ controllers: [CookieController] });

      const response = await app.lambdaHandler()(
        createLambdaEvent({
          requestContext: createRequestContext("GET", "/cookies/context"),
          rawPath: "/cookies/context",
        }),
        lambdaContext,
      );

      expect(response.statusCode).toBe(200);
      expect(response.cookies).toEqual(["session=abc; Path=/; HttpOnly", "csrf=xyz; Path=/"]);
      expect(response.headers).not.toHaveProperty("set-cookie");
    });
  });

  it("should preserve built-in CORS preflight short-circuits in the app pipeline", async () => {
    const precedingVary: MiddlewareFunction = async (ctx, next) => {
      ctx.raw.header("Vary", "Accept-Encoding");
      return next();
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [precedingVary, corsMiddleware({ origins: ["https://example.com"] })],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/api/hello", {
        method: "OPTIONS",
        headers: {
          origin: "https://example.com",
          "access-control-request-method": "GET",
        },
      }),
    );
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
    expect(response.headers.get("access-control-max-age")).toBe("86400");
    expect(response.headers.get("vary")).toBe("Accept-Encoding, Origin");
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "succeeded",
          name: "corsMiddleware",
          details: expect.objectContaining({
            middleware: "corsMiddleware",
            middlewareIndex: 2,
            reason: "cors-preflight",
            responseStatus: 204,
          }),
        }),
      ]),
    );
    expect(snapshot.requests[0]?.timeline).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "handler.start" })]),
    );

    const disallowedResponse = await app.fetch(
      new Request("http://localhost/api/hello", {
        method: "OPTIONS",
        headers: { origin: "https://malicious.com" },
      }),
    );
    expect(disallowedResponse.headers.get("vary")).toBe("Accept-Encoding, Origin");
    expect(disallowedResponse.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("should vary allowed and disallowed CORS responses without replacing existing Vary values", async () => {
    const downstreamVary: MiddlewareFunction = async (ctx, next) => {
      const response = await next();
      response?.headers.set("Vary", "Accept-Language");
      ctx.res.headers.vary = "Accept-Language";
      return response;
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [corsMiddleware({ origins: ["https://example.com"] }), downstreamVary],
    });

    for (const origin of ["https://example.com", "https://malicious.com", undefined]) {
      const response = await app.fetch(
        new Request("http://localhost/api/hello", {
          headers: origin ? { origin } : {},
        }),
      );

      expect(response.headers.get("vary")?.split(", ")).toEqual(
        expect.arrayContaining(["Accept-Language", "Origin"]),
      );
      expect(response.headers.get("access-control-allow-origin")).toBe(
        origin === "https://example.com" ? origin : null,
      );
    }
  });

  it("should preserve a wildcard Vary response", async () => {
    const downstreamVary: MiddlewareFunction = async (_ctx, next) => {
      const response = await next();
      response?.headers.set("Vary", "*");
      return response;
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [corsMiddleware({ origins: ["https://example.com"] }), downstreamVary],
    });

    const response = await app.fetch(
      new Request("http://localhost/api/hello", {
        headers: { origin: "https://example.com" },
      }),
    );

    expect(response.headers.get("vary")).toBe("*");
  });

  it("should retain Origin when compression also varies the response", async () => {
    for (const middlewares of [
      [
        corsMiddleware({ origins: ["https://example.com"] }),
        compressionMiddleware({ threshold: 1, encodings: ["gzip"] }),
      ],
      [
        compressionMiddleware({ threshold: 1, encodings: ["gzip"] }),
        corsMiddleware({ origins: ["https://example.com"] }),
      ],
    ]) {
      const app = createApp({ controllers: [TestController], middlewares });
      const response = await app.fetch(
        new Request("http://localhost/api/hello", {
          headers: { origin: "https://example.com", "accept-encoding": "gzip" },
        }),
      );

      expect(response.headers.get("vary")?.split(", ")).toEqual(
        expect.arrayContaining(["Origin", "Accept-Encoding"]),
      );
    }
  });

  it("should vary a thrown Response by Origin", async () => {
    const throwResponse: MiddlewareFunction = (ctx) => {
      throw ctx.raw.text("rejected", 200, {
        Vary: "Accept-Language",
        "Cache-Control": "public, max-age=60",
      });
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [corsMiddleware({ origins: ["https://example.com"] }), throwResponse],
    });

    const response = await app.fetch(
      new Request("http://localhost/api/hello", {
        headers: { origin: "https://example.com" },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("vary")?.split(", ")).toEqual(
      expect.arrayContaining(["Accept-Language", "Origin"]),
    );
  });

  it("should preserve Vary values appended by middleware outside CORS", async () => {
    const appendVary: MiddlewareFunction = async (_ctx, next) => {
      const response = await next();
      response?.headers.append("Vary", "Accept-Language");
      return response;
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [appendVary, corsMiddleware({ origins: ["https://example.com"] })],
    });

    const response = await app.fetch(
      new Request("http://localhost/api/hello", {
        headers: { origin: "https://example.com" },
      }),
    );

    expect(response.headers.get("vary")?.split(", ")).toEqual(
      expect.arrayContaining(["Accept-Language", "Origin"]),
    );
  });

  it("should retain Origin when downstream middleware replaces the raw Vary header", async () => {
    const replaceVary: MiddlewareFunction = async (ctx, next) => {
      ctx.raw.header("Vary", "Accept-Language");
      return next();
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [corsMiddleware({ origins: ["https://example.com"] }), replaceVary],
    });

    for (const origin of ["https://example.com", "https://malicious.com"]) {
      const response = await app.fetch(
        new Request("http://localhost/api/hello", {
          headers: { origin },
        }),
      );

      expect(response.headers.get("vary")?.split(", ")).toEqual(
        expect.arrayContaining(["Accept-Language", "Origin"]),
      );
    }
  });

  it("should retain Origin when outer middleware replaces the response and raw Vary header", async () => {
    const replaceResponse: MiddlewareFunction = async (ctx, next) => {
      await next();
      ctx.raw.header("Vary", "Accept-Language");
      const preflight = ctx.req.method === "OPTIONS";
      return new Response(preflight ? null : "localized", {
        status: preflight ? 204 : 200,
        headers: { Vary: "Accept-Language" },
      });
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [replaceResponse, corsMiddleware({ origins: ["https://example.com"] })],
    });

    for (const method of ["GET", "OPTIONS"]) {
      const response = await app.fetch(
        new Request("http://localhost/api/hello", {
          method,
          headers: { origin: "https://example.com" },
        }),
      );

      expect(response.status).toBe(method === "OPTIONS" ? 204 : 200);
      expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
      expect(response.headers.get("vary")?.split(", ")).toEqual(
        expect.arrayContaining(["Accept-Language", "Origin"]),
      );
    }
  });

  it("should explicitly short-circuit middleware with a runtime inspection reason", async () => {
    const maintenanceShortCircuit: MiddlewareFunction = (ctx) => {
      ctx.res.status = 204;
      ctx.res.headers["X-Short-Circuit"] = "maintenance";
      return shortCircuit("maintenance-window");
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [maintenanceShortCircuit],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(204);
    expect(response.headers.get("x-short-circuit")).toBe("maintenance");
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "succeeded",
          name: "maintenanceShortCircuit",
          details: expect.objectContaining({
            middleware: "maintenanceShortCircuit",
            middlewareIndex: 1,
            reason: "maintenance-window",
            responseStatus: 204,
          }),
        }),
      ]),
    );
    expect(snapshot.requests[0]?.timeline).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "handler.start" })]),
    );
  });

  it("should preserve null-body short-circuit response statuses", async () => {
    for (const status of [205, 304]) {
      const nullBodyShortCircuit: MiddlewareFunction = (ctx) => {
        ctx.res.status = status;
        ctx.res.headers["X-Short-Circuit"] = `status-${status}`;
        return shortCircuit(`status-${status}`);
      };
      const app = createApp({
        controllers: [TestController],
        middlewares: [nullBodyShortCircuit],
        securityValidation: "off",
      });

      const response = await app.fetch(new Request("http://localhost/api/hello"));

      expect(response.status).toBe(status);
      expect(response.headers.get("x-short-circuit")).toBe(`status-${status}`);
      await expect(response.text()).resolves.toBe("");
    }
  });

  it("should fail middleware that returns without calling next", async () => {
    const missingNext: MiddlewareFunction = () => undefined;
    const app = createApp({
      controllers: [TestController],
      middlewares: [missingNext],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const body = (await response.json()) as ProblemCorrelationResponse;
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      status: 500,
      code: "CROCO_HTTP_MIDDLEWARE_001",
      detail: "An internal error occurred",
    });
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "failed",
          name: "missingNext",
          details: expect.objectContaining({
            middleware: "missingNext",
            middlewareIndex: 1,
            reason: "missing-next",
            diagnosticCode: "CROCO_HTTP_MIDDLEWARE_001",
          }),
        }),
      ]),
    );
  });

  it("should fail middleware that returns a non-contract value", async () => {
    const invalidReturn = (() => ({ handled: true })) as unknown as MiddlewareFunction;
    const app = createApp({
      controllers: [TestController],
      middlewares: [invalidReturn],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const body = (await response.json()) as ProblemCorrelationResponse;
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(500);
    expect(body.code).toBe("CROCO_HTTP_MIDDLEWARE_001");
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "failed",
          details: expect.objectContaining({
            reason: "invalid-return",
            diagnosticCode: "CROCO_HTTP_MIDDLEWARE_001",
          }),
        }),
      ]),
    );
  });

  it("should fail middleware that calls next multiple times", async () => {
    const doubleNext: MiddlewareFunction = async (_ctx, next) => {
      await next();
      await next();
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [doubleNext],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const body = (await response.json()) as ProblemCorrelationResponse;
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(500);
    expect(body.code).toBe("CROCO_HTTP_MIDDLEWARE_002");
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "failed",
          name: "doubleNext",
          details: expect.objectContaining({
            middleware: "doubleNext",
            middlewareIndex: 1,
            reason: "next-called-multiple-times",
            diagnosticCode: "CROCO_HTTP_MIDDLEWARE_002",
          }),
        }),
      ]),
    );
  });

  it("should fail middleware that short-circuits after calling next", async () => {
    const shortCircuitAfterNext: MiddlewareFunction = async (_ctx, next) => {
      await next();
      return shortCircuit("ignored");
    };
    const app = createApp({
      controllers: [TestController],
      middlewares: [shortCircuitAfterNext],
      securityValidation: "off",
      devInspector: {
        exposure: "private",
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const body = (await response.json()) as ProblemCorrelationResponse;
    const inspectorResponse = await app.fetch(new Request("http://localhost/dev/inspector"));
    const snapshot = (await inspectorResponse.json()) as RuntimeInspectorSnapshot;

    expect(response.status).toBe(500);
    expect(body.code).toBe("CROCO_HTTP_MIDDLEWARE_001");
    expect(snapshot.requests[0]?.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "middleware.short-circuit",
          outcome: "failed",
          name: "shortCircuitAfterNext",
          details: expect.objectContaining({
            middleware: "shortCircuitAfterNext",
            middlewareIndex: 1,
            reason: "short-circuit-after-next",
            diagnosticCode: "CROCO_HTTP_MIDDLEWARE_001",
          }),
        }),
      ]),
    );
  });

  it("should expose Node runtime context with request id and trace metadata", async () => {
    const app = createApp({ controllers: [TestController] });
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";

    const response = await app.fetch(
      new Request("http://localhost/api/runtime-context", {
        headers: {
          traceparent: `00-${traceId}-${spanId}-01`,
          "x-request-id": "node-req-1",
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      platform: "node",
      requestId: "node-req-1",
      traceId,
      waitUntil: false,
      env: true,
      filesystem: true,
      logger: true,
      nodeApi: true,
      requestLifecycle: true,
    });
  });

  it.each([
    "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
    "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
  ])(
    "should not install an all-zero traceparent identifier in the request context",
    async (traceparent) => {
      const app = createApp({ controllers: [TestController] });

      const response = await app.fetch(
        new Request("http://localhost/api/runtime-context", {
          headers: { traceparent },
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ traceId: null });
    },
  );

  it("should include Node traceparent and request id metadata in Problem responses", async () => {
    const app = createApp({ controllers: [TestController] });
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";

    const response = await app.fetch(
      new Request("http://localhost/api/problem", {
        headers: {
          traceparent: `00-${traceId}-${spanId}-01`,
          "x-request-id": "node-problem-req-1",
        },
      }),
    );

    const body = (await response.json()) as ProblemCorrelationResponse;

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      title: "Bad Request",
      status: 400,
      code: "test/problem",
      detail: "Transport problem for correlation metadata",
      instance: "http://localhost/api/problem",
      traceId,
      requestId: "node-problem-req-1",
    });
  });

  it.each(["generic error", "server Problem", "client Problem"] as const)(
    "should report a controller %s only when it produces a server failure",
    async (failureKind) => {
      Container.reset();
      const errorLog = vi.fn();
      const logger: ILogger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: errorLog,
        fatal: vi.fn(),
        child: () => logger,
      };
      Container.set(LOGGER_TOKEN, logger);
      const cause = new Error("private database connection failure");
      class ServerProblem extends Problem {
        constructor() {
          super(
            "test/server-failure",
            ProblemCategory.InternalServerError,
            "private server detail",
            {
              cause,
              extensions: { privateValue: "private extension" },
            },
          );
        }
      }
      const failure =
        failureKind === "generic error"
          ? cause
          : failureKind === "server Problem"
            ? new ServerProblem()
            : new TestProblem("Invalid request");

      @Controller("/logging")
      class LoggingController {
        @Get("/failure")
        fail() {
          throw failure;
        }
      }
      const app = createApp({ controllers: [LoggingController] });
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const requestId = "controller-failure-req";
      const response = await app.fetch(
        new Request("http://localhost/logging/failure", {
          headers: {
            traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
            "x-request-id": requestId,
          },
        }),
      );
      const body = (await response.json()) as ProblemCorrelationResponse;

      expect(response.headers.get("content-type")).toContain("application/problem+json");
      expect(body).toMatchObject({ traceId, requestId });
      if (failureKind === "client Problem") {
        expect(response.status).toBe(400);
        expect(body.detail).toBe("Invalid request");
        expect(errorLog).not.toHaveBeenCalled();
        return;
      }

      expect(response.status).toBe(500);
      expect(body.detail).toBe("An internal error occurred");
      expect(body).not.toHaveProperty("cause");
      expect(body).not.toHaveProperty("stack");
      expect(body).not.toHaveProperty("privateValue");
      if (failureKind === "generic error") {
        expect(errorLog).toHaveBeenCalledExactlyOnceWith("Unhandled error:", cause);
        return;
      }

      expect(body.instance).toBe("http://localhost/logging/failure");
      expect(errorLog).toHaveBeenCalledExactlyOnceWith("Server problem:", {
        problem: expect.any(Problem),
        traceId: body.traceId,
        requestId: body.requestId,
      });
      const loggedProblem = errorLog.mock.calls[0]?.[1].problem as Problem;
      expect(loggedProblem.cause).toBe(cause);
      expect(loggedProblem).toBe(failure);
    },
  );

  it("should run the Lambda handler flush callback after queued runtime work", async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler({ flush });

    const response = await handler(
      createLambdaEvent({
        rawPath: "/lambda/runtime-context",
        requestContext: createRequestContext("GET", "/lambda/runtime-context"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(lambdaWaitUntilCompleted).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("should pass Lambda handler options through the public helper", async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ controllers: [LambdaController] });
    const handler = toLambdaHandler(app, { flush });

    const response = await handler(
      createLambdaEvent({
        rawPath: "/lambda/runtime-context",
        requestContext: createRequestContext("GET", "/lambda/runtime-context"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("should fail the Lambda handler when the flush callback fails", async () => {
    const flush = vi.fn().mockRejectedValue(new Error("telemetry flush failed"));
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler({ flush });

    await expect(
      handler(
        createLambdaEvent({
          rawPath: "/lambda/runtime-context",
          requestContext: createRequestContext("GET", "/lambda/runtime-context"),
        }),
        lambdaContext,
      ),
    ).rejects.toThrow("telemetry flush failed");
  });

  it("should drain Lambda waitUntil work when Hono fetch throws", async () => {
    let waitUntilCompleted = false;
    const routeError = new Error("lambda fetch failed");
    const hono = new Hono();
    hono.onError((error) => {
      throw error;
    });
    hono.get("/lambda/fetch-throws", (c) => {
      const runtime = getRuntimeContextInitFromEnv(c.env);
      runtime?.waitUntil?.(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            waitUntilCompleted = true;
            resolve();
          }, 0);
        }),
      );

      throw routeError;
    });
    const handler = new CrocoLambdaAdapter(hono).createHandler();

    await expect(
      handler(
        createLambdaEvent({
          rawPath: "/lambda/fetch-throws",
          requestContext: createRequestContext("GET", "/lambda/fetch-throws"),
        }),
        lambdaContext,
      ),
    ).rejects.toBe(routeError);
    expect(waitUntilCompleted).toBe(true);
  });

  it("should run the Lambda handler flush callback when Hono fetch throws", async () => {
    const routeError = new Error("lambda fetch failed");
    const flush = vi.fn().mockResolvedValue(undefined);
    const hono = new Hono();
    hono.onError((error) => {
      throw error;
    });
    hono.get("/lambda/fetch-throws", () => {
      throw routeError;
    });
    const handler = new CrocoLambdaAdapter(hono).createHandler({ flush });

    await expect(
      handler(
        createLambdaEvent({
          rawPath: "/lambda/fetch-throws",
          requestContext: createRequestContext("GET", "/lambda/fetch-throws"),
        }),
        lambdaContext,
      ),
    ).rejects.toBe(routeError);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("should preserve Lambda fetch and flush failures together", async () => {
    const routeError = new Error("lambda fetch failed");
    const flushError = new Error("telemetry flush failed");
    const flush = vi.fn().mockRejectedValue(flushError);
    const hono = new Hono();
    hono.onError((error) => {
      throw error;
    });
    hono.get("/lambda/fetch-throws", () => {
      throw routeError;
    });
    const handler = new CrocoLambdaAdapter(hono).createHandler({ flush });

    let thrownError: unknown;
    try {
      await handler(
        createLambdaEvent({
          rawPath: "/lambda/fetch-throws",
          requestContext: createRequestContext("GET", "/lambda/fetch-throws"),
        }),
        lambdaContext,
      );
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toBeInstanceOf(Error);
    const boundaryError = thrownError as Error & {
      code?: string;
      originalError?: unknown;
      flushErrors?: readonly unknown[];
    };
    expect(boundaryError.name).toBe("LambdaFlushBoundaryError");
    expect(boundaryError.code).toBe("transports-http/lambda-flush-boundary-failed");
    expect(boundaryError.originalError).toBe(routeError);
    expect(boundaryError.flushErrors).toEqual([flushError]);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("should bootstrap when all required security middlewares are configured", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: createRequiredSecurityMiddlewares(),
      securityValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should bootstrap when packaged security middleware source is minified", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: createRequiredSecurityMiddlewares().map(hideMiddlewareSource),
      securityValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should bootstrap when wrapped security middleware copies declared capabilities", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: createRequiredSecurityMiddlewares().map(
        wrapSecurityMiddlewareWithDeclaredCapabilities,
      ),
      securityValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should bootstrap when custom middleware declares required security capabilities", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: [
        declareSecurityMiddlewareCapabilities(async (_ctx, next) => next(), ["security-headers"]),
        declareSecurityMiddlewareCapabilities(async (_ctx, next) => next(), ["cors"]),
        declareSecurityMiddlewareCapabilities(async (_ctx, next) => next(), ["body-limit"]),
        declareSecurityMiddlewareCapabilities(async (_ctx, next) => next(), ["rate-limit"]),
      ],
      securityValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should reject unmarked middleware that only mimics security source text", () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: createSourceSpoofingSecurityMiddlewares(),
      securityValidation: "enforce",
    });

    let error: unknown;
    try {
      app.lambdaHandler();
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      code: "CROCO_HTTP_SECURITY_001",
    });
    expect((error as Error).message).toMatch(/Missing required security middleware/);
  });

  it("should fail bootstrap when required security middlewares are missing", () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: [securityHeadersMiddleware()],
      securityValidation: "enforce",
    });

    let error: unknown;
    try {
      app.lambdaHandler();
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      code: "CROCO_HTTP_SECURITY_001",
      extensions: {
        legacyCode: "transports-http/security-middleware-validation",
      },
    });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Missing required security middleware/);
  });

  it("should allow bootstrap when securityValidation is set to off", async () => {
    const app = createApp({
      controllers: [TestController],
      middlewares: [securityHeadersMiddleware()],
      securityValidation: "off",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should fail bootstrap when diValidation is enforce and a controller is not decorated", () => {
    const app = createApp({
      controllers: [TestController, UnregisteredController],
      diValidation: "enforce",
    });

    let error: unknown;
    try {
      app.lambdaHandler();
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      code: "transports-http/di-bootstrap-validation",
    });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Provider UnregisteredController is not registered");
  });

  it("should enforce DI validation by default in production", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousDiValidation = process.env.CROCO_HTTP_DI_VALIDATION;
    process.env.NODE_ENV = "production";
    delete process.env.CROCO_HTTP_DI_VALIDATION;

    try {
      const app = createApp({
        controllers: [TestController, UnregisteredController],
      });

      expect(() => app.lambdaHandler()).toThrow(
        /Provider UnregisteredController is not registered/,
      );
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      if (previousDiValidation === undefined) {
        delete process.env.CROCO_HTTP_DI_VALIDATION;
      } else {
        process.env.CROCO_HTTP_DI_VALIDATION = previousDiValidation;
      }
    }
  });

  it("should warn and bootstrap when diValidation is warn", async () => {
    const warn = vi.fn();
    const logger: ILogger = {
      debug: () => undefined,
      info: () => undefined,
      warn,
      error: () => undefined,
      fatal: () => undefined,
      child: () => logger,
    };
    Container.set(LOGGER_TOKEN, logger);

    const app = createApp({
      controllers: [TestController, UnregisteredController],
      diValidation: "warn",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Provider UnregisteredController is not registered"),
    );
  });

  it("validates only providers reachable from the configured HTTP application", async () => {
    abstract class UnrelatedStore {}

    class UnrelatedService {
      constructor(readonly store: UnrelatedStore) {}
    }

    @Controller("/isolated")
    class IsolatedController {
      @Get("/ready")
      ready() {
        return { ready: true };
      }
    }

    Reflect.defineMetadata("design:paramtypes", [UnrelatedStore], UnrelatedService);
    Component()(UnrelatedService);

    const scope = Container.createScope();
    try {
      await scope.run(async () => {
        const app = createApp({ controllers: [IsolatedController], diValidation: "enforce" });
        const response = await app.fetch(new Request("http://localhost/isolated/ready"));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ ready: true });
      });
    } finally {
      scope.dispose();
    }
  });

  it("should keep the explicit diValidation off migration path silent", async () => {
    const warn = vi.fn();
    const logger: ILogger = {
      debug: () => undefined,
      info: () => undefined,
      warn,
      error: () => undefined,
      fatal: () => undefined,
      child: () => logger,
    };
    Container.set(LOGGER_TOKEN, logger);

    const app = createApp({
      controllers: [TestController],
      diValidation: "off",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it("should keep the unsafe DI validation escape hatch on the legacy fallback", async () => {
    const warn = vi.fn();
    const logger: ILogger = {
      debug: () => undefined,
      info: () => undefined,
      warn,
      error: () => undefined,
      fatal: () => undefined,
      child: () => logger,
    };
    Container.set(LOGGER_TOKEN, logger);

    const app = createApp({
      controllers: [TestController],
      unsafeSkipDiValidation: true,
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it("should bootstrap in diValidation enforce when the controller is registered", async () => {
    Container.set(TestController, new TestController());

    const app = createApp({
      controllers: [TestController],
      diValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));

    expect(response.status).toBe(200);
  });

  it("should restore module-scope controller registration after Container.reset", async () => {
    expect(Container.getComponentMetadata(TestController)).toBeUndefined();

    const app = createApp({
      controllers: [TestController],
      diValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/api/hello"));
    const manifest = Container.createDependencyGraphManifest({ roots: [TestController] });
    const provider = manifest.providers.find((entry) => entry.token === "TestController");

    expect(response.status).toBe(200);
    expect(provider?.sourceLocation?.file).toContain("CrocoApp.spec.ts");
    expect(provider?.sourceLocation?.file).not.toContain("libs/decorators/Controller");
  });

  it("should bootstrap in diValidation enforce with only @Controller registration", async () => {
    @Controller("/controller-only")
    class ControllerOnly {
      @Get()
      get() {
        return { registered: true };
      }
    }

    const app = createApp({
      controllers: [ControllerOnly],
      diValidation: "enforce",
    });

    const response = await app.fetch(new Request("http://localhost/controller-only"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ registered: true });
  });

  it("should discover generated REST controllers without an explicit controller list", async () => {
    @Controller("/generated-controller")
    class GeneratedController {
      @Get()
      get() {
        return { discovered: true };
      }
    }

    Container.installGeneratedGraph(
      defineGeneratedDiGraph({
        version: GENERATED_DI_GRAPH_VERSION,
        graphId: "transports-http-generated-controller",
        compilerVersion: "test",
        inputHash: "generated-controller",
        providers: [
          {
            token: GeneratedController,
            tokenId: "test:GeneratedController",
            debugName: "GeneratedController",
            kind: "rest-controller",
            scope: "singleton",
            dependencies: [],
            factory: () => new GeneratedController(),
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
          },
        ],
        roots: [GeneratedController],
      }),
    );

    const app = createApp({ controllers: [], diValidation: "enforce" });
    const response = await app.fetch(new Request("http://localhost/generated-controller"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ discovered: true });
  });

  it("preserves English route registration precedence across generated graphs", async () => {
    @Controller("/generated-precedence")
    class CheckoutController {
      @All()
      read() {
        return { controller: "checkout" };
      }
    }

    @Controller("/generated-precedence")
    class CouponController {
      @Get()
      read() {
        return { controller: "coupon" };
      }
    }

    for (const [graphId, token] of [
      ["generated:Coupon", CouponController],
      ["generated:checkout", CheckoutController],
    ] as const) {
      Container.installGeneratedGraph(
        defineGeneratedDiGraph({
          version: GENERATED_DI_GRAPH_VERSION,
          graphId,
          compilerVersion: "test",
          inputHash: graphId,
          roots: [token],
          providers: [
            {
              token,
              tokenId: token.name,
              debugName: token.name,
              kind: "rest-controller",
              scope: "singleton",
              dependencies: [],
              factory: () => new token(),
              sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            },
          ],
        }),
      );
    }

    const app = createApp({ controllers: [], diValidation: "enforce" });
    const response = await app.fetch(new Request("http://localhost/generated-precedence"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ controller: "checkout" });
  });

  it("should fail bootstrap for circular DI graphs when diValidation is enforce", () => {
    class ServiceA {
      constructor(_service: ServiceB) {}
    }

    class ServiceB {
      constructor(_service: ServiceA) {}
    }

    Container.installGeneratedGraph(
      defineGeneratedDiGraph({
        version: GENERATED_DI_GRAPH_VERSION,
        graphId: "transports-http-circular-di",
        compilerVersion: "test",
        inputHash: "circular-di",
        providers: [
          {
            token: ServiceA,
            tokenId: "test:ServiceA",
            debugName: "ServiceA",
            kind: "component",
            scope: "singleton",
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            dependencies: [{ token: ServiceB, tokenId: "test:ServiceB", parameterIndex: 0 }],
            factory: (resolver) => new ServiceA(resolver.get(ServiceB)),
          },
          {
            token: ServiceB,
            tokenId: "test:ServiceB",
            debugName: "ServiceB",
            kind: "component",
            scope: "singleton",
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            dependencies: [{ token: ServiceA, tokenId: "test:ServiceA", parameterIndex: 0 }],
            factory: (resolver) => new ServiceB(resolver.get(ServiceA)),
          },
        ],
        roots: [ServiceA],
      }),
    );

    const app = createApp({
      controllers: [],
      diValidation: "enforce",
    });

    expect(() => app.lambdaHandler()).toThrow(/Circular dependency detected/);
  });

  it("should fail bootstrap for singleton to request scope mismatch when diValidation is enforce", () => {
    class RequestRepository {}

    class UserService {
      constructor(_repository: RequestRepository) {}
    }

    Container.installGeneratedGraph(
      defineGeneratedDiGraph({
        version: GENERATED_DI_GRAPH_VERSION,
        graphId: "transports-http-scope-mismatch",
        compilerVersion: "test",
        inputHash: "scope-mismatch",
        providers: [
          {
            token: RequestRepository,
            tokenId: "test:RequestRepository",
            debugName: "RequestRepository",
            kind: "component",
            scope: "request",
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            dependencies: [],
            factory: () => new RequestRepository(),
          },
          {
            token: UserService,
            tokenId: "test:UserService",
            debugName: "UserService",
            kind: "component",
            scope: "singleton",
            sourceLocation: { file: "CrocoApp.spec.ts", line: 1, column: 1 },
            dependencies: [
              {
                token: RequestRepository,
                tokenId: "test:RequestRepository",
                parameterIndex: 0,
              },
            ],
            factory: (resolver) => new UserService(resolver.get(RequestRepository)),
          },
        ],
        roots: [UserService],
      }),
    );

    const app = createApp({
      controllers: [],
      diValidation: "enforce",
    });

    expect(() => app.lambdaHandler()).toThrow(
      /Singleton-scoped component UserService cannot depend on request-scoped component RequestRepository/,
    );
  });

  it("should extract path params", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(new Request("http://localhost/api/users/123"));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toEqual({ id: "123", name: "Test User" });
  });

  it("should extract catch-all path params under the declared parameter name", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(new Request("http://localhost/api/assets/icons/logo.svg"));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toEqual({ id: "icons/logo.svg" });
  });

  it("should prefer concrete routes across controllers regardless of declaration order", async () => {
    @Controller("/users")
    class ParameterController {
      @Get("/:id")
      byId(@Param("id") id: string) {
        return { id };
      }
    }

    @Controller("/users")
    class ConcreteController {
      @Get("/me")
      me() {
        return { displayName: "Ada" };
      }
    }

    for (const controllers of [
      [ParameterController, ConcreteController],
      [ConcreteController, ParameterController],
    ]) {
      const app = createApp({ controllers, diValidation: "off" });
      const concrete = await app.fetch(new Request("http://localhost/users/me"));
      const templated = await app.fetch(new Request("http://localhost/users/u1"));

      expect(await concrete.json()).toEqual({ displayName: "Ada" });
      expect(await templated.json()).toEqual({ id: "u1" });
    }
  });

  it("should prefer concrete then parameter routes over a catch-all route", async () => {
    @Controller("/files")
    class FilesController {
      @Get("/:...path")
      catchAll(@Param("path") path: string) {
        return { route: "catch-all", path };
      }

      @Get("/:id")
      byId(@Param("id") id: string) {
        return { route: "parameter", id };
      }

      @Get("/status")
      status() {
        return { route: "concrete" };
      }
    }

    const app = createApp({ controllers: [FilesController], diValidation: "off" });

    expect(await (await app.fetch(new Request("http://localhost/files/status"))).json()).toEqual({
      route: "concrete",
    });
    expect(await (await app.fetch(new Request("http://localhost/files/item"))).json()).toEqual({
      route: "parameter",
      id: "item",
    });
    expect(
      await (await app.fetch(new Request("http://localhost/files/icons/logo.svg"))).json(),
    ).toEqual({
      route: "catch-all",
      path: "icons/logo.svg",
    });
  });

  it("should prefer a concrete explicit HEAD route over a parameter route", async () => {
    @Controller("/users")
    class HeadController {
      @Head("/:id")
      byId() {
        return new Response(null, { headers: { "x-route": "parameter" } });
      }

      @Head("/me")
      me() {
        return new Response(null, { headers: { "x-route": "concrete" } });
      }
    }

    const app = createApp({ controllers: [HeadController], diValidation: "off" });
    const response = await app.fetch(new Request("http://localhost/users/me", { method: "HEAD" }));

    expect(response.status).toBe(200);
    expect(response.headers.get("x-route")).toBe("concrete");
  });

  it("should return GET route headers without a response body for implied HEAD requests", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(new Request("http://localhost/api/hello", { method: "HEAD" }));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("should preserve GET-implied HEAD behavior through the Lambda adapter", async () => {
    const app = createApp({ controllers: [TestController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        routeKey: "HEAD /api/hello",
        rawPath: "/api/hello",
        requestContext: createRequestContext("HEAD", "/api/hello"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
    expect(response.headers?.["content-type"]).toContain("application/json");
  });

  it("should prefer explicit HEAD handlers over GET-implied HEAD on the same path", async () => {
    @Controller("/head-policy")
    class HeadPolicyController {
      @Get("/resource")
      getResource(): Response {
        return new Response("get body", {
          headers: {
            "content-type": "text/plain",
            "x-route-method": "GET",
          },
        });
      }

      @Head("/resource")
      headResource(): Response {
        return new Response("head body should be stripped", {
          headers: {
            "content-type": "text/plain",
            "x-head-contract": "explicit",
            "x-route-method": "HEAD",
          },
        });
      }
    }

    const app = createApp({ controllers: [HeadPolicyController] });
    const handler = app.lambdaHandler();

    const getResponse = await app.fetch(new Request("http://localhost/head-policy/resource"));
    const headResponse = await app.fetch(
      new Request("http://localhost/head-policy/resource", { method: "HEAD" }),
    );
    const honoHeadResponse = await app
      .getHono()
      .fetch(new Request("http://localhost/head-policy/resource", { method: "HEAD" }));
    const lambdaHeadResponse = await handler(
      createLambdaEvent({
        routeKey: "HEAD /head-policy/resource",
        rawPath: "/head-policy/resource",
        requestContext: createRequestContext("HEAD", "/head-policy/resource"),
      }),
      lambdaContext,
    );

    expect(getResponse.status).toBe(200);
    expect(await getResponse.text()).toBe("get body");
    expect(getResponse.headers.get("x-route-method")).toBe("GET");

    expect(headResponse.status).toBe(200);
    expect(await headResponse.text()).toBe("");
    expect(headResponse.headers.get("x-route-method")).toBe("HEAD");
    expect(headResponse.headers.get("x-head-contract")).toBe("explicit");

    expect(honoHeadResponse.status).toBe(200);
    expect(await honoHeadResponse.text()).toBe("");
    expect(honoHeadResponse.headers.get("x-route-method")).toBe("HEAD");
    expect(honoHeadResponse.headers.get("x-head-contract")).toBe("explicit");

    expect(lambdaHeadResponse.statusCode).toBe(200);
    expect(lambdaHeadResponse.body).toBe("");
    expect(lambdaHeadResponse.headers?.["x-route-method"]).toBe("HEAD");
    expect(lambdaHeadResponse.headers?.["x-head-contract"]).toBe("explicit");
  });

  it("should fall back to GET-implied HEAD when an explicit HEAD route does not match Hono constraints", async () => {
    @Controller("/head-policy")
    class ConstrainedHeadPolicyController {
      @Get("/items/:id")
      getItem(@Param("id") id: string): Response {
        return new Response(`get:${id}`, {
          headers: {
            "x-item-id": id,
            "x-route-method": "GET",
          },
        });
      }

      @Head("/items/:id{[0-9]+}")
      headNumericItem(@Param("id") id: string): Response {
        return new Response(`head:${id}`, {
          headers: {
            "x-item-id": id,
            "x-route-method": "HEAD",
          },
        });
      }
    }

    const app = createApp({ controllers: [ConstrainedHeadPolicyController] });
    const handler = app.lambdaHandler();

    const explicitResponse = await app.fetch(
      new Request("http://localhost/head-policy/items/123", { method: "HEAD" }),
    );
    const fallbackResponse = await app.fetch(
      new Request("http://localhost/head-policy/items/abc", { method: "HEAD" }),
    );
    const sharedFallbackRequest = new Request("http://localhost/head-policy/items/abc", {
      method: "HEAD",
    });
    const [firstSharedFallbackResponse, secondSharedFallbackResponse] = await Promise.all([
      app.fetch(sharedFallbackRequest),
      app.fetch(sharedFallbackRequest),
    ]);
    const honoFallbackResponse = await app
      .getHono()
      .fetch(new Request("http://localhost/head-policy/items/abc", { method: "HEAD" }));
    const lambdaFallbackResponse = await handler(
      createLambdaEvent({
        routeKey: "HEAD /head-policy/items/abc",
        rawPath: "/head-policy/items/abc",
        requestContext: createRequestContext("HEAD", "/head-policy/items/abc"),
      }),
      lambdaContext,
    );

    expect(explicitResponse.status).toBe(200);
    expect(await explicitResponse.text()).toBe("");
    expect(explicitResponse.headers.get("x-route-method")).toBe("HEAD");
    expect(explicitResponse.headers.get("x-item-id")).toBe("123");

    expect(fallbackResponse.status).toBe(200);
    expect(await fallbackResponse.text()).toBe("");
    expect(fallbackResponse.headers.get("x-route-method")).toBe("GET");
    expect(fallbackResponse.headers.get("x-item-id")).toBe("abc");

    expect(firstSharedFallbackResponse.status).toBe(200);
    expect(await firstSharedFallbackResponse.text()).toBe("");
    expect(firstSharedFallbackResponse.headers.get("x-route-method")).toBe("GET");
    expect(secondSharedFallbackResponse.status).toBe(200);
    expect(await secondSharedFallbackResponse.text()).toBe("");
    expect(secondSharedFallbackResponse.headers.get("x-route-method")).toBe("GET");

    expect(honoFallbackResponse.status).toBe(200);
    expect(await honoFallbackResponse.text()).toBe("");
    expect(honoFallbackResponse.headers.get("x-route-method")).toBe("GET");
    expect(honoFallbackResponse.headers.get("x-item-id")).toBe("abc");

    expect(lambdaFallbackResponse.statusCode).toBe(200);
    expect(lambdaFallbackResponse.body).toBe("");
    expect(lambdaFallbackResponse.headers?.["x-route-method"]).toBe("GET");
    expect(lambdaFallbackResponse.headers?.["x-item-id"]).toBe("abc");
  });

  it("should preserve a matching explicit HEAD error response instead of falling back to GET", async () => {
    @Controller("/head-policy")
    class ExplicitHeadErrorController {
      @Get("/missing")
      getMissing(): Response {
        return new Response("get body", {
          headers: {
            "x-route-method": "GET",
          },
        });
      }

      @Head("/missing")
      headMissing(): Response {
        return new Response("head body should be stripped", {
          status: 404,
          headers: {
            "x-croco-explicit-head-route-miss": "1",
            "x-route-method": "HEAD",
          },
        });
      }
    }

    const app = createApp({ controllers: [ExplicitHeadErrorController] });
    const response = await app.fetch(
      new Request("http://localhost/head-policy/missing", { method: "HEAD" }),
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("x-route-method")).toBe("HEAD");
  });

  it("should apply explicit HEAD policy through the Node listener dispatcher", async () => {
    @Controller("/head-policy")
    class NodeHeadPolicyController {
      @Get("/listener")
      getListener(): Response {
        return new Response("get body", {
          headers: {
            "x-route-method": "GET",
          },
        });
      }

      @Head("/listener")
      headListener(): Response {
        return new Response("head body should be stripped", {
          headers: {
            "x-route-method": "HEAD",
          },
        });
      }
    }

    const app = createApp({ controllers: [NodeHeadPolicyController] });

    await app.listen(3000);

    const serveOptions = vi.mocked(createAdaptorServer).mock.calls[0]?.[0] as
      | NodeServerOptions
      | undefined;
    expect(serveOptions).toBeDefined();

    if (!serveOptions) {
      return;
    }

    const response = await serveOptions.fetch(
      new Request("http://localhost/head-policy/listener", { method: "HEAD" }),
      {} as HttpBindings,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(response.headers.get("x-route-method")).toBe("HEAD");
  });

  it("should handle POST with body", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(
      new Request("http://localhost/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "New User" }),
      }),
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.created).toBe(true);
    expect(json.data).toEqual({ name: "New User" });
  });

  it("should resolve parameter pipes through the app container", async () => {
    class PipeDependency {
      format(value: string): string {
        return `container:${value}`;
      }
    }

    class ContainerBackedPipe implements PipeTransform<unknown, string> {
      constructor(private readonly dependency: PipeDependency) {}

      transform(value: unknown, metadata: ArgumentMetadata): string {
        void metadata;
        const input =
          value && typeof value === "object" && "name" in value
            ? (value as { name?: unknown }).name
            : value;
        return this.dependency.format(String(input));
      }
    }

    const ContainerBackedPipeCtor = ContainerBackedPipe as unknown as PipeTransformConstructor;

    @Controller("/pipes")
    class PipeController {
      @Post("/body")
      create(value: string) {
        return { value };
      }
    }

    const params = new Map<string | symbol, ParamMetadata[]>();
    params.set("create", [
      {
        type: ParamType.BODY,
        index: 0,
        pipes: [ContainerBackedPipeCtor],
      },
    ]);
    Reflect.defineMetadata(REST_PARAMS_KEY, params, PipeController);

    Container.set(ContainerBackedPipe, new ContainerBackedPipe(new PipeDependency()));

    const app = createApp({
      controllers: [PipeController],
      securityValidation: "off",
    });

    const response = await app.fetch(
      new Request("http://localhost/pipes/body", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "croco" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ value: "container:croco" });
  });

  it("should return 404 for unknown routes", async () => {
    const app = createApp({ controllers: [TestController] });

    const response = await app.fetch(new Request("http://localhost/unknown"));
    const headResponse = await app.fetch(
      new Request("http://localhost/unknown", { method: "HEAD" }),
    );

    expect(response.status).toBe(404);
    expect(headResponse.status).toBe(404);
    expect(await headResponse.text()).toBe("");
  });

  it("should serve static assets and keep listen callback compatibility", async () => {
    const app = createApp({ controllers: [TestController] });
    const staticDir = await createStaticFixture({
      "index.html": "<html><body>spa</body></html>",
      "assets/app.js": 'console.log("app")',
    });
    const callback = vi.fn();

    try {
      await app.listen(3000, callback);

      expect(vi.mocked(createAdaptorServer)).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);

      await app.listen(3001, { staticDir, spaFallback: true }, callback);

      expect(vi.mocked(createAdaptorServer)).toHaveBeenCalledTimes(2);
      expect(callback).toHaveBeenCalledTimes(2);

      const assetResponse = await app.fetch(new Request("http://localhost/assets/app.js"));

      expect(assetResponse.status).toBe(200);
      expect(assetResponse.headers.get("content-type")).toContain("text/javascript");
      expect(await assetResponse.text()).toContain("console.log");
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("should return index.html for SPA routes when fallback is enabled", async () => {
    const app = createApp({ controllers: [TestController] });
    const staticDir = await createStaticFixture({
      "index.html": "<html><body>spa shell</body></html>",
    });

    try {
      await app.listen(3000, { staticDir, spaFallback: true });

      const response = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toContain("spa shell");

      const apiResponse = await app.fetch(new Request("http://localhost/api/hello"));

      expect(apiResponse.status).toBe(200);
      expect(await apiResponse.json()).toEqual({ message: "Hello, World!" });
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("should not use SPA fallback for extension paths or non-html accept headers", async () => {
    const app = createApp({ controllers: [TestController] });
    const staticDir = await createStaticFixture({
      "index.html": "<html><body>spa shell</body></html>",
    });

    try {
      await app.listen(3000, { staticDir, spaFallback: true });

      const assetLikeResponse = await app.fetch(
        new Request("http://localhost/missing.js", {
          headers: { Accept: "text/html" },
        }),
      );

      const jsonResponse = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "application/json" },
        }),
      );

      expect(assetLikeResponse.status).toBe(404);
      expect(jsonResponse.status).toBe(404);
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("should return 404 for missing assets inside asset directories", async () => {
    const app = createApp({ controllers: [TestController] });
    const staticDir = await createStaticFixture({
      "index.html": "<html><body>spa shell</body></html>",
      "assets/app.js": 'console.log("app")',
    });

    try {
      await app.listen(3000, { staticDir, spaFallback: true });

      const response = await app.fetch(
        new Request("http://localhost/assets/missing.js", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
      );

      expect(response.status).toBe(404);
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("should not return SPA html for application json requests", async () => {
    const app = createApp({ controllers: [TestController] });
    const staticDir = await createStaticFixture({
      "index.html": "<html><body>spa shell</body></html>",
    });

    try {
      await app.listen(3000, { staticDir, spaFallback: true });

      const response = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "application/json" },
        }),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")?.includes("text/html") ?? false).toBe(false);
      expect(await response.text()).not.toContain("spa shell");
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("should preserve binary body through lambda request/response", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();
    const binaryBody = Buffer.from([0xc3, 0x28, 0xff, 0xfe, 0x00, 0x61, 0x80]);

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "POST",
            path: "/lambda/binary-echo",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "$default",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        rawPath: "/lambda/binary-echo",
        rawQueryString: "",
        headers: { "content-type": "application/octet-stream" },
        body: binaryBody.toString("base64"),
        isBase64Encoded: true,
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.isBase64Encoded).toBe(true);
    expect(response.body).not.toBeUndefined();

    const decoded = Buffer.from(response.body ?? "", "base64");
    expect(Buffer.compare(decoded, binaryBody)).toBe(0);
  });

  it("should map a single Lambda Set-Cookie response header to API Gateway v2 cookies", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: createRequestContext("GET", "/lambda/single-cookie"),
        rawPath: "/lambda/single-cookie",
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "x-cookie-test": "single",
    });
    expect(response.cookies).toEqual(["session=abc; Path=/; HttpOnly"]);
    expect(response.body).toBe(JSON.stringify({ ok: true }));
    expect(response.isBase64Encoded).toBe(false);
  });

  it("should map multiple Lambda Set-Cookie response headers without comma splitting", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: createRequestContext("GET", "/lambda/multiple-cookies"),
        rawPath: "/lambda/multiple-cookies",
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "x-cookie-test": "multiple",
    });
    expect(response.cookies).toEqual([
      "session=abc; Path=/; HttpOnly",
      "theme=dark; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
    ]);
    expect(response.body).toBe(JSON.stringify({ ok: true }));
    expect(response.isBase64Encoded).toBe(false);
  });

  it("should fail fast for unsupported route methods instead of registering all routes", () => {
    const hono = {
      all: () => {
        throw new Error("should not register unsupported methods as all");
      },
      get: () => {},
      post: () => {},
      put: () => {},
      patch: () => {},
      delete: () => {},
      options: () => {},
    };

    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      fatal: vi.fn(),
      child: () => logger,
    } as unknown as Logger;

    const registrar = new CrocoRouteRegistrar(hono as never, new ErrorHandler(logger), [], logger);

    expect(() => {
      registrar.register({
        method: "TRACE",
        path: "/trace",
        methodName: "trace",
        handler: async () => undefined,
      });
    }).toThrow("Unsupported route method: TRACE");
  });

  it("should keep json lambda response behavior unchanged", async () => {
    const app = createApp({ controllers: [TestController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/api/hello",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "$default",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        rawPath: "/api/hello",
        rawQueryString: "",
        headers: { "content-type": "application/json" },
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.isBase64Encoded).toBe(false);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ message: "Hello, World!" });
  });

  it("should expose Lambda runtime context and drain waitUntil work before responding", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/lambda/runtime-context",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "$default",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        rawPath: "/lambda/runtime-context",
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      platform: "lambda",
      requestId: "gateway-req-123",
      awsRequestId: "req-123",
      waitUntil: true,
      flush: true,
      env: true,
      filesystem: true,
      nodeApi: true,
      requestLifecycle: true,
    });
    expect(lambdaWaitUntilCompleted).toBe(true);
  });

  it("should include API Gateway request id metadata in Lambda Problem responses", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          ...createRequestContext("GET", "/lambda/problem"),
          requestId: "gateway-problem-req-123",
        },
        rawPath: "/lambda/problem",
      }),
      lambdaContext,
    );
    const body = JSON.parse(response.body ?? "{}") as ProblemCorrelationResponse;

    expect(response.statusCode).toBe(400);
    expect(body).toMatchObject({
      title: "Bad Request",
      status: 400,
      code: "test/problem",
      detail: "Lambda transport problem for correlation metadata",
      instance: "https://lambda.local/lambda/problem",
      requestId: "gateway-problem-req-123",
    });
  });

  it("should log rejected Lambda waitUntil work after draining", async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      fatal: vi.fn(),
      child: () => logger,
    } as unknown as Logger & { error: ReturnType<typeof vi.fn> };
    Container.set(Logger, logger);
    Container.set(LOGGER_TOKEN, logger);
    Container.set(ErrorHandler, new ErrorHandler(logger));
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/lambda/runtime-context-rejected-wait-until",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "$default",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        rawPath: "/lambda/runtime-context-rejected-wait-until",
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ ok: true });
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith("Lambda waitUntil task rejected", {
      taskIndex: 0,
      reason: expect.any(Error),
    });
    const [, context] = logger.error.mock.calls[0] as [
      string,
      { taskIndex: number; reason: Error },
    ];
    expect(context.reason.message).toBe("lambda waitUntil failed");
  });

  it("should parse traceparent with traceId spanId and traceFlags", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    const traceFlagsHex = "01";
    const expectedTraceFlags = 1; // Number.parseInt('01', 16)

    const response = await handler(
      createLambdaEvent({
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/lambda/trace-context",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "$default",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        rawPath: "/lambda/trace-context",
        rawQueryString: "",
        headers: {
          traceparent: `00-${traceId}-${spanId}-${traceFlagsHex}`,
        },
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      traceId,
      spanId,
      traceFlags: expectedTraceFlags,
    });
  });

  it("should join API Gateway v2 cookies into the Lambda Fetch Cookie header", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        routeKey: "GET /lambda/request-headers",
        rawPath: "/lambda/request-headers",
        cookies: ["session=abc", "theme=dark"],
        headers: {
          "X-Custom-Header": "case-insensitive-value",
        },
        requestContext: createRequestContext("GET", "/lambda/request-headers"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      cookie: "session=abc; theme=dark",
      customHeader: "case-insensitive-value",
    });
  });

  it("should preserve an explicit Cookie header over API Gateway v2 cookies", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        routeKey: "GET /lambda/request-headers",
        rawPath: "/lambda/request-headers",
        cookies: ["session=event", "theme=event"],
        headers: {
          Cookie: "session=header; theme=header",
        },
        requestContext: createRequestContext("GET", "/lambda/request-headers"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      cookie: "session=header; theme=header",
      customHeader: null,
    });
  });

  it("should preserve an explicit lowercase cookie header over API Gateway v2 cookies", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        routeKey: "GET /lambda/request-headers",
        rawPath: "/lambda/request-headers",
        cookies: ["session=event"],
        headers: {
          cookie: "session=lowercase-header",
        },
        requestContext: createRequestContext("GET", "/lambda/request-headers"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      cookie: "session=lowercase-header",
      customHeader: null,
    });
  });

  it("should not synthesize a Cookie header from an empty API Gateway v2 cookies array", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        routeKey: "GET /lambda/request-headers",
        rawPath: "/lambda/request-headers",
        cookies: [],
        requestContext: createRequestContext("GET", "/lambda/request-headers"),
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      cookie: null,
      customHeader: null,
    });
  });

  it("should preserve lambda event metadata in raw hono env", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        version: "2.0",
        routeKey: "GET /lambda/event-metadata",
        rawPath: "/lambda/event-metadata",
        rawQueryString: "",
        cookies: ["session=abc", "theme=dark"],
        headers: { "content-type": "application/json" },
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/lambda/event-metadata",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "GET /lambda/event-metadata",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
          authorizer: {
            jwt: {
              claims: {
                sub: "user-123",
                tenantId: "tenant-456",
              },
              scopes: ["read:users"],
            },
          },
        },
        isBase64Encoded: false,
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      stage: "$default",
      cookies: ["session=abc", "theme=dark"],
      authorizer: {
        jwt: {
          claims: {
            sub: "user-123",
            tenantId: "tenant-456",
          },
          scopes: ["read:users"],
        },
      },
      awsRequestId: "req-123",
    });
  });

  @Controller("/reports")
  class ReportController {
    @Get("/error")
    reportError(): string {
      throw new Error("database pool exhausted");
    }

    @Get("/thrown-value")
    reportThrownValue(): string {
      throw "unexpected";
    }

    @Get("/filtered")
    @UseFilters(HttpExceptionFilter)
    reportFiltered(): string {
      throw new Error("database pool exhausted");
    }
  }

  it("uses the same code for the default ErrorHandler and HttpExceptionFilter fallbacks", async () => {
    const app = createApp({ controllers: [ReportController] });
    const filtered = await app.fetch(new Request("http://localhost/reports/filtered"));
    const filteredBody = (await filtered.json()) as Record<string, unknown>;
    expect(filteredBody).toMatchObject({ status: 500, code: "INTERNAL_SERVER_ERROR" });

    for (const path of ["/reports/error", "/reports/thrown-value"]) {
      const response = await app.fetch(new Request(`http://localhost${path}`));
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(500);
      expect({ path, code: body.code, hasProblemCode: typeof body.code === "string" }).toEqual({
        path,
        code: filteredBody.code,
        hasProblemCode: true,
      });
      expect(body.detail).not.toContain("database pool exhausted");
    }
  });

  it("should expose lambda event and context through exported helpers", async () => {
    const app = createApp({ controllers: [LambdaController] });
    const handler = app.lambdaHandler();

    const response = await handler(
      createLambdaEvent({
        version: "2.0",
        routeKey: "GET /lambda/helper-metadata",
        rawPath: "/lambda/helper-metadata",
        rawQueryString: "",
        cookies: ["helper=event"],
        headers: { "content-type": "application/json" },
        requestContext: {
          accountId: "123456789012",
          apiId: "api-123",
          domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
          domainPrefix: "example",
          http: {
            method: "GET",
            path: "/lambda/helper-metadata",
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: "vitest",
          },
          requestId: "gateway-req-123",
          routeKey: "GET /lambda/helper-metadata",
          stage: "$default",
          time: "17/Mar/2026:12:00:00 +0000",
          timeEpoch: 1710676800000,
        },
        isBase64Encoded: false,
      }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      stage: "$default",
      cookies: ["helper=event"],
      awsRequestId: "req-123",
    });
  });
});
