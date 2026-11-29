import "reflect-metadata";

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { RuntimeContext } from "@croco/framework-context";
import { Container, Context as FrameworkContext } from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import { Controller, Get } from "@croco/protocols-rest";
import type { RateLimitResult, RateLimitStore } from "@croco/ratelimit-core";
import {
  createSlidingWindowPolicy,
  createTokenBucketPolicy,
  RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY,
  RateLimitExceededProblem,
  RateLimitPolicyProblem,
  RateLimitRefundUnsupportedProblem,
  RateLimiter,
  RateLimitKeyBuilder,
  SlidingWindowInMemoryStore,
} from "@croco/ratelimit-core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../libs/CrocoApp";
import { ErrorHandler } from "../libs/ErrorHandler";
import { HealthCheckRegistry } from "../libs/HealthCheckRegistry";
import {
  createRateLimitMiddlewareFactory,
  createRuntimeAwareRateLimitClientIdentityPolicy,
  rateLimitHttpMiddleware,
} from "../libs/middleware/RateLimitMiddleware";
import type { MiddlewareFunction } from "../libs/types";

type RateLimitTestContext = Parameters<ReturnType<typeof rateLimitHttpMiddleware>>[0];

function createRateLimitTestContext(
  options: {
    path?: string;
    status?: number;
    requestHeaders?: Record<string, string>;
  } = {},
): {
  ctx: RateLimitTestContext;
  headers: Map<string, string>;
} {
  const store = new Map<string, unknown>();
  const headers = new Map<string, string>();
  const path = options.path ?? "/test";
  const requestHeaders = options.requestHeaders ?? {
    "x-forwarded-for": "127.0.0.1",
  };

  const ctx = {
    req: {
      method: "GET",
      path,
      headers: requestHeaders,
      url: `http://localhost${path}`,
    },
    res: { status: options.status ?? 200, headers: {} },
    raw: {
      header: (name: string, value: string) => {
        headers.set(name, value);
      },
      json: () => new Response(),
    },
    set: <T>(key: string, value: T) => {
      store.set(key, value);
    },
    get: <T>(key: string): T | undefined => store.get(key) as T | undefined,
    header: (name: string) => requestHeaders[name],
  } as unknown as RateLimitTestContext;

  return { ctx, headers };
}

describe("RateLimitMiddleware", () => {
  let rateLimiter: RateLimiter;

  @Controller("/limited")
  class RateLimitedController {
    @Get("/resource")
    getResource() {
      return { ok: true };
    }
  }

  const exposeIdentity: MiddlewareFunction = async (ctx, next) => {
    await next();
    const identity = ctx.get<{ value: string; source: string }>(
      RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY,
    );
    ctx.raw.header("x-client-identity", identity?.value ?? "missing");
    ctx.raw.header("x-client-identity-source", identity?.source ?? "missing");
  };

  function createNodeRateLimitApp(
    clientIdentity?: ReturnType<typeof createRuntimeAwareRateLimitClientIdentityPolicy>,
  ) {
    return createApp({
      controllers: [RateLimitedController],
      middlewares: [
        rateLimitHttpMiddleware({
          rateLimiter: new RateLimiter(
            new SlidingWindowInMemoryStore(),
            new RateLimitKeyBuilder(["ip"]),
          ),
          policy: createSlidingWindowPolicy("node-peer", 1, 60000),
          ...(clientIdentity ? { clientIdentity } : {}),
        }),
        exposeIdentity,
      ],
      securityValidation: "off",
    });
  }

  const nodeEnv = (remoteAddress: string) => ({
    incoming: { socket: { remoteAddress } },
    outgoing: {},
  });

  beforeEach(() => {
    Container.reset();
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

    const store = new SlidingWindowInMemoryStore();
    const keyBuilder = new RateLimitKeyBuilder(["ip"]);
    rateLimiter = new RateLimiter(store, keyBuilder, { failOpen: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("rateLimitHttpMiddleware", () => {
    it("should allow requests within rate limit", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("test", 10, 60000),
      });

      let nextCalled = false;

      const ctx = {
        req: {
          method: "GET",
          path: "/test",
          headers: { "x-forwarded-for": "127.0.0.1" },
          url: "http://localhost/test",
        },
        res: { status: 200, headers: {} },
        raw: { header: () => {}, json: () => new Response() },
        set: () => {},
        get: () => undefined,
        header: (name: string) => (name === "x-forwarded-for" ? "127.0.0.1" : undefined),
      } as unknown as Parameters<typeof middleware>[0];

      await middleware(ctx, async () => {
        nextCalled = true;
      });

      expect(nextCalled).toBe(true);
    });

    it("should block requests exceeding rate limit", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict", 1, 60000),
        failOpen: false,
      });

      const ctx = {
        req: {
          method: "GET",
          path: "/test",
          headers: { "x-forwarded-for": "127.0.0.1" },
          url: "http://localhost/test",
        },
        res: { status: 200, headers: {} },
        raw: { header: () => {}, json: () => new Response() },
        set: () => {},
        get: () => undefined,
        header: (name: string) => (name === "x-forwarded-for" ? "127.0.0.1" : undefined),
      } as unknown as Parameters<typeof middleware>[0];

      await middleware(ctx, async () => {});

      await expect(middleware(ctx, async () => {})).rejects.toThrow("Rate limit exceeded");
    });

    it("should add rate limit headers when addHeaders is true", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("test", 10, 60000),
        addHeaders: true,
      });

      const mockStore = new Map<string, unknown>();

      const ctx = {
        req: {
          method: "GET",
          path: "/test",
          headers: { "x-forwarded-for": "127.0.0.1" },
          url: "http://localhost/test",
        },
        res: { status: 200, headers: {} },
        raw: {
          header: () => {},
          json: () => new Response(),
        },
        set: <T>(key: string, value: T) => {
          mockStore.set(key, value);
        },
        get: <T>(key: string): T | undefined => mockStore.get(key) as T,
        header: (name: string) => (name === "x-forwarded-for" ? "127.0.0.1" : undefined),
      } as unknown as Parameters<typeof middleware>[0];

      await middleware(ctx, async () => {});

      const rateLimitHeaders = ctx.get<Record<string, string>>("rateLimitHeaders");
      const rateLimitResult = ctx.get<RateLimitResult>("rateLimitResult");
      expect(rateLimitHeaders).toBeDefined();
      expect(rateLimitHeaders?.["X-RateLimit-Limit"]).toBeDefined();
      expect(rateLimitHeaders?.["X-RateLimit-Remaining"]).toBeDefined();
      expect(rateLimitResult?.policyName).toBe("test");
    });

    it("should reject a store outage when middleware is fail-closed despite a fail-open limiter default", async () => {
      vi.useFakeTimers();
      const now = Date.UTC(2026, 0, 1);
      vi.setSystemTime(now);
      const recordEvent = vi.fn();
      const rejectingStore = {
        check: vi.fn().mockRejectedValue(new Error("store unavailable")),
      } as unknown as RateLimitStore;
      const degradedRateLimiter = new RateLimiter(rejectingStore, () => "degraded:key", {
        failOpen: true,
      });
      const middleware = rateLimitHttpMiddleware({
        rateLimiter: degradedRateLimiter,
        policy: createTokenBucketPolicy("degraded", 10, 3, 1000),
        addHeaders: true,
        failOpen: false,
      });
      const { ctx, headers } = createRateLimitTestContext();

      await expect(
        FrameworkContext.run(
          { requestId: "fail-closed-store", runtimeInspector: { recordEvent } },
          () => middleware(ctx, async () => {}),
        ),
      ).rejects.toBeInstanceOf(RateLimitExceededProblem);

      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "rate-limit.store-unavailable",
          outcome: "failed",
          details: { policy: "degraded", action: "rejected" },
        }),
      );

      expect(headers.get("X-RateLimit-Limit")).toBe("10");
      expect(headers.get("X-RateLimit-Remaining")).toBe("0");
      expect(headers.get("X-RateLimit-Reset")).toBe(String(Math.ceil((now + 1000 / 3) / 1000)));
      expect(headers.get("Retry-After")).toBe("1");
    });

    it("should allow a store outage with diagnostics when middleware is fail-open despite a fail-closed limiter default", async () => {
      const recordEvent = vi.fn();
      const rejectingStore = {
        check: vi.fn().mockRejectedValue(new Error("store unavailable")),
      } as unknown as RateLimitStore;
      const degradedRateLimiter = new RateLimiter(rejectingStore, () => "degraded:key", {
        failOpen: false,
      });
      const middleware = rateLimitHttpMiddleware({
        rateLimiter: degradedRateLimiter,
        policy: createSlidingWindowPolicy("degraded-open", 10, 60_000),
        skipSuccessfulRequests: true,
        skipFailedRequests: true,
        failOpen: true,
      });
      const { ctx } = createRateLimitTestContext();
      const next = vi.fn().mockResolvedValue(undefined);

      await FrameworkContext.run(
        { requestId: "fail-open-store", runtimeInspector: { recordEvent } },
        () => middleware(ctx, next),
      );

      expect(next).toHaveBeenCalledOnce();
      expect(ctx.get<RateLimitResult>("rateLimitResult")).toMatchObject({
        success: true,
        degraded: true,
        remaining: 10,
      });
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "rate-limit.store-unavailable",
          outcome: "failed",
          details: { policy: "degraded-open", action: "allowed" },
        }),
      );
    });

    it("should record one store outage diagnostic when an allowed request later fails", async () => {
      const recordEvent = vi.fn();
      const rejectingStore = {
        check: vi.fn().mockRejectedValue(new Error("store unavailable")),
      } as unknown as RateLimitStore;
      const middleware = rateLimitHttpMiddleware({
        rateLimiter: new RateLimiter(rejectingStore, () => "degraded:key"),
        policy: createSlidingWindowPolicy("degraded-handler-failure", 10, 60_000),
        failOpen: true,
      });
      const { ctx } = createRateLimitTestContext();

      await expect(
        FrameworkContext.run(
          { requestId: "fail-open-handler-failure", runtimeInspector: { recordEvent } },
          () =>
            middleware(ctx, async () => {
              throw new Error("handler failed");
            }),
        ),
      ).rejects.toThrow("handler failed");

      expect(
        recordEvent.mock.calls.filter(([event]) => event.kind === "rate-limit.store-unavailable"),
      ).toHaveLength(1);
    });

    it("should ignore spoofable proxy headers for Node requests", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("node-spoofed-headers", 10, 60000),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: {
          "x-forwarded-for": "198.51.100.1",
          "x-real-ip": "198.51.100.2",
          "cf-connecting-ip": "198.51.100.3",
        },
      });

      await middleware(ctx, async () => {});

      expect(ctx.get<string>("rateLimitKey")).toBe(
        'rl2:[["policy","node-spoofed-headers"],["ip","unknown"]]',
      );
      expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toEqual({
        value: "unknown",
        source: "unknown",
        trusted: false,
        runtime: "node",
      });
    });

    it("should prefer Lambda request context identity over proxy headers", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("lambda-native-client-ip", 10, 60000),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: {
          "x-forwarded-for": "198.51.100.1",
          "x-real-ip": "198.51.100.2",
        },
      });

      await FrameworkContext.run(
        {
          requestId: "lambda-client-ip",
          runtime: {
            platform: "lambda",
            native: {
              event: {
                requestContext: {
                  http: {
                    sourceIp: "203.0.113.11",
                  },
                },
              },
            },
          } as unknown as RuntimeContext,
        },
        async () => {
          await middleware(ctx, async () => {});
        },
      );

      expect(ctx.get<string>("rateLimitKey")).toBe(
        'rl2:[["policy","lambda-native-client-ip"],["ip","203.0.113.11"]]',
      );
      expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
        value: "203.0.113.11",
        source: "runtime.lambda.requestContext.http.sourceIp",
        trusted: true,
        runtime: "lambda",
      });
    });

    it("should prefer cf-connecting-ip over configured proxy headers for Cloudflare Workers", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("cloudflare-client-ip", 10, 60000),
        clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-forwarded-for"],
        }),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: {
          "cf-connecting-ip": "203.0.113.12",
          "x-forwarded-for": "198.51.100.1",
        },
      });
      ctx.set("clientIp", "203.0.113.13");

      await FrameworkContext.run(
        {
          requestId: "cloudflare-client-ip",
          runtime: { platform: "cloudflare-workers" } as RuntimeContext,
        },
        async () => {
          await middleware(ctx, async () => {});
        },
      );

      expect(ctx.get<string>("rateLimitKey")).toBe(
        'rl2:[["policy","cloudflare-client-ip"],["ip","203.0.113.12"]]',
      );
      expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
        value: "203.0.113.12",
        source: "header.cf-connecting-ip",
        trusted: true,
        runtime: "cloudflare-workers",
        header: "cf-connecting-ip",
      });
    });

    it("should use the first configured proxy header that yields a client address", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("trusted-proxy-client-ip", 10, 60000),
        clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-real-ip", "x-forwarded-for"],
        }),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: {
          "x-forwarded-for": "203.0.113.14, 198.51.100.1",
          "x-real-ip": "203.0.113.15",
        },
      });

      await middleware(ctx, async () => {});

      expect(ctx.get<string>("rateLimitKey")).toBe(
        'rl2:[["policy","trusted-proxy-client-ip"],["ip","203.0.113.15"]]',
      );
      expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
        value: "203.0.113.15",
        source: "trusted-proxy-header.x-real-ip",
        trusted: true,
        header: "x-real-ip",
      });
    });

    it.each([
      { trustedProxyHops: 1, appendedByProxies: "198.51.100.7" },
      { trustedProxyHops: 2, appendedByProxies: "198.51.100.7, 192.0.2.10" },
    ])(
      "should keep one quota per client when the client prepends forwarded addresses ($trustedProxyHops hops)",
      async ({ trustedProxyHops, appendedByProxies }) => {
        const recordEvent = vi.fn();
        const middleware = rateLimitHttpMiddleware({
          rateLimiter,
          policy: createSlidingWindowPolicy(`forwarded-hops-${trustedProxyHops}`, 1, 60000),
          clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
            trustedProxyHeaders: ["x-forwarded-for"],
            trustedProxyHops,
          }),
        });
        const clientSupplied = ["203.0.113.1", "not-an-ip", "10.0.0.1, 10.0.0.2"];
        const contexts = clientSupplied.map(
          (prefix) =>
            createRateLimitTestContext({
              requestHeaders: { "x-forwarded-for": `${prefix}, ${appendedByProxies}` },
            }).ctx,
        );
        const outcomes: string[] = [];

        await FrameworkContext.run(
          {
            requestId: `forwarded-hops-${trustedProxyHops}`,
            runtime: { platform: "node" } as RuntimeContext,
            runtimeInspector: { recordEvent },
          },
          async () => {
            for (const ctx of contexts) {
              try {
                await middleware(ctx, async () => {});
                outcomes.push("allowed");
              } catch (error) {
                expect(error).toBeInstanceOf(RateLimitExceededProblem);
                outcomes.push("limited");
              }
            }
          },
        );

        expect(outcomes).toEqual(["allowed", "limited", "limited"]);
        for (const ctx of contexts) {
          expect(ctx.get<string>("rateLimitKey")).toBe(
            `rl2:[["policy","forwarded-hops-${trustedProxyHops}"],["ip","198.51.100.7"]]`,
          );
          expect(ctx.get<string>("clientIp")).toBe("198.51.100.7");
          expect(ctx.get<string>("ip")).toBe("198.51.100.7");
        }
        expect(recordEvent).toHaveBeenCalledTimes(3);
        expect(recordEvent).toHaveBeenCalledWith({
          kind: "rate-limit.client-identity",
          outcome: "succeeded",
          details: {
            runtime: "node",
            source: "trusted-proxy-header.x-forwarded-for",
            trusted: true,
            header: "x-forwarded-for",
            value: "198.51.100.7",
          },
        });
      },
    );

    it.each([
      { forwardedFor: " 2001:DB8::1 ", expected: "2001:db8::1" },
      { forwardedFor: "203.0.113.9,2001:0db8:0000::0001", expected: "2001:db8::1" },
      { forwardedFor: "203.0.113.9 ,  198.51.100.8  ", expected: "198.51.100.8" },
      { forwardedFor: "::ffff:192.0.2.1", expected: "::ffff:c000:201" },
    ])(
      "should normalize the selected forwarded address $forwardedFor",
      async ({ forwardedFor, expected }) => {
        const middleware = rateLimitHttpMiddleware({
          rateLimiter,
          policy: createSlidingWindowPolicy("forwarded-normalized", 10, 60000),
          clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
            trustedProxyHeaders: ["x-forwarded-for"],
          }),
        });
        const { ctx } = createRateLimitTestContext({
          requestHeaders: { "x-forwarded-for": forwardedFor },
        });

        await middleware(ctx, async () => {});

        expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
          value: expected,
          source: "trusted-proxy-header.x-forwarded-for",
        });
      },
    );

    it.each([
      { case: "an empty entry", forwardedFor: "203.0.113.1, , 198.51.100.7", trustedProxyHops: 1 },
      { case: "fewer entries than hops", forwardedFor: "198.51.100.7", trustedProxyHops: 2 },
      {
        case: "a non-address inside the trusted hops",
        forwardedFor: "198.51.100.7, proxy.internal",
        trustedProxyHops: 2,
      },
      { case: "an address with a port", forwardedFor: "198.51.100.7:443", trustedProxyHops: 1 },
    ])(
      "should still limit requests under the fallback identity when x-forwarded-for has $case",
      async ({ forwardedFor, trustedProxyHops }) => {
        const middleware = rateLimitHttpMiddleware({
          rateLimiter,
          policy: createSlidingWindowPolicy("forwarded-untrusted", 1, 60000),
          clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
            trustedProxyHeaders: ["x-forwarded-for"],
            trustedProxyHops,
          }),
        });
        const first = createRateLimitTestContext({
          requestHeaders: { "x-forwarded-for": forwardedFor },
        }).ctx;
        const second = createRateLimitTestContext({
          requestHeaders: { "x-forwarded-for": forwardedFor },
        }).ctx;

        await middleware(first, async () => {});
        await expect(middleware(second, async () => {})).rejects.toBeInstanceOf(
          RateLimitExceededProblem,
        );

        expect(first.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
          value: "unknown",
          source: "unknown",
          trusted: false,
        });
        expect(second.get<string>("rateLimitKey")).toBe(
          'rl2:[["policy","forwarded-untrusted"],["ip","unknown"]]',
        );
      },
    );

    it("should fall through to the next configured header when x-forwarded-for is untrusted", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("forwarded-next-header", 10, 60000),
        clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-forwarded-for", "x-real-ip"],
          trustedProxyHops: 2,
        }),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: {
          "x-forwarded-for": "198.51.100.7",
          "x-real-ip": "203.0.113.15",
        },
      });

      await middleware(ctx, async () => {});

      expect(ctx.get(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY)).toMatchObject({
        value: "203.0.113.15",
        source: "trusted-proxy-header.x-real-ip",
      });
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      "should reject trustedProxyHops %s when the policy is created",
      (trustedProxyHops) => {
        expect(() =>
          createRuntimeAwareRateLimitClientIdentityPolicy({
            trustedProxyHeaders: ["x-forwarded-for"],
            trustedProxyHops,
          }),
        ).toThrowError(RateLimitPolicyProblem);
      },
    );

    it("should record the selected identity source in runtime diagnostics", async () => {
      const recordEvent = vi.fn();
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("client-ip-diagnostics", 10, 60000),
      });
      const { ctx } = createRateLimitTestContext();

      await FrameworkContext.run(
        {
          requestId: "client-ip-diagnostics",
          runtime: { platform: "node" } as RuntimeContext,
          runtimeInspector: { recordEvent },
        },
        async () => {
          await middleware(ctx, async () => {});
        },
      );

      expect(recordEvent).toHaveBeenCalledWith({
        kind: "rate-limit.client-identity",
        outcome: "succeeded",
        details: {
          runtime: "node",
          source: "unknown",
          trusted: false,
          header: undefined,
          value: "unknown",
        },
      });
    });

    it("should skip rate limiting when the skip predicate matches", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict", 1, 60000),
        skip: (ctx) => ctx.req.path === "/ops/health",
      });

      const ctx = {
        req: {
          method: "GET",
          path: "/ops/health",
          headers: { "x-forwarded-for": "127.0.0.1" },
          url: "http://localhost/ops/health",
        },
        res: { status: 200, headers: {} },
        raw: { header: () => {}, json: () => new Response() },
        set: () => {},
        get: () => undefined,
        header: (name: string) => (name === "x-forwarded-for" ? "127.0.0.1" : undefined),
      } as unknown as Parameters<typeof middleware>[0];

      let nextCalls = 0;

      await middleware(ctx, async () => {
        nextCalls += 1;
      });
      await middleware(ctx, async () => {
        nextCalls += 1;
      });

      expect(nextCalls).toBe(2);
    });

    it("should refund successful responses when skipSuccessfulRequests is enabled", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict-success", 1, 60000),
        skipSuccessfulRequests: true,
      });

      let nextCalls = 0;

      for (let i = 0; i < 2; i++) {
        const { ctx } = createRateLimitTestContext();

        await middleware(ctx, async () => {
          ctx.res.status = 204;
          nextCalls += 1;
        });
      }

      expect(nextCalls).toBe(2);
    });

    it("should refund the original successful response when completions are out of order", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict-out-of-order", 2, 60000),
        skipSuccessfulRequests: true,
      });
      const { ctx: firstCtx } = createRateLimitTestContext();
      let releaseFirst: () => void = () => {};
      const firstPending = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const firstRequest = middleware(firstCtx, async () => {
        await firstPending;
        firstCtx.res.status = 200;
      });

      vi.advanceTimersByTime(1000);
      const { ctx: secondCtx } = createRateLimitTestContext({ status: 500 });
      await middleware(secondCtx, async () => {
        secondCtx.res.status = 500;
      });

      releaseFirst();
      await firstRequest;

      vi.advanceTimersByTime(1000);
      const { ctx: thirdCtx, headers: thirdHeaders } = createRateLimitTestContext({ status: 500 });
      await middleware(thirdCtx, async () => {
        thirdCtx.res.status = 500;
      });

      expect(thirdHeaders.get("X-RateLimit-Reset")).toBe(
        String(Math.ceil((Date.UTC(2026, 0, 1, 0, 0, 1) + 60000) / 1000)),
      );

      vi.useRealTimers();
    });

    it("should refund failed responses when skipFailedRequests is enabled", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict-failure", 1, 60000),
        skipFailedRequests: true,
      });

      let nextCalls = 0;

      for (let i = 0; i < 2; i++) {
        const { ctx } = createRateLimitTestContext({ status: 500 });

        await middleware(ctx, async () => {
          ctx.res.status = 500;
          nextCalls += 1;
        });
      }

      expect(nextCalls).toBe(2);
    });

    it("should refund thrown failed responses when skipFailedRequests is enabled", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict-thrown-failure", 1, 60000),
        skipFailedRequests: true,
      });

      let nextCalls = 0;

      for (let i = 0; i < 2; i++) {
        const { ctx } = createRateLimitTestContext();

        await expect(
          middleware(ctx, async () => {
            nextCalls += 1;
            throw new Error("handler failed");
          }),
        ).rejects.toThrow("handler failed");
      }

      expect(nextCalls).toBe(2);
    });

    it.each([
      ["direct", 201],
      ["direct", 503],
      ["factory", 201],
      ["factory", 503],
    ] as const)(
      "should preserve a %s response with status %i when refund fails",
      async (path, status) => {
        const store = new SlidingWindowInMemoryStore();
        let rejectRefund: (error: Error) => void = () => {};
        let refundStarted: () => void = () => {};
        const started = new Promise<void>((resolve) => {
          refundStarted = resolve;
        });
        const pending = new Promise<never>((_resolve, reject) => {
          rejectRefund = reject;
        });
        const refund = vi.spyOn(store, "refund").mockImplementation(() => {
          refundStarted();
          return pending;
        });
        const limiter = new RateLimiter(store, new RateLimitKeyBuilder(["ip"]));
        const policy = createSlidingWindowPolicy("refund-outage", 1, 60_000);
        const options = {
          rateLimiter: limiter,
          skipSuccessfulRequests: true,
          skipFailedRequests: true,
        };
        const middleware =
          path === "factory"
            ? createRateLimitMiddlewareFactory({ ...options, defaultPolicy: policy })()
            : rateLimitHttpMiddleware({ ...options, policy });
        const { ctx, headers } = createRateLimitTestContext();
        const body = { receipt: "committed-order-17" };
        const response = new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
        const next = vi.fn(async () => {
          ctx.res.status = status;
          ctx.raw.res = response;
        });
        const recordEvent = vi.fn();
        const request = FrameworkContext.run(
          { requestId: "refund-outage", runtimeInspector: { recordEvent } },
          () => middleware(ctx, next),
        );
        // Attach the assertion before releasing the rejection, including on the pre-fix implementation.
        const completion = expect(request).resolves.toBeUndefined();
        await started;
        expect(ctx.raw.res).toBe(response);
        rejectRefund(new Error("refund store offline"));
        await completion;

        expect(next).toHaveBeenCalledOnce();
        expect(refund).toHaveBeenCalledOnce();
        expect(ctx.res.status).toBe(status);
        expect(ctx.raw.res).toBe(response);
        expect(ctx.raw.res.status).toBe(status);
        expect(await ctx.raw.res.json()).toEqual(body);
        expect(headers.get("X-RateLimit-Remaining")).toBe("0");
        expect(recordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "rate-limit.refund-failed",
            outcome: "failed",
            details: {
              policy: "refund-outage",
              phase: "refund",
              error: { name: "Error", message: "refund store offline" },
            },
          }),
        );
        const { ctx: retry } = createRateLimitTestContext();
        await expect(middleware(retry, next)).rejects.toBeInstanceOf(RateLimitExceededProblem);
        expect(next).toHaveBeenCalledOnce();
      },
    );

    it.each(["direct", "factory"] as const)(
      "should preserve a thrown handler error through %s when refund fails",
      async (path) => {
        const store = new SlidingWindowInMemoryStore();
        vi.spyOn(store, "refund").mockRejectedValue(new Error("refund store offline"));
        const limiter = new RateLimiter(store, new RateLimitKeyBuilder(["ip"]));
        const policy = createSlidingWindowPolicy("handler-and-refund-failure", 1, 60_000);
        const options = { rateLimiter: limiter, skipFailedRequests: true };
        const middleware =
          path === "factory"
            ? createRateLimitMiddlewareFactory({ ...options, defaultPolicy: policy })()
            : rateLimitHttpMiddleware({ ...options, policy });
        const { ctx } = createRateLimitTestContext();
        const handlerError = new Error("original handler failure");
        const next = vi.fn(async () => {
          throw handlerError;
        });
        const recordEvent = vi.fn();
        await expect(
          FrameworkContext.run(
            { requestId: "handler-and-refund-failure", runtimeInspector: { recordEvent } },
            () => middleware(ctx, next),
          ),
        ).rejects.toBe(handlerError);
        expect(next).toHaveBeenCalledOnce();
        expect(recordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "rate-limit.refund-failed",
            outcome: "failed",
            details: expect.objectContaining({
              policy: policy.name,
              phase: "refund",
              error: { name: "Error", message: "refund store offline" },
            }),
          }),
        );
      },
    );

    it.each(["skipSuccessfulRequests", "skipFailedRequests"] as const)(
      "should reject missing refund receipts before running a handler with %s",
      async (option) => {
        const store = new SlidingWindowInMemoryStore();
        vi.spyOn(store, "check").mockResolvedValue({
          success: true,
          limit: 1,
          remaining: 0,
          resetAtMs: Date.now() + 60_000,
        });
        const middleware = rateLimitHttpMiddleware({
          rateLimiter: new RateLimiter(store, new RateLimitKeyBuilder(["ip"])),
          policy: createSlidingWindowPolicy("no-refund-receipt", 1, 60_000),
          [option]: true,
        });
        const { ctx } = createRateLimitTestContext();
        const next = vi.fn(async () => {});
        await expect(middleware(ctx, next)).rejects.toBeInstanceOf(
          RateLimitRefundUnsupportedProblem,
        );
        expect(next).not.toHaveBeenCalled();
      },
    );

    it("should keep rate limit headers for outcomes that remain counted", async () => {
      const middleware = rateLimitHttpMiddleware({
        rateLimiter,
        policy: createSlidingWindowPolicy("strict-counted", 1, 60000),
        skipSuccessfulRequests: true,
      });
      const { ctx, headers } = createRateLimitTestContext({ status: 500 });

      await middleware(ctx, async () => {
        ctx.res.status = 500;
      });

      expect(headers.get("X-RateLimit-Limit")).toBe("1");
      expect(headers.get("X-RateLimit-Remaining")).toBe("0");
    });

    it("should apply outcome refunds through the rate limit middleware factory", async () => {
      const factory = createRateLimitMiddlewareFactory({
        rateLimiter,
        defaultPolicy: createSlidingWindowPolicy("factory-strict", 1, 60000),
        skipSuccessfulRequests: true,
      });
      const middleware = factory();
      let nextCalls = 0;

      for (let i = 0; i < 2; i++) {
        const { ctx } = createRateLimitTestContext();

        await middleware(ctx, async () => {
          ctx.res.status = 200;
          nextCalls += 1;
        });
      }

      expect(nextCalls).toBe(2);
    });

    it("should pass the degraded-store policy through the middleware factory", async () => {
      const rejectingStore = {
        check: vi.fn().mockRejectedValue(new Error("store unavailable")),
      } as unknown as RateLimitStore;
      const factory = createRateLimitMiddlewareFactory({
        rateLimiter: new RateLimiter(rejectingStore, () => "factory:degraded", {
          failOpen: false,
        }),
        defaultPolicy: createSlidingWindowPolicy("factory-degraded", 10, 60_000),
        failOpen: true,
      });
      const { ctx } = createRateLimitTestContext();
      const next = vi.fn().mockResolvedValue(undefined);

      await factory()(ctx, next);

      expect(next).toHaveBeenCalledOnce();
      expect(ctx.get<RateLimitResult>("rateLimitResult")).toMatchObject({
        success: true,
        degraded: true,
      });
    });

    it("should pass the client identity policy through the middleware factory", async () => {
      const factory = createRateLimitMiddlewareFactory({
        rateLimiter,
        defaultPolicy: createSlidingWindowPolicy("factory-client-identity", 10, 60000),
        clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-forwarded-for"],
        }),
      });
      const { ctx } = createRateLimitTestContext({
        requestHeaders: { "x-forwarded-for": "203.0.113.16, 198.51.100.1" },
      });

      await factory()(ctx, async () => {});

      expect(ctx.get<string>("rateLimitKey")).toBe(
        'rl2:[["policy","factory-client-identity"],["ip","198.51.100.1"]]',
      );
    });
  });

  describe("integration with CrocoApp", () => {
    it("should isolate default Node quotas by socket peer address", async () => {
      const handler = createNodeRateLimitApp().nodeHandler();
      const request = () => new Request("http://localhost/limited/resource");

      const firstClient = await handler(request(), nodeEnv("198.51.100.1"));
      const secondClient = await handler(request(), nodeEnv("198.51.100.2"));
      const firstClientAgain = await handler(request(), nodeEnv("198.51.100.1"));

      expect(firstClient.status).toBe(200);
      expect(secondClient.status).toBe(200);
      expect(firstClientAgain.status).toBe(429);
    });

    it("should identify a real Node listener by its socket peer address and source", async () => {
      const server = serve({
        fetch: createNodeRateLimitApp().nodeHandler(),
        hostname: "127.0.0.1",
        port: 0,
      });

      try {
        if (!server.listening) {
          await once(server, "listening");
        }

        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/limited/resource`);

        expect(response.status).toBe(200);
        expect(response.headers.get("x-client-identity")).toBe("127.0.0.1");
        expect(response.headers.get("x-client-identity-source")).toBe(
          "runtime.node.socket.remoteAddress",
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("should prefer a configured trusted proxy header over the Node socket peer", async () => {
      const handler = createNodeRateLimitApp(
        createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-forwarded-for"],
        }),
      ).nodeHandler();
      const response = await handler(
        new Request("http://localhost/limited/resource", {
          headers: { "x-forwarded-for": "203.0.113.5, 198.51.100.3" },
        }),
        nodeEnv("192.0.2.4"),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("x-client-identity")).toBe("198.51.100.3");
      expect(response.headers.get("x-client-identity-source")).toBe(
        "trusted-proxy-header.x-forwarded-for",
      );
    });

    it("should fall back to the Node socket peer when x-forwarded-for has fewer entries than hops", async () => {
      const handler = createNodeRateLimitApp(
        createRuntimeAwareRateLimitClientIdentityPolicy({
          trustedProxyHeaders: ["x-forwarded-for"],
          trustedProxyHops: 2,
        }),
      ).nodeHandler();
      const request = (forwardedFor: string) =>
        new Request("http://localhost/limited/resource", {
          headers: { "x-forwarded-for": forwardedFor },
        });

      const first = await handler(request("203.0.113.5"), nodeEnv("192.0.2.4"));
      const second = await handler(request("203.0.113.6"), nodeEnv("192.0.2.4"));

      expect(first.status).toBe(200);
      expect(first.headers.get("x-client-identity")).toBe("192.0.2.4");
      expect(first.headers.get("x-client-identity-source")).toBe(
        "runtime.node.socket.remoteAddress",
      );
      expect(second.status).toBe(429);
    });

    it("should apply rate limiting to all requests", async () => {
      const app = createApp({
        controllers: [],
        middlewares: [
          rateLimitHttpMiddleware({
            rateLimiter,
            policy: createSlidingWindowPolicy("api", 5, 60000),
          }),
        ],
        securityValidation: "off",
      });

      const response = await app.fetch(
        new Request("http://localhost/test", {
          headers: { "x-forwarded-for": "127.0.0.1" },
        }),
      );

      expect(response.status).toBe(404);
    });

    it("should include recovery headers on 429 Problem responses", async () => {
      const app = createApp({
        controllers: [RateLimitedController],
        middlewares: [
          rateLimitHttpMiddleware({
            rateLimiter,
            policy: createSlidingWindowPolicy("api", 1, 60000),
            addHeaders: true,
          }),
        ],
        securityValidation: "off",
      });
      const request = () =>
        new Request("http://localhost/limited/resource", {
          headers: { "x-forwarded-for": "127.0.0.1" },
        });

      const allowed = await app.fetch(request());
      const rejected = await app.fetch(request());

      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("X-RateLimit-Limit")).toBe("1");
      expect(allowed.headers.get("X-RateLimit-Remaining")).toBe("0");
      expect(allowed.headers.get("Retry-After")).toBeNull();

      expect(rejected.status).toBe(429);
      expect(rejected.headers.get("Retry-After")).not.toBeNull();
      expect(rejected.headers.get("X-RateLimit-Limit")).toBe("1");
      expect(rejected.headers.get("X-RateLimit-Remaining")).toBe("0");
      expect(rejected.headers.get("X-RateLimit-Reset")).not.toBeNull();

      const body = await rejected.json();
      expect(body).toMatchObject({
        code: "RATE_LIMIT_EXCEEDED",
        status: 429,
      });
    });

    it("should suppress 429 recovery headers when addHeaders is false", async () => {
      const app = createApp({
        controllers: [RateLimitedController],
        middlewares: [
          rateLimitHttpMiddleware({
            rateLimiter,
            policy: createSlidingWindowPolicy("api", 1, 60000),
            addHeaders: false,
          }),
        ],
        securityValidation: "off",
      });
      const request = () =>
        new Request("http://localhost/limited/resource", {
          headers: { "x-forwarded-for": "127.0.0.1" },
        });

      await app.fetch(request());
      const rejected = await app.fetch(request());

      expect(rejected.status).toBe(429);
      expect(rejected.headers.get("Retry-After")).toBeNull();
      expect(rejected.headers.get("X-RateLimit-Limit")).toBeNull();
      expect(rejected.headers.get("X-RateLimit-Remaining")).toBeNull();
      expect(rejected.headers.get("X-RateLimit-Reset")).toBeNull();
    });
  });
});
