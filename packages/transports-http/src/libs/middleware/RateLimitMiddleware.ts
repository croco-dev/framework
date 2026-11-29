import {
  Context as FrameworkContext,
  recordRuntimeInspectionEvent,
} from "@croco/framework-context";
import type {
  CreateMiddlewareOptions,
  HttpContext,
  RateLimitClientIdentityMetadata,
  RateLimiter,
  RateLimitHeaders,
  RateLimitPolicy,
  RateLimitResult,
} from "@croco/ratelimit-core";
import {
  createRateLimitMiddleware,
  RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY,
  RateLimitPolicyProblem,
  RateLimitRefundUnsupportedProblem,
} from "@croco/ratelimit-core";
import type { CrocoHttpContext, MiddlewareFunction } from "../types";
import { markSecurityMiddleware } from "./SecurityMiddlewareMarker";

export type RateLimitSkipPredicate = (ctx: CrocoHttpContext) => boolean | Promise<boolean>;

const RATE_LIMIT_STORE_DIAGNOSTIC_CONTEXT_KEY = "rateLimitStoreDiagnosticRecorded";

export type TrustedRateLimitProxyHeader = "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";

export type RateLimitClientIdentityPolicy = (
  ctx: CrocoHttpContext,
) => RateLimitClientIdentityMetadata;

export type RateLimitHttpOptions = CreateMiddlewareOptions & {
  clientIdentity?: RateLimitClientIdentityPolicy;
  skipSuccessfulRequests?: boolean;
  skipFailedRequests?: boolean;
  skip?: RateLimitSkipPredicate;
};

export interface CrocoHttpContextAdapter extends HttpContext {
  readonly req: {
    method: string;
    path: string;
    headers: Record<string, string>;
  };
  set<T>(key: string, value: T): void;
  get<T>(key: string): T | undefined;
}

function createContextAdapter(ctx: CrocoHttpContextAdapter): HttpContext {
  return {
    req: ctx.req,
    set: ctx.set.bind(ctx),
    get: ctx.get.bind(ctx),
  };
}

function applyRateLimitHeaders(ctx: CrocoHttpContext): void {
  const headers = ctx.get<RateLimitHeaders>("rateLimitHeaders");
  if (!headers) {
    return;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      ctx.raw.header(key, value);
      ctx.res.headers[key] = value;
    }
  }
}

/**
 * `@croco/ratelimit-core` 미들웨어를 Croco HTTP 컨텍스트에 맞게 연결합니다.
 */
export function rateLimitHttpMiddleware(options: RateLimitHttpOptions): MiddlewareFunction {
  const {
    clientIdentity = createRuntimeAwareRateLimitClientIdentityPolicy(),
    skipSuccessfulRequests,
    skipFailedRequests,
    skip,
    ...createOptions
  } = options;
  const baseMiddleware = createRateLimitMiddleware(createOptions);

  const middleware: MiddlewareFunction = async (ctx, next): Promise<void> => {
    if (skip && (await skip(ctx))) {
      await next();
      return;
    }

    const clientIdentityMetadata = clientIdentity(ctx);
    ctx.set(RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY, clientIdentityMetadata);
    ctx.set("clientIp", clientIdentityMetadata.value);
    ctx.set("ip", clientIdentityMetadata.value);
    recordRuntimeInspectionEvent(FrameworkContext.get()?.runtimeInspector, {
      kind: "rate-limit.client-identity",
      outcome: "succeeded",
      details: {
        runtime:
          clientIdentityMetadata.runtime ??
          FrameworkContext.getRuntimeContext()?.platform ??
          "node",
        source: clientIdentityMetadata.source,
        trusted: clientIdentityMetadata.trusted,
        header: clientIdentityMetadata.header,
        value: clientIdentityMetadata.value,
      },
    });

    const adapter = createContextAdapter(ctx as CrocoHttpContextAdapter);
    const wrappedNext = async (): Promise<void> => {
      recordStoreUnavailable(ctx, createOptions.policy);
      if (skipSuccessfulRequests || skipFailedRequests) {
        const result = ctx.get<RateLimitResult>("rateLimitResult");
        if (
          result?.success &&
          !result.degraded &&
          (!ctx.get<string>("rateLimitKey") || !result.refundReceipt)
        ) {
          throw new RateLimitRefundUnsupportedProblem();
        }
      }

      try {
        await next();
      } catch (error) {
        if (skipFailedRequests) {
          await refundRateLimit(ctx, createOptions.rateLimiter, createOptions.policy);
        }
        throw error;
      }

      const status = ctx.res.status;
      const isSuccess = status >= 200 && status < 300;

      if (skipSuccessfulRequests && isSuccess) {
        await refundRateLimit(ctx, createOptions.rateLimiter, createOptions.policy);
        return;
      }

      if (skipFailedRequests && !isSuccess) {
        await refundRateLimit(ctx, createOptions.rateLimiter, createOptions.policy);
        return;
      }

      applyRateLimitHeaders(ctx);
    };

    try {
      await baseMiddleware(adapter, wrappedNext);
    } catch (error) {
      recordStoreUnavailable(ctx, createOptions.policy);
      applyRateLimitHeaders(ctx);
      throw error;
    }
  };

  return markSecurityMiddleware(middleware, "rateLimitHttpMiddleware");
}

function recordStoreUnavailable(ctx: CrocoHttpContext, policy: RateLimitPolicy): void {
  const result = ctx.get<RateLimitResult>("rateLimitResult");
  if (!result?.degraded || ctx.get<boolean>(RATE_LIMIT_STORE_DIAGNOSTIC_CONTEXT_KEY)) {
    return;
  }

  ctx.set(RATE_LIMIT_STORE_DIAGNOSTIC_CONTEXT_KEY, true);

  recordRuntimeInspectionEvent(FrameworkContext.get()?.runtimeInspector, {
    kind: "rate-limit.store-unavailable",
    outcome: "failed",
    details: {
      policy: policy.name,
      action: result.success ? "allowed" : "rejected",
    },
  });
}

async function refundRateLimit(
  ctx: CrocoHttpContext,
  rateLimiter: RateLimiter,
  policy: RateLimitPolicy,
): Promise<void> {
  const result = ctx.get<RateLimitResult>("rateLimitResult");
  if (!result?.success || result.degraded) {
    return;
  }

  const key = ctx.get<string>("rateLimitKey");
  const receipt = result.refundReceipt;
  if (!key || !receipt) {
    throw new RateLimitRefundUnsupportedProblem();
  }

  try {
    await rateLimiter.refundWithKey(key, policy, receipt);
  } catch (error) {
    recordRuntimeInspectionEvent(FrameworkContext.get()?.runtimeInspector, {
      kind: "rate-limit.refund-failed",
      outcome: "failed",
      details: {
        policy: policy.name,
        phase: "refund",
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: "Error", message: String(error) },
      },
    });
    // The charge may remain after a store failure; keep the admission headers conservative.
    applyRateLimitHeaders(ctx);
  }
}

export type RateLimitMiddlewareFactoryOptions = {
  rateLimiter: RateLimiter;
  defaultPolicy: RateLimitPolicy;
  clientIdentity?: RateLimitClientIdentityPolicy;
  skipSuccessfulRequests?: boolean;
  skipFailedRequests?: boolean;
  skip?: RateLimitSkipPredicate;
  failOpen?: boolean;
};

/**
 * 기본 정책을 캡슐화한 레이트 리밋 미들웨어 팩토리를 생성합니다.
 */
export function createRateLimitMiddlewareFactory(options: RateLimitMiddlewareFactoryOptions) {
  const {
    rateLimiter,
    defaultPolicy,
    clientIdentity,
    skipSuccessfulRequests,
    skipFailedRequests,
    skip,
    failOpen,
  } = options;

  return (policyOverride?: RateLimitPolicy): MiddlewareFunction => {
    return rateLimitHttpMiddleware({
      rateLimiter,
      policy: policyOverride ?? defaultPolicy,
      ...(clientIdentity ? { clientIdentity } : {}),
      ...(skipSuccessfulRequests !== undefined ? { skipSuccessfulRequests } : {}),
      ...(skipFailedRequests !== undefined ? { skipFailedRequests } : {}),
      ...(skip ? { skip } : {}),
      ...(failOpen !== undefined ? { failOpen } : {}),
    });
  };
}

export function createRuntimeAwareRateLimitClientIdentityPolicy(
  options: {
    trustedProxyHeaders?: readonly TrustedRateLimitProxyHeader[];
    /**
     * Number of trusted proxies that append to `x-forwarded-for`. The client address is the entry this many
     * positions from the right; entries further left are client-supplied and ignored. Defaults to `1`
     * (a single load balancer or reverse proxy). Use `2` behind a CDN in front of a load balancer.
     */
    trustedProxyHops?: number;
  } = {},
): RateLimitClientIdentityPolicy {
  const trustedProxyHeaders = options.trustedProxyHeaders ?? [];
  const trustedProxyHops = options.trustedProxyHops ?? 1;
  if (!Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 1) {
    throw new RateLimitPolicyProblem(
      "trustedProxyHops",
      trustedProxyHops,
      "must be a positive safe integer",
    );
  }

  return (ctx) => {
    const runtime = FrameworkContext.getRuntimeContext();
    const runtimeName = runtime?.platform ?? "node";

    if (runtime?.platform === "lambda") {
      const sourceIp = getLambdaSourceIp(runtime.native);
      if (sourceIp) {
        return createClientIdentity(
          sourceIp,
          "runtime.lambda.requestContext.http.sourceIp",
          true,
          runtimeName,
        );
      }
    }

    if (runtime?.platform === "cloudflare-workers") {
      const sourceIp = readHeader(ctx, "cf-connecting-ip");
      if (sourceIp) {
        return createClientIdentity(
          sourceIp,
          "header.cf-connecting-ip",
          true,
          runtimeName,
          "cf-connecting-ip",
        );
      }
    }

    for (const header of trustedProxyHeaders) {
      const sourceIp = readTrustedProxyHeader(ctx, header, trustedProxyHops);
      if (sourceIp) {
        return createClientIdentity(
          sourceIp,
          `trusted-proxy-header.${header}`,
          true,
          runtimeName,
          header,
        );
      }
    }

    const metadata = ctx.get<RateLimitClientIdentityMetadata>(
      RATE_LIMIT_CLIENT_IDENTITY_CONTEXT_KEY,
    );
    if (metadata && normalizeClientIdentity(metadata.value)) {
      return {
        ...metadata,
        runtime: metadata.runtime ?? runtimeName,
      };
    }

    const clientIp = normalizeClientIdentity(ctx.get<string>("clientIp"));
    if (clientIp) {
      return createClientIdentity(clientIp, "context.clientIp", true, runtimeName);
    }

    const ip = normalizeClientIdentity(ctx.get<string>("ip"));
    if (ip) {
      return createClientIdentity(ip, "context.ip", true, runtimeName);
    }

    if (runtimeName === "node") {
      const remoteAddress = getNodeSocketRemoteAddress(ctx);
      if (remoteAddress) {
        return createClientIdentity(
          remoteAddress,
          "runtime.node.socket.remoteAddress",
          true,
          runtimeName,
        );
      }
    }

    return createClientIdentity("unknown", "unknown", false, runtimeName);
  };
}

function createClientIdentity(
  value: string,
  source: string,
  trusted: boolean,
  runtime: string,
  header?: TrustedRateLimitProxyHeader,
): RateLimitClientIdentityMetadata {
  return {
    value,
    source,
    trusted,
    runtime,
    ...(header ? { header } : {}),
  };
}

function getLambdaSourceIp(native: Record<string, unknown> | undefined): string | undefined {
  const event = asRecord(native?.["event"]);
  const requestContext = asRecord(event?.["requestContext"]);
  const http = asRecord(requestContext?.["http"]);
  const sourceIp = http?.["sourceIp"];
  return typeof sourceIp === "string" ? normalizeClientIdentity(sourceIp) : undefined;
}

function getNodeSocketRemoteAddress(ctx: CrocoHttpContext): string | undefined {
  const env = asRecord(ctx.raw.env);
  const incoming = asRecord(env?.["incoming"]);
  const socket = asRecord(incoming?.["socket"]);
  const remoteAddress = socket?.["remoteAddress"];
  return typeof remoteAddress === "string" ? normalizeClientIdentity(remoteAddress) : undefined;
}

function readTrustedProxyHeader(
  ctx: CrocoHttpContext,
  header: TrustedRateLimitProxyHeader,
  trustedProxyHops: number,
): string | undefined {
  const value = readHeader(ctx, header);
  if (!value || header !== "x-forwarded-for") {
    return value;
  }

  return resolveForwardedIp(value, trustedProxyHops);
}

// Proxies append the peer they received the request from, so only the rightmost `trustedProxyHops`
// entries were written by trusted infrastructure. Any malformed entry or a chain shorter than the hop
// count means the header cannot be trusted at all.
function resolveForwardedIp(forwardedFor: string, trustedProxyHops: number): string | undefined {
  const forwardedAddresses = forwardedFor.split(",").map((candidate) => candidate.trim());
  if (forwardedAddresses.some((candidate) => candidate.length === 0)) {
    return undefined;
  }

  const selectedIndex = forwardedAddresses.length - trustedProxyHops;
  if (selectedIndex < 0) {
    return undefined;
  }

  const trustedBoundary = forwardedAddresses.slice(selectedIndex).map(normalizeIpAddress);
  if (trustedBoundary.some((candidate) => candidate === undefined)) {
    return undefined;
  }

  return trustedBoundary[0];
}

function normalizeIpAddress(value: string): string | undefined {
  const candidate = value.trim();
  if (!candidate) {
    return undefined;
  }

  if (!candidate.includes(":")) {
    const octets = candidate.split(".");
    if (octets.length !== 4) {
      return undefined;
    }

    const isValidIpv4 = octets.every(
      (octet) => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255,
    );
    return isValidIpv4 ? candidate : undefined;
  }

  if (!/^[0-9a-fA-F:.]+$/.test(candidate)) {
    return undefined;
  }

  try {
    const hostname = new URL(`http://[${candidate}]/`).hostname;
    return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : undefined;
  } catch {
    return undefined;
  }
}

function readHeader(
  ctx: CrocoHttpContext,
  header: TrustedRateLimitProxyHeader,
): string | undefined {
  return normalizeClientIdentity(ctx.req.headers[header]);
}

function normalizeClientIdentity(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type { CreateMiddlewareOptions, HttpContext } from "@croco/ratelimit-core";
export { createRateLimitMiddleware, type RateLimitHeaders } from "@croco/ratelimit-core";
