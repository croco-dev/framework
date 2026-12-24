import "reflect-metadata";

import { Container } from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import { Controller, Get } from "@croco/protocols-rest";
import {
  createSlidingWindowPolicy,
  RateLimiter,
  RateLimitKeyBuilder,
  SlidingWindowInMemoryStore,
} from "@croco/ratelimit-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../libs/CrocoApp";
import { ErrorHandler } from "../libs/ErrorHandler";
import { HealthCheckRegistry } from "../libs/HealthCheckRegistry";
import {
  rateLimitHttpMiddleware,
  type RateLimitHttpOptions,
} from "../libs/middleware/RateLimitMiddleware";
import type { DevInspectorEndpointOptions } from "../libs/devInspectorEndpoint";
import type { DiagnosticsEndpointOptions } from "../libs/operationalEndpoints";
import type { LambdaContext, LambdaEvent, MiddlewareFunction } from "../libs/types";

const DIAGNOSTICS_TOKEN = "diagnostics-secret";
const INSPECTOR_TOKEN = "inspector-secret";
const LIMIT = 3;

@Controller("/limited")
class LimitedController {
  @Get("/resource")
  resource() {
    return { ok: true };
  }
}

type LimitedAppOptions = {
  readonly diagnostics?: DiagnosticsEndpointOptions;
  readonly devInspector?: DevInspectorEndpointOptions;
  readonly limiter?: Partial<Omit<RateLimitHttpOptions, "rateLimiter" | "policy">> | false;
};

function createRateLimit(
  options: Partial<Omit<RateLimitHttpOptions, "rateLimiter" | "policy">> = {},
): MiddlewareFunction {
  return rateLimitHttpMiddleware({
    rateLimiter: new RateLimiter(new SlidingWindowInMemoryStore(), new RateLimitKeyBuilder(["ip"])),
    policy: createSlidingWindowPolicy("operator-endpoints", LIMIT, 60_000),
    ...options,
  });
}

function createLimitedApp(options: LimitedAppOptions) {
  return createApp({
    controllers: [LimitedController],
    middlewares: options.limiter === false ? [] : [createRateLimit(options.limiter)],
    securityValidation: "off",
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
    ...(options.devInspector ? { devInspector: options.devInspector } : {}),
  });
}

function nodeEnv(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } }, outgoing: {} };
}

function sendFrom(
  app: ReturnType<typeof createApp>,
  remoteAddress: string,
): (path: string, headers?: Record<string, string>) => Promise<Response> {
  const handler = app.nodeHandler();
  return (path, headers = {}) =>
    handler(new Request(`http://localhost${path}`, { headers }), nodeEnv(remoteAddress));
}

async function statuses(
  send: (path: string, headers?: Record<string, string>) => Promise<Response>,
  path: string,
  count: number,
  headers: Record<string, string> = {},
): Promise<number[]> {
  const result: number[] = [];
  for (let index = 0; index < count; index++) {
    result.push((await send(path, headers)).status);
  }
  return result;
}

const tokenDiagnostics: DiagnosticsEndpointOptions = {
  exposure: "token",
  token: DIAGNOSTICS_TOKEN,
};
const tokenInspector: DevInspectorEndpointOptions = {
  exposure: "token",
  token: INSPECTOR_TOKEN,
};
const wrongDiagnosticsToken = { "X-Diagnostics-Token": "guess" };
const rightDiagnosticsToken = { "X-Diagnostics-Token": DIAGNOSTICS_TOKEN };

describe("rate limit on operator endpoints", () => {
  beforeEach(() => {
    Container.reset();
    vi.unstubAllEnvs();
    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      fatal: () => {},
      child: () => logger,
    } as unknown as Logger;
    Container.set(Logger, logger);
    Container.set(ErrorHandler, new ErrorHandler(logger));
    Container.set(HealthCheckRegistry, new HealthCheckRegistry());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("limits wrong diagnostics tokens and then rejects the correct token in the same window", async () => {
    const app = createLimitedApp({ diagnostics: tokenDiagnostics });
    const attacker = sendFrom(app, "203.0.113.10");

    expect(await statuses(attacker, "/diagnostics", LIMIT, wrongDiagnosticsToken)).toEqual([
      403, 403, 403,
    ]);
    const limited = await attacker("/diagnostics", wrongDiagnosticsToken);
    const correctTokenWhileLimited = await attacker("/diagnostics", rightDiagnosticsToken);

    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(correctTokenWhileLimited.status).toBe(429);
    expect(JSON.stringify(await correctTokenWhileLimited.json())).not.toContain("components");

    const otherClient = await sendFrom(app, "203.0.113.20")("/diagnostics", rightDiagnosticsToken);
    expect(otherClient.status).toBe(200);
  });

  it("limits wrong dev inspector tokens the same way", async () => {
    const app = createLimitedApp({ devInspector: tokenInspector });
    const attacker = sendFrom(app, "203.0.113.10");
    const wrong = { "X-Dev-Inspector-Token": "guess" };

    expect(await statuses(attacker, "/dev/inspector", LIMIT, wrong)).toEqual([403, 403, 403]);
    expect((await attacker("/dev/inspector", wrong)).status).toBe(429);
    expect(
      (await attacker("/dev/inspector", { "X-Dev-Inspector-Token": INSPECTOR_TOKEN })).status,
    ).toBe(429);
  });

  it("charges both diagnostics paths to the limiter key, which by default holds no path", async () => {
    const app = createLimitedApp({ diagnostics: tokenDiagnostics });
    const attacker = sendFrom(app, "203.0.113.10");

    expect((await attacker("/diagnostics", wrongDiagnosticsToken)).status).toBe(403);
    expect((await attacker("/health/diagnostics", wrongDiagnosticsToken)).status).toBe(403);
    expect((await attacker("/diagnostics", wrongDiagnosticsToken)).status).toBe(403);
    expect((await attacker("/health/diagnostics", wrongDiagnosticsToken)).status).toBe(429);
    expect((await attacker("/diagnostics", wrongDiagnosticsToken)).status).toBe(429);
  });

  it("limits custom exposure guards", async () => {
    const app = createLimitedApp({
      diagnostics: {
        exposure: "custom",
        guard: ({ header }) => header("X-Internal-Request") === "true",
      },
      devInspector: {
        exposure: "custom",
        guard: ({ header }) => header("X-Internal-Request") === "true",
      },
    });

    const diagnosticsClient = sendFrom(app, "203.0.113.10");
    expect(await statuses(diagnosticsClient, "/diagnostics", LIMIT + 1)).toEqual([
      403, 403, 403, 429,
    ]);

    const inspectorClient = sendFrom(app, "203.0.113.11");
    expect(await statuses(inspectorClient, "/dev/inspector", LIMIT + 1)).toEqual([
      403, 403, 403, 429,
    ]);
  });

  it("does not limit private exposure", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const app = createLimitedApp({
      diagnostics: { exposure: "private" },
      devInspector: { exposure: "private" },
    });
    const monitor = sendFrom(app, "203.0.113.10");

    expect(await statuses(monitor, "/diagnostics", LIMIT + 2)).toEqual([200, 200, 200, 200, 200]);
    expect(await statuses(monitor, "/health/diagnostics", LIMIT + 2)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(await statuses(monitor, "/dev/inspector", LIMIT + 2)).toEqual([200, 200, 200, 200, 200]);
  });

  it("never limits health, readiness, or metrics requests", async () => {
    const app = createLimitedApp({ diagnostics: tokenDiagnostics, devInspector: tokenInspector });
    const monitor = sendFrom(app, "203.0.113.10");

    await statuses(monitor, "/diagnostics", LIMIT + 1, wrongDiagnosticsToken);
    expect((await monitor("/diagnostics", wrongDiagnosticsToken)).status).toBe(429);

    for (const path of ["/health", "/health/live", "/health/ready", "/ready", "/metrics"]) {
      expect(await statuses(monitor, path, LIMIT + 2)).toEqual([200, 200, 200, 200, 200]);
    }
  });

  it("keeps today's responses when the app configures no rate limiter", async () => {
    const app = createLimitedApp({
      diagnostics: tokenDiagnostics,
      devInspector: tokenInspector,
      limiter: false,
    });
    const caller = sendFrom(app, "203.0.113.10");

    expect(await statuses(caller, "/diagnostics", LIMIT + 3, wrongDiagnosticsToken)).toEqual([
      403, 403, 403, 403, 403, 403,
    ]);
    expect((await caller("/diagnostics", rightDiagnosticsToken)).status).toBe(200);
    expect(
      await statuses(caller, "/dev/inspector", LIMIT + 3, { "X-Dev-Inspector-Token": "guess" }),
    ).toEqual([403, 403, 403, 403, 403, 403]);
  });

  it("returns the same 429 response as a controller route behind the same limiter", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T00:00:00.000Z"));
    const app = createLimitedApp({ diagnostics: tokenDiagnostics });
    const headers = {
      ...wrongDiagnosticsToken,
      "x-request-id": "request-1",
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    };

    const operator = sendFrom(app, "203.0.113.10");
    await statuses(operator, "/diagnostics", LIMIT, headers);
    const operatorLimited = await operator("/diagnostics", headers);

    const api = sendFrom(app, "203.0.113.20");
    await statuses(api, "/limited/resource", LIMIT, headers);
    const routeLimited = await api("/limited/resource", headers);

    expect(operatorLimited.status).toBe(429);
    expect(routeLimited.status).toBe(429);
    expect(withoutDate(operatorLimited.headers)).toEqual(withoutDate(routeLimited.headers));
    const operatorBody = (await operatorLimited.json()) as Record<string, unknown>;
    const routeBody = (await routeLimited.json()) as Record<string, unknown>;
    expect(operatorBody["instance"]).toBe("http://localhost/diagnostics");
    expect({ ...operatorBody, instance: undefined }).toEqual({ ...routeBody, instance: undefined });
  });

  it("refunds rejected guesses when the app's limiter skips failed requests", async () => {
    const app = createLimitedApp({
      diagnostics: tokenDiagnostics,
      limiter: { skipFailedRequests: true },
    });
    const attacker = sendFrom(app, "203.0.113.10");

    expect(await statuses(attacker, "/diagnostics", LIMIT + 3, wrongDiagnosticsToken)).toEqual([
      403, 403, 403, 403, 403, 403,
    ]);
    expect(await statuses(attacker, "/diagnostics", LIMIT + 1, rightDiagnosticsToken)).toEqual([
      200, 200, 200, 429,
    ]);
  });

  it("limits wrong diagnostics tokens over a real Node socket", async () => {
    const server = await createLimitedApp({ diagnostics: tokenDiagnostics }).listen(0);
    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new TypeError("The Node listener did not report a TCP address.");
      }
      const url = `http://127.0.0.1:${address.port}/diagnostics`;
      const attempts: number[] = [];
      for (let index = 0; index <= LIMIT; index++) {
        attempts.push((await fetch(url, { headers: wrongDiagnosticsToken })).status);
      }
      const correctToken = await fetch(url, { headers: rightDiagnosticsToken });

      expect(attempts).toEqual([403, 403, 403, 429]);
      expect(correctToken.status).toBe(429);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keys Lambda requests by the caller's source IP", async () => {
    const app = createLimitedApp({ diagnostics: tokenDiagnostics });
    const handler = app.lambdaHandler();
    const invoke = async (sourceIp: string, token: string) =>
      (await handler(createLambdaEvent("/diagnostics", sourceIp, token), createLambdaContext()))
        .statusCode;

    const attacker: number[] = [];
    for (let index = 0; index <= LIMIT; index++) {
      attacker.push(await invoke("198.51.100.1", "guess"));
    }

    expect(attacker).toEqual([403, 403, 403, 429]);
    expect(await invoke("198.51.100.2", "guess")).toBe(403);
    expect(await invoke("198.51.100.2", DIAGNOSTICS_TOKEN)).toBe(200);
  });

  it("keys Workers requests by the cf-connecting-ip header", async () => {
    const app = createLimitedApp({ diagnostics: tokenDiagnostics });
    const executionContext = {
      waitUntil: () => {},
      passThroughOnException: () => {},
      props: {},
    };
    const fetchFrom = async (clientIp: string) => {
      const request = new Request("http://localhost/diagnostics", {
        headers: { ...wrongDiagnosticsToken, "cf-connecting-ip": clientIp },
      });
      const response = await app.fetch(
        request,
        {
          platform: "cloudflare-workers",
          abortSignal: request.signal,
          env: {},
          native: { executionContext },
          waitUntil: () => {},
          capabilities: {
            env: true,
            filesystem: false,
            nodeApi: false,
            requestLifecycle: true,
            waitUntil: true,
            flush: false,
            streamingResponse: true,
            deadline: false,
            abortSignal: true,
            shutdown: false,
          },
        },
        { executionContext },
      );
      return response.status;
    };

    const attacker: number[] = [];
    for (let index = 0; index <= LIMIT; index++) {
      attacker.push(await fetchFrom("192.0.2.1"));
    }

    expect(attacker).toEqual([403, 403, 403, 429]);
    expect(await fetchFrom("192.0.2.2")).toBe(403);
  });
});

function withoutDate(headers: Headers): Record<string, string> {
  const entries = [...headers.entries()].filter(([name]) => name !== "date");
  return Object.fromEntries(entries);
}

function createLambdaEvent(path: string, sourceIp: string, token: string): LambdaEvent {
  return {
    version: "2.0",
    routeKey: `GET ${path}`,
    rawPath: path,
    rawQueryString: "",
    headers: { "x-diagnostics-token": token },
    requestContext: {
      accountId: "123456789012",
      apiId: "api-123",
      domainName: "example.execute-api.ap-northeast-2.amazonaws.com",
      domainPrefix: "example",
      http: { method: "GET", path, protocol: "HTTP/1.1", sourceIp, userAgent: "vitest" },
      requestId: "api-request-123",
      routeKey: `GET ${path}`,
      stage: "$default",
      time: "13/Jul/2026:00:00:00 +0000",
      timeEpoch: 1_783_900_800_000,
    },
    isBase64Encoded: false,
  };
}

function createLambdaContext(): LambdaContext {
  return {
    callbackWaitsForEmptyEventLoop: false,
    functionName: "operator-endpoint-rate-limit",
    functionVersion: "$LATEST",
    invokedFunctionArn: "arn:aws:lambda:ap-northeast-2:123456789012:function:operator",
    memoryLimitInMB: "128",
    awsRequestId: "aws-request-123",
    logGroupName: "/aws/lambda/operator-endpoint-rate-limit",
    logStreamName: "2026/12/24/[$LATEST]abcdef",
    getRemainingTimeInMillis: () => 5_000,
    done: () => {},
    fail: () => {},
    succeed: () => {},
  };
}
