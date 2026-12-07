import {
  RateLimiter,
  createFixedWindowPolicy,
  createSlidingWindowPolicy,
  createTokenBucketPolicy,
  type RateLimitPolicy,
} from "@croco/ratelimit-core";
import { createUpstashRedisRateLimitConformanceSuite } from "@croco/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UpstashFixedWindowStore,
  UpstashSlidingWindowStore,
  UpstashTokenBucketStore,
} from "../libs/UpstashRateLimitStore";
import { tokenBucketLua } from "../libs/lua/token-bucket";
import { tokenBucketRefillLua } from "../libs/lua/token-bucket-refill";
import { tokenBucketRefundLua } from "../libs/lua/token-bucket-refund";

type ConformanceScenario = "allow" | "deny" | "retryable-upstream" | "terminal-upstream";
const UPSTASH_REDIS_LIVE_ENV = [
  "CROCO_LIVE_UPSTASH_REDIS",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
] as const;
const SECRET_SAMPLE = "super-secret-token";
const SECRET_RICH_ERROR_MESSAGE = `Authorization: Bearer ${SECRET_SAMPLE}; "token":"${SECRET_SAMPLE}"; https://example.upstash.io?token=${SECRET_SAMPLE}; Cookie: session=${SECRET_SAMPLE}`;

function createMockRedis(): {
  eval: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  keys: ReturnType<typeof vi.fn>;
  expire: ReturnType<typeof vi.fn>;
  incrbyfloat: ReturnType<typeof vi.fn>;
} {
  return {
    eval: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    keys: vi.fn(),
    expire: vi.fn(),
    incrbyfloat: vi.fn(),
  };
}

it.each([
  {
    Store: UpstashFixedWindowStore,
    policy: createSlidingWindowPolicy("sliding", 2, 1_000),
    storeType: "fixed window",
  },
  {
    Store: UpstashSlidingWindowStore,
    policy: createTokenBucketPolicy("bucket", 2, 1, 1_000),
    storeType: "sliding window",
  },
  {
    Store: UpstashTokenBucketStore,
    policy: { name: "legacy", limit: 2, windowMs: 1_000 },
    storeType: "token bucket",
  },
])(
  "rejects an incompatible policy for the $storeType store before Redis access",
  async ({ Store, policy, storeType }) => {
    const redis = createMockRedis();
    const store = new Store({ redis: redis as never });
    const limiter = new RateLimiter(store, () => "key", { failOpen: true });
    const mismatch = {
      code: "ratelimit-upstash/invalid-policy",
      status: 500,
      extensions: { retryable: false, storeType },
    };

    await expect(store.check("key", policy)).rejects.toMatchObject(mismatch);
    await expect(limiter.checkWithKey("key", policy)).rejects.toMatchObject(mismatch);
    expect(redis.eval).not.toHaveBeenCalled();
  },
);

describe.each([
  {
    name: "fixed",
    Store: UpstashFixedWindowStore,
    policy: createFixedWindowPolicy("mixed", 3, 60_000),
  },
  {
    name: "sliding",
    Store: UpstashSlidingWindowStore,
    policy: createSlidingWindowPolicy("mixed", 3, 60_000),
  },
  {
    name: "token-bucket",
    Store: UpstashTokenBucketStore,
    policy: createTokenBucketPolicy("mixed", 3, 1, 60_000),
  },
])("$name mixed counter/admission Redis fixture", ({ Store, policy }) => {
  it("keeps mixed counter values independent from admission, refunds and counter expiration", async () => {
    const redis = createMockRedis();
    const values = new Map<string, number>();
    redis.incrbyfloat.mockImplementation((key: string, amount: number) => {
      const next = (values.get(key) ?? 0) + amount;
      values.set(key, next);
      return next;
    });
    redis.get.mockImplementation((key: string) => values.get(key) ?? null);
    redis.del.mockImplementation((key: string) => Number(values.delete(key)));
    redis.expire.mockImplementation((key: string, ttl: number) => {
      if (ttl <= 0) values.delete(key);
      return 1;
    });
    // Admission/refund responses are protocol fixtures, not execution of Redis Lua.
    redis.eval
      .mockResolvedValueOnce([1, 1, 2, "60000"])
      .mockResolvedValueOnce([1, 2, 1, "60000"])
      .mockResolvedValueOnce([1, 1, 2, "60000"])
      .mockResolvedValueOnce([1, 0, 3, "60000"])
      .mockResolvedValueOnce([1, 1, 2, "60000"]);
    const prefix = "mixed-fixture";
    const key = "user:mixed";
    const store = new Store({ redis: redis as never, prefix, now: () => 60_000 });

    expect(await store.increment(key, 5)).toBe(5);
    const first = await store.check(key, policy);
    expect(first).toMatchObject({ success: true, remaining: 2 });
    expect(await store.getCount(key)).toBe(5);
    expect(await store.increment(key, 5)).toBe(10);
    const second = await store.check(key, policy);
    expect(second).toMatchObject({ success: true, remaining: 1 });
    expect(await store.getCount(key)).toBe(10);
    expect((await store.refund(key, policy, first.refundReceipt)).refunded).toBe(true);
    expect(await store.getCount(key)).toBe(10);
    expect((await store.refund(key, policy, second.refundReceipt)).refunded).toBe(true);
    expect(await store.getCount(key)).toBe(10);
    await store.expire(key, 0);
    expect(await store.getCount(key)).toBe(0);
    expect((await store.check(key, policy)).remaining).toBe(2);

    const counterKey = `${prefix}:${key}:increment`;
    expect(redis.incrbyfloat.mock.calls).toEqual([
      [counterKey, 5],
      [counterKey, 5],
    ]);
    expect(redis.get.mock.calls.every(([readKey]) => readKey === counterKey)).toBe(true);
    expect(redis.expire).toHaveBeenCalledWith(counterKey, 0);
    for (const [, keys] of redis.eval.mock.calls) expect(keys).not.toContain(counterKey);
    await store.increment(key, 4);
    await store.reset(key);
    expect(await store.getCount(key)).toBe(0);
  });
});

function redisClusterSlot(key: string): number {
  const open = key.indexOf("{");
  const close = key.indexOf("}", open + 1);
  const hashKey = open >= 0 && close > open + 1 ? key.slice(open + 1, close) : key;
  let crc = 0;
  for (const byte of new TextEncoder().encode(hashKey)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc % 16384;
}

describe("Redis Cluster key routing", () => {
  it("should match Redis CRC16 and first-brace-pair semantics", () => {
    expect(redisClusterSlot("123456789")).toBe(12739);
    expect(redisClusterSlot("foo{bar}{zap}")).toBe(redisClusterSlot("bar"));
    expect(redisClusterSlot("foo{{bar}}zap")).toBe(redisClusterSlot("{bar"));
    expect(redisClusterSlot("foo{}{bar}")).toBe(8363);
  });

  describe.each([
    {
      algorithm: "fixed",
      Store: UpstashFixedWindowStore,
      defaultPrefix: "ratelimit:fixed",
      policy: createFixedWindowPolicy("cluster", 10, 60_000),
    },
    {
      algorithm: "token-bucket",
      Store: UpstashTokenBucketStore,
      defaultPrefix: "ratelimit:bucket",
      policy: createTokenBucketPolicy("cluster", 10, 1, 1_000),
    },
  ])("$algorithm", ({ Store, defaultPrefix, policy }) => {
    it.each([
      { prefix: undefined, key: "client-1" },
      { prefix: "custom", key: "client-1" },
      { prefix: "", key: "" },
      { prefix: "}", key: "client-1" },
      { prefix: "{}", key: "client-1" },
      { prefix: "tenant:{region}", key: "client:{one}" },
      { prefix: "{", key: "}" },
      { prefix: "한글", key: "사용자:🚀" },
    ])(
      "should colocate check/refund keys and reset them for $prefix/$key",
      async ({ prefix, key }) => {
        const redis = createMockRedis();
        redis.eval.mockImplementation((_script: string, keys: string[]) => {
          expect(keys).toHaveLength(2);
          expect(new Set(keys.map(redisClusterSlot)).size).toBe(1);
          expect(keys[0]).toMatch(/^\{[^{}]+\}$/);
          expect(keys[1]).toBe(`${keys[0]}:receipts`);
          return [1, 1, 9, String(Date.now())];
        });
        const store = new Store({ redis: redis as never, prefix });

        const check = await store.check(key, policy);
        const refund = await store.refund(key, policy, check.refundReceipt);
        await store.reset(key);

        expect(check.success).toBe(true);
        expect(refund.refunded).toBe(true);
        const checkKeys = redis.eval.mock.calls[0]?.[1] as string[];
        expect(redis.eval.mock.calls[1]?.[1]).toEqual(checkKeys);
        expect(redis.del.mock.calls).toEqual([
          [checkKeys[0]],
          [checkKeys[1]],
          [`${prefix ?? defaultPrefix}:${key}:increment`],
        ]);
      },
    );

    it("should keep brace, percent-escaped, and receipt-suffixed identities distinct", async () => {
      const redis = createMockRedis();
      redis.eval.mockResolvedValue([1, 1, 9, String(Date.now())]);
      const identities = ["user", "user:receipts", "{user}", "%7Buser%7D", "{}", "%", "%25"];
      for (const key of identities) {
        await new Store({ redis: redis as never }).check(key, policy);
        await new Store({ redis: redis as never, prefix: key }).check("client", policy);
      }
      const keys = redis.eval.mock.calls.flatMap((call) => call[1] as string[]);
      expect(new Set(keys).size).toBe(identities.length * 4);
    });
  });
});

function createUpstreamError(message: string, status: number): Error & { readonly status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

function createConformanceStore(scenario: ConformanceScenario): UpstashFixedWindowStore {
  const redis = createMockRedis();

  if (scenario === "allow") {
    redis.eval
      .mockResolvedValueOnce([1, 1, 1])
      .mockResolvedValueOnce([1, 0, 2])
      .mockResolvedValueOnce([0, 0, 2]);
  }

  if (scenario === "deny") {
    redis.eval.mockResolvedValueOnce([0, 2, 0]);
  }

  if (scenario === "retryable-upstream") {
    redis.eval.mockRejectedValue(createUpstreamError(SECRET_RICH_ERROR_MESSAGE, 503));
  }

  if (scenario === "terminal-upstream") {
    redis.eval.mockRejectedValue(createUpstreamError(SECRET_RICH_ERROR_MESSAGE, 400));
  }

  return new UpstashFixedWindowStore({ redis: redis as never });
}

function isTruthyEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function readRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required for Upstash Redis live smoke.`);
  }

  return value;
}

async function runUpstashRedisLiveSmoke(): Promise<void> {
  const { Redis } = await import("@upstash/redis");
  const redis = new Redis({
    token: readRequiredEnv("UPSTASH_REDIS_REST_TOKEN"),
    url: readRequiredEnv("UPSTASH_REDIS_REST_URL"),
  });
  const key = `smoke:${Date.now()}`;
  const prefix = `croco:ratelimit-upstash:${Date.now()}`;
  const store = new UpstashFixedWindowStore({
    prefix,
    redis,
  });
  const policy = createFixedWindowPolicy("live-smoke", 2, 1_000);

  const result = await store.check(key, policy);
  expect(result.success).toBe(true);
  expect(result.refundReceipt?.algorithm).toBe("fixed");

  if (result.refundReceipt?.algorithm === "fixed") {
    await store.refund(key, policy, result.refundReceipt);
  }

  await store.reset(key);

  const counterStores = [
    ["fixed", new UpstashFixedWindowStore({ prefix, redis })],
    ["sliding", new UpstashSlidingWindowStore({ prefix, redis })],
    ["token-bucket", new UpstashTokenBucketStore({ prefix, redis })],
  ] as const;

  for (const [algorithm, counterStore] of counterStores) {
    const counterKey = `${key}:${algorithm}`;
    const increments = await Promise.all(
      Array.from({ length: 20 }, () => counterStore.increment(counterKey, 0.5)),
    );

    expect(Math.max(...increments)).toBe(10);
    expect(await counterStore.getCount(counterKey)).toBe(10);
    expect(await counterStore.increment(counterKey, -1.25)).toBe(8.75);

    await counterStore.expire(counterKey, 5_000);
    const redisCounterKey = `${prefix}:${counterKey}:increment`;
    const ttlBeforeIncrement = await redis.pttl(redisCounterKey);
    await counterStore.increment(counterKey, 0.25);
    const ttlAfterIncrement = await redis.pttl(redisCounterKey);
    expect(ttlBeforeIncrement).toBeGreaterThan(0);
    expect(ttlAfterIncrement).toBeGreaterThan(0);
    expect(ttlAfterIncrement).toBeLessThanOrEqual(ttlBeforeIncrement);

    await counterStore.reset(counterKey);
    expect(await counterStore.getCount(counterKey)).toBe(0);
  }
}

describe("Upstash Redis rate-limit conformance", () => {
  it.each(
    createUpstashRedisRateLimitConformanceSuite({
      createMissingConfig: () => new UpstashFixedWindowStore({ redis: undefined as never }),
      createStore: createConformanceStore,
      invalidPolicy: createSlidingWindowPolicy("invalid", 2, 1_000),
      liveSmoke: {
        isEnabled: () =>
          isTruthyEnv("CROCO_LIVE_UPSTASH_REDIS") &&
          UPSTASH_REDIS_LIVE_ENV.every((name) => Boolean(process.env[name])),
        requiredEnv: UPSTASH_REDIS_LIVE_ENV,
        run: runUpstashRedisLiveSmoke,
      },
      policy: createFixedWindowPolicy("conformance", 2, 1_000),
      providerName: "ratelimit-upstash",
      secretSamples: [SECRET_SAMPLE],
    }).cases,
  )("$name", async ({ run }) => {
    await run();
  });
});

describe("UpstashFixedWindowStore", () => {
  let store!: UpstashFixedWindowStore;
  let mockRedis!: {
    eval: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    keys: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    incrbyfloat: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockRedis = {
      eval: vi.fn(),
      get: vi.fn(),
      set: vi.fn(),
      del: vi.fn(),
      keys: vi.fn(),
      expire: vi.fn(),
      incrbyfloat: vi.fn(),
    };
    store = new UpstashFixedWindowStore({ redis: mockRedis as never });
  });

  describe.each(["store", "limiter-key", "limiter-context"] as const)(
    "legacy fixed via %s",
    (path) => {
      it.each([undefined, "fixed"] as const)(
        "enforces quota and refunds with algorithm=%s",
        async (algorithm) => {
          const redis = createMockRedis();
          redis.eval
            .mockResolvedValueOnce([1, 1, 0])
            .mockResolvedValueOnce([0, 1, 0])
            .mockResolvedValueOnce([1, 0, 1])
            .mockResolvedValueOnce([0, 0, 1]);
          const fixed = new UpstashFixedWindowStore({ redis: redis as never, now: () => 12_345 });
          const limiter = new RateLimiter<Record<string, unknown>>(fixed, () => "legacy-key");
          const policy: RateLimitPolicy = {
            name: "legacy",
            limit: 1,
            windowMs: 10_000,
            ...(algorithm ? { algorithm } : {}),
          };
          const original = { ...policy };
          const check = () =>
            path === "store"
              ? fixed.check("legacy-key", policy)
              : path === "limiter-key"
                ? limiter.checkWithKey("legacy-key", policy)
                : limiter.check({}, policy);
          const allowed = await check();
          expect(allowed).toMatchObject({
            success: true,
            limit: 1,
            remaining: 0,
            resetAtMs: 20_000,
            refundReceipt: { algorithm: "fixed", windowStart: 10_000 },
          });
          expect(allowed.degraded).toBeUndefined();
          expect(await check()).toMatchObject({ success: false, remaining: 0, resetAtMs: 20_000 });
          const refund = () =>
            path === "store"
              ? fixed.refund("legacy-key", policy, allowed.refundReceipt)
              : path === "limiter-key"
                ? limiter.refundWithKey("legacy-key", policy, allowed.refundReceipt)
                : limiter.refund({}, policy, allowed.refundReceipt);
          expect(await refund()).toMatchObject({ refunded: true, remaining: 1, resetAtMs: 20_000 });
          expect(await refund()).toMatchObject({ refunded: false, remaining: 1 });
          expect(redis.eval).toHaveBeenNthCalledWith(
            1,
            expect.any(String),
            ["{ratelimit:fixed:legacy-key}", "{ratelimit:fixed:legacy-key}:receipts"],
            [1, 10, 10_000, allowed.refundReceipt?.id],
          );
          expect(redis.eval).toHaveBeenNthCalledWith(
            3,
            expect.any(String),
            ["{ratelimit:fixed:legacy-key}", "{ratelimit:fixed:legacy-key}:receipts"],
            [1, 10, 10_000, allowed.refundReceipt?.id, 10_000],
          );
          expect(await fixed.getStats()).toEqual({ allowed: 0, denied: 1, total: 1 });
          expect(policy).toEqual(original);
        },
      );
    },
  );

  it.each([
    { name: "invalid", limit: 0, windowMs: 10_000 },
    { name: "invalid", algorithm: "unknown", limit: 1, windowMs: 10_000 },
    { name: "invalid", algorithm: "fixed", limit: 1, windowMs: 10_000, capacity: 3 },
  ])("rejects malformed direct store input before Redis admission or refund: %j", async (input) => {
    const policy = input as unknown as RateLimitPolicy;
    await expect(store.check("key", policy)).rejects.toMatchObject({
      code: "ratelimit/invalid-policy",
    });
    await expect(
      store.refund("key", policy, { algorithm: "fixed", id: "receipt", windowStart: 0 }),
    ).rejects.toMatchObject({ code: "ratelimit/invalid-policy" });
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(await store.getStats()).toEqual({ allowed: 0, denied: 0, total: 0 });
  });

  it.each([true, false])(
    "retains legacy Redis failure behavior with failOpen=%s",
    async (failOpen) => {
      const redis = createMockRedis();
      redis.eval.mockRejectedValue(createUpstreamError("unavailable", 503));
      const onStoreError = vi.fn();
      const limiter = new RateLimiter(
        new UpstashFixedWindowStore({ redis: redis as never }),
        () => "key",
        { failOpen, onStoreError },
      );
      const policy = { name: "legacy", limit: 1, windowMs: 10_000 };
      expect(await limiter.checkWithKey("key", policy)).toMatchObject({
        success: failOpen,
        degraded: true,
        limit: 1,
      });
      expect(redis.eval).toHaveBeenCalledTimes(1);
      expect(onStoreError.mock.calls[0]?.[0]).toMatchObject({
        code: "ratelimit-upstash/upstream-failed",
      });
      await expect(
        limiter.refundWithKey("key", policy, { algorithm: "fixed", id: "receipt", windowStart: 0 }),
      ).rejects.toMatchObject({ code: "ratelimit-upstash/upstream-failed" });
      expect(redis.eval).toHaveBeenCalledTimes(2);
    },
  );

  it("should allow requests within limit", async () => {
    mockRedis.eval.mockResolvedValue([1, 1, 9]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(true);
    expect(result.limit).toBe(10);
    expect(result.remaining).toBe(9);
  });

  it("should deny requests exceeding limit", async () => {
    mockRedis.eval.mockResolvedValue([0, 10, 0]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it("should enforce quota through the fixed-window contract", async () => {
    mockRedis.eval.mockResolvedValueOnce([1, 1, 0]).mockResolvedValueOnce([0, 1, 0]);

    const policy = createFixedWindowPolicy("test", 1, 60000);
    const allowed = await store.checkFixedWindow("test-key", policy);
    const denied = await store.checkFixedWindow("test-key", policy);

    expect(allowed).toMatchObject({ success: true, limit: 1, remaining: 0 });
    expect(denied).toMatchObject({ success: false, limit: 1, remaining: 0 });
    expect(mockRedis.eval).toHaveBeenCalledTimes(2);
  });

  it("should track stats", async () => {
    mockRedis.eval.mockResolvedValue([1, 1, 9]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(1);
    expect(stats.denied).toBe(0);
  });

  it("should refund quota and stats", async () => {
    mockRedis.eval
      .mockResolvedValueOnce([1, 1, 9])
      .mockResolvedValueOnce([1, 0, 10])
      .mockResolvedValueOnce([0, 0, 10]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    const check = await store.check("test-key", policy);
    const receipt = check.refundReceipt;
    expect(receipt?.algorithm).toBe("fixed");
    if (!receipt || receipt.algorithm !== "fixed") {
      throw new Error("expected fixed window refund receipt");
    }

    const refund = await store.refund("test-key", policy, receipt);
    const duplicateRefund = await store.refund("test-key", policy, receipt);

    expect(refund.refunded).toBe(true);
    expect(refund.remaining).toBe(10);
    expect(duplicateRefund.refunded).toBe(false);
    expect(mockRedis.eval).toHaveBeenLastCalledWith(
      expect.any(String),
      ["{ratelimit:fixed:test-key}", "{ratelimit:fixed:test-key}:receipts"],
      [10, 60, receipt.windowStart, receipt.id, expect.any(Number)],
    );
    expect(await store.getStats()).toEqual({ allowed: 0, denied: 0, total: 0 });
  });

  it("should keep stats aligned when refunding a direct fixed-window check", async () => {
    mockRedis.eval
      .mockResolvedValueOnce([1, 1, 9])
      .mockResolvedValueOnce([1, 2, 8])
      .mockResolvedValueOnce([1, 1, 9]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    await store.check("test-key", policy);
    const directCheck = await store.checkFixedWindow("test-key", policy);
    const receipt = directCheck.refundReceipt;
    expect(receipt?.algorithm).toBe("fixed");
    if (!receipt || receipt.algorithm !== "fixed") {
      throw new Error("expected fixed window refund receipt");
    }

    const refund = await store.refund("test-key", policy, receipt);

    expect(refund.refunded).toBe(true);
    expect(await store.getStats()).toEqual({ allowed: 1, denied: 0, total: 1 });
  });

  it("should use custom prefix", async () => {
    mockRedis.eval.mockResolvedValue([1, 1, 9]);

    const customStore = new UpstashFixedWindowStore({
      redis: mockRedis as never,
      prefix: "custom",
    });

    const policy = createFixedWindowPolicy("test", 10, 60000);
    await customStore.check("test-key", policy);

    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["{custom:test-key}", "{custom:test-key}:receipts"],
      [10, 60, expect.any(Number), expect.any(String)],
    );
  });

  it("should throw error for invalid policy", async () => {
    const policy = createSlidingWindowPolicy("test", 10, 60000);

    await expect(store.check("test-key", policy)).rejects.toThrow(
      "Invalid policy for fixed window store",
    );
  });

  it("should reset keys", async () => {
    mockRedis.del.mockResolvedValue(2);

    await store.reset("test-key");

    expect(mockRedis.keys).not.toHaveBeenCalled();
    expect(mockRedis.del).toHaveBeenCalledWith("{ratelimit:fixed:test-key}");
    expect(mockRedis.del).toHaveBeenCalledWith("{ratelimit:fixed:test-key}:receipts");
    expect(mockRedis.del).toHaveBeenCalledWith("ratelimit:fixed:test-key:increment");
  });

  it("should handle getCount", async () => {
    mockRedis.get.mockResolvedValue("5");

    const count = await store.getCount("test-key");

    expect(count).toBe(5);
  });

  it("should handle getCount with null value", async () => {
    mockRedis.get.mockResolvedValue(null);

    const count = await store.getCount("test-key");

    expect(count).toBe(0);
  });

  it("should handle increment", async () => {
    mockRedis.incrbyfloat.mockResolvedValue(7.5);

    const newValue = await store.increment("test-key", 2.5);

    expect(newValue).toBe(7.5);
    expect(mockRedis.incrbyfloat).toHaveBeenCalledWith("ratelimit:fixed:test-key:increment", 2.5);
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("should handle expire", async () => {
    await store.expire("test-key", 60000);

    expect(mockRedis.expire).toHaveBeenCalledWith("ratelimit:fixed:test-key:increment", 60);
  });

  it("should handle pruneExpired", async () => {
    const count = await store.pruneExpired();

    expect(count).toBe(0);
  });

  it("should track denied stats", async () => {
    mockRedis.eval.mockResolvedValue([0, 10, 0]);

    const policy = createFixedWindowPolicy("test", 10, 60000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(0);
    expect(stats.denied).toBe(1);
  });
});

describe("UpstashSlidingWindowStore", () => {
  let store!: UpstashSlidingWindowStore;
  let mockRedis!: {
    eval: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    incrbyfloat: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockRedis = {
      eval: vi.fn(),
      del: vi.fn(),
      get: vi.fn(),
      set: vi.fn(),
      expire: vi.fn(),
      incrbyfloat: vi.fn(),
    };
    store = new UpstashSlidingWindowStore({ redis: mockRedis as never });
  });

  it("should allow requests within limit", async () => {
    mockRedis.eval.mockResolvedValue([1, 1, 9, 1_000]);

    const policy = createSlidingWindowPolicy("test", 10, 60000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(true);
    expect(result.limit).toBe(10);
    expect(result.remaining).toBe(9);
  });

  it("should deny requests exceeding limit", async () => {
    mockRedis.eval.mockResolvedValue([0, 10, 0, 1_000]);

    const policy = createSlidingWindowPolicy("test", 10, 60000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it("should derive resetAtMs from the oldest in-window timestamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockRedis.eval.mockResolvedValue([0, 1, 0, 1_000]);

    try {
      const policy = createSlidingWindowPolicy("test", 1, 60_000);
      const result = await store.check("test-key", policy);

      expect(result.resetAtMs).toBe(61_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should fall back to a full window when no prior entry survives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockRedis.eval.mockResolvedValue([1, 1, 0, 10_000]);

    try {
      const policy = createSlidingWindowPolicy("test", 1, 60_000);
      const result = await store.check("test-key", policy);

      expect(result.resetAtMs).toBe(70_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should track stats", async () => {
    mockRedis.eval.mockResolvedValue([1, 1, 9, 1_000]);

    const policy = createSlidingWindowPolicy("test", 10, 60000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(1);
    expect(stats.denied).toBe(0);
  });

  it("should refund quota and stats", async () => {
    mockRedis.eval
      .mockResolvedValueOnce([1, 1, 9, 1_000])
      .mockResolvedValueOnce([1, 0, 10, 2_000])
      .mockResolvedValueOnce([0, 0, 10, 3_000]);

    const policy = createSlidingWindowPolicy("test", 10, 60000);
    const check = await store.check("test-key", policy);
    const receipt = check.refundReceipt;
    const refund = await store.refund("test-key", policy, receipt);
    const duplicateRefund = await store.refund("test-key", policy, receipt);

    expect(refund.refunded).toBe(true);
    expect(refund.remaining).toBe(10);
    expect(duplicateRefund.refunded).toBe(false);
    expect(mockRedis.eval).toHaveBeenLastCalledWith(
      expect.any(String),
      ["ratelimit:sliding:test-key"],
      [expect.any(Number), expect.any(Number), 10, receipt?.id, 61],
    );
    expect(await store.getStats()).toEqual({ allowed: 0, denied: 0, total: 0 });
  });

  it("should derive resetAtMs from the oldest entry after a refund", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockRedis.eval.mockResolvedValueOnce([1, 2, 8, 1_000]).mockResolvedValueOnce([1, 1, 9, 2_000]);

    try {
      const policy = createSlidingWindowPolicy("test", 10, 60_000);
      const check = await store.check("test-key", policy);
      const refund = await store.refund("test-key", policy, check.refundReceipt);

      expect(refund.resetAtMs).toBe(62_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should fall back to a full window when a refund empties the window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockRedis.eval
      .mockResolvedValueOnce([1, 1, 9, 10_000])
      .mockResolvedValueOnce([1, 0, 10, 10_000]);

    try {
      const policy = createSlidingWindowPolicy("test", 10, 60_000);
      const check = await store.check("test-key", policy);
      const refund = await store.refund("test-key", policy, check.refundReceipt);

      expect(refund.resetAtMs).toBe(70_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should throw error for invalid policy", async () => {
    const policy = createFixedWindowPolicy("test", 10, 60000);

    await expect(store.check("test-key", policy)).rejects.toThrow(
      "Invalid policy for sliding window store",
    );
  });

  it("should reset keys", async () => {
    await store.reset("test-key");

    expect(mockRedis.del).toHaveBeenCalledWith("ratelimit:sliding:test-key");
    expect(mockRedis.del).toHaveBeenCalledWith("ratelimit:sliding:test-key:increment");
  });

  it("should handle pruneExpired", async () => {
    const count = await store.pruneExpired();

    expect(count).toBe(0);
  });

  it("should handle increment", async () => {
    mockRedis.incrbyfloat.mockResolvedValue(4.5);

    const newValue = await store.increment("test-key", -0.5);

    expect(newValue).toBe(4.5);
    expect(mockRedis.incrbyfloat).toHaveBeenCalledWith(
      "ratelimit:sliding:test-key:increment",
      -0.5,
    );
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("should handle getCount", async () => {
    mockRedis.get.mockResolvedValue("4.5");

    const count = await store.getCount("test-key");

    expect(count).toBe(4.5);
  });

  it("should expire the increment counter", async () => {
    await store.expire("test-key", 60_000);

    expect(mockRedis.expire).toHaveBeenCalledWith("ratelimit:sliding:test-key:increment", 60);
  });

  it("should track denied stats", async () => {
    mockRedis.eval.mockResolvedValue([0, 10, 0, 1_000]);

    const policy = createSlidingWindowPolicy("test", 10, 60000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(0);
    expect(stats.denied).toBe(1);
  });
});

describe("UpstashTokenBucketStore", () => {
  let store!: UpstashTokenBucketStore;
  let mockRedis!: {
    eval: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    incrbyfloat: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockRedis = {
      eval: vi.fn(),
      del: vi.fn(),
      get: vi.fn(),
      set: vi.fn(),
      expire: vi.fn(),
      incrbyfloat: vi.fn(),
    };
    store = new UpstashTokenBucketStore({ redis: mockRedis as never });
  });

  it("should allow requests when tokens available", async () => {
    mockRedis.eval.mockResolvedValue([1, 9, 9, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(true);
    expect(result.limit).toBe(10);
    expect(result.remaining).toBe(9);
  });

  it("should deny requests when no tokens available", async () => {
    mockRedis.eval.mockResolvedValue([0, 0, 0, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    const result = await store.check("test-key", policy);

    expect(result.success).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it("should track stats", async () => {
    mockRedis.eval.mockResolvedValue([1, 9, 9, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(1);
    expect(stats.denied).toBe(0);
  });

  it("should refund quota and stats", async () => {
    mockRedis.eval
      .mockResolvedValueOnce([1, 9, 9, String(Date.now())])
      .mockResolvedValueOnce([1, 10, 10, String(Date.now())])
      .mockResolvedValueOnce([0, 10, 10, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    const check = await store.check("test-key", policy);
    const receipt = check.refundReceipt;
    expect(receipt?.algorithm).toBe("token-bucket");
    if (!receipt || receipt.algorithm !== "token-bucket") {
      throw new Error("expected token bucket refund receipt");
    }

    const refund = await store.refund("test-key", policy, check.refundReceipt);
    const duplicateRefund = await store.refund("test-key", policy, check.refundReceipt);

    expect(refund.refunded).toBe(true);
    expect(refund.remaining).toBe(10);
    expect(duplicateRefund.refunded).toBe(false);
    expect(mockRedis.eval).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      ["{ratelimit:bucket:test-key}", "{ratelimit:bucket:test-key}:receipts"],
      [expect.any(Number), 10, 1000, 1, 11, receipt.id, receipt.expiresAtMs],
    );
    expect(mockRedis.eval).toHaveBeenLastCalledWith(
      expect.any(String),
      ["{ratelimit:bucket:test-key}", "{ratelimit:bucket:test-key}:receipts"],
      [expect.any(Number), 10, 1000, 1, 11, receipt.id],
    );
    expect(await store.getStats()).toEqual({ allowed: 0, denied: 0, total: 0 });
  });

  it("should not roll stats back when an expired token bucket receipt is rejected", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    mockRedis.eval
      .mockResolvedValueOnce([1, 9, 9, String(Date.now())])
      .mockResolvedValueOnce([1, 9, 9, String(Date.now())])
      .mockResolvedValueOnce([0, 9, 9, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    const staleCheck = await store.check("test-key", policy);
    const staleReceipt = staleCheck.refundReceipt;
    expect(staleReceipt?.algorithm).toBe("token-bucket");
    if (!staleReceipt || staleReceipt.algorithm !== "token-bucket") {
      throw new Error("expected token bucket refund receipt");
    }

    vi.advanceTimersByTime(11000);
    await store.check("test-key", policy);
    const refund = await store.refund("test-key", policy, staleReceipt);

    expect(refund.refunded).toBe(false);
    expect(mockRedis.eval).toHaveBeenNthCalledWith(
      3,
      expect.any(String),
      ["{ratelimit:bucket:test-key}", "{ratelimit:bucket:test-key}:receipts"],
      [expect.any(Number), 10, 1000, 1, 11, staleReceipt.id],
    );
    expect(await store.getStats()).toEqual({ allowed: 2, denied: 0, total: 2 });

    vi.useRealTimers();
  });

  it("should derive the next token boundary from the Lua refill cursor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1500);
    mockRedis.eval.mockResolvedValue([1, 0, 0, "1000.5"]);

    const policy = createTokenBucketPolicy("test", 2, 1, 1000);
    const result = await store.check("test-key", policy);

    expect(result.resetAtMs).toBe(2000.5);

    vi.useRealTimers();
  });

  it("should throw error for invalid policy", async () => {
    const policy = createFixedWindowPolicy("test", 10, 60000);

    await expect(store.check("test-key", policy)).rejects.toThrow(
      "Invalid policy for token bucket store",
    );
  });

  it("should reset keys", async () => {
    await store.reset("test-key");

    expect(mockRedis.del).toHaveBeenCalledWith("{ratelimit:bucket:test-key}");
    expect(mockRedis.del).toHaveBeenCalledWith("{ratelimit:bucket:test-key}:receipts");
    expect(mockRedis.del).toHaveBeenCalledWith("ratelimit:bucket:test-key:increment");
  });

  it("should handle pruneExpired", async () => {
    const count = await store.pruneExpired();

    expect(count).toBe(0);
  });

  it("should handle increment", async () => {
    mockRedis.incrbyfloat.mockResolvedValue(7.25);

    const newValue = await store.increment("test-key", 4.25);

    expect(newValue).toBe(7.25);
    expect(mockRedis.incrbyfloat).toHaveBeenCalledWith("ratelimit:bucket:test-key:increment", 4.25);
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("should handle getCount", async () => {
    mockRedis.get.mockResolvedValue("7.25");

    const count = await store.getCount("test-key");

    expect(count).toBe(7.25);
  });

  it("should expire the increment counter", async () => {
    await store.expire("test-key", 60_000);

    expect(mockRedis.expire).toHaveBeenCalledWith("ratelimit:bucket:test-key:increment", 60);
  });

  it("should track denied stats", async () => {
    mockRedis.eval.mockResolvedValue([0, 0, 0, String(Date.now())]);

    const policy = createTokenBucketPolicy("test", 10, 1, 1000);
    await store.check("test-key", policy);

    const stats = await store.getStats();
    expect(stats.total).toBe(1);
    expect(stats.allowed).toBe(0);
    expect(stats.denied).toBe(1);
  });
});

describe("token bucket Lua refill contract", () => {
  it("should preserve fractional time below capacity in consume and refund scripts", () => {
    const fractionalCursorAdvance =
      "currentLastRefill = currentLastRefill + (tokensToAdd * intervalMs) / refillRate";

    expect(tokenBucketRefillLua).toContain(fractionalCursorAdvance);
    expect(tokenBucketLua).toContain(fractionalCursorAdvance);
    expect(tokenBucketRefundLua).toContain(fractionalCursorAdvance);
    expect(tokenBucketLua).toContain("return {success, tokens, remaining, serializedLastRefill}");
    expect(tokenBucketRefundLua).toContain("return {1, tokens, tokens, serializedLastRefill}");
    expect(tokenBucketRefillLua).toContain("string.format('%.17g', refillCursor)");
  });

  it("should discard overflow time at full capacity and after a refund fills the bucket", () => {
    expect(tokenBucketRefillLua).toContain("if currentTokens >= capacity then");
    expect(tokenBucketRefillLua).toContain(
      "local nextLastRefill = math.max(currentLastRefill, now)",
    );
    expect(tokenBucketRefillLua).toContain(
      "if currentTokens == capacity then\n    currentLastRefill = now",
    );
    expect(tokenBucketRefundLua).toContain("if tokens == capacity then\n  lastRefill = now");
  });
});

describe("Upstash store clocks", () => {
  it("uses the injected clock for sliding check and refund arguments", async () => {
    const redis = createMockRedis();
    redis.eval.mockResolvedValue([1, 1, 9, "99000"]);
    const now = vi.fn().mockReturnValue(100_000);
    const store = new UpstashSlidingWindowStore({ redis: redis as never, now });
    const policy = createSlidingWindowPolicy("clock", 10, 60_000);

    const check = await store.check("client", policy);
    const refund = await store.refund("client", policy, check.refundReceipt);

    expect(now).toHaveBeenCalledTimes(2);
    expect(check.resetAtMs).toBe(159_000);
    expect(check.refundReceipt).toMatchObject({ timestamp: 100_000 });
    expect(refund.resetAtMs).toBe(159_000);
    expect(redis.eval.mock.calls[0]?.[2]).toEqual([
      100_000,
      40_000,
      10,
      check.refundReceipt?.id,
      61,
    ]);
    expect(redis.eval.mock.calls[1]?.[2]).toEqual([
      100_000,
      40_000,
      10,
      check.refundReceipt?.id,
      61,
    ]);
  });

  it("uses the injected clock for token bucket receipts, reset, and refund", async () => {
    const redis = createMockRedis();
    redis.eval.mockResolvedValueOnce([1, 1, 1, "1000.5"]).mockResolvedValueOnce([1, 2, 2, "3000"]);
    const now = vi.fn().mockReturnValueOnce(1_500).mockReturnValueOnce(2_600);
    const store = new UpstashTokenBucketStore({ redis: redis as never, now });
    const policy = createTokenBucketPolicy("clock", 2, 1, 1_000);

    const check = await store.check("client", policy);
    const refund = await store.refund("client", policy, check.refundReceipt);

    expect(now).toHaveBeenCalledTimes(2);
    expect(check.resetAtMs).toBe(2_000.5);
    expect(check.refundReceipt).toMatchObject({ expiresAtMs: 3_500 });
    expect(refund.resetAtMs).toBe(4_000);
    expect(redis.eval.mock.calls[0]?.[2]).toEqual([
      1_500,
      2,
      1_000,
      1,
      3,
      check.refundReceipt?.id,
      3_500,
    ]);
    expect(redis.eval.mock.calls[1]?.[2]).toEqual([2_600, 2, 1_000, 1, 3, check.refundReceipt?.id]);
  });

  it("uses the injected clock at a fixed window boundary", async () => {
    const redis = createMockRedis();
    redis.eval.mockResolvedValue([1, 1, 9]);
    const now = vi.fn().mockReturnValueOnce(119_999).mockReturnValueOnce(120_000);
    const store = new UpstashFixedWindowStore({ redis: redis as never, now });
    const policy = createFixedWindowPolicy("clock", 10, 60_000);

    const before = await store.check("client", policy);
    const after = await store.check("client", policy);

    expect(now).toHaveBeenCalledTimes(2);
    expect(before.resetAtMs).toBe(120_000);
    expect(after.resetAtMs).toBe(180_000);
    expect(before.refundReceipt).toMatchObject({ windowStart: 60_000 });
    expect(after.refundReceipt).toMatchObject({ windowStart: 120_000 });
    expect(redis.eval.mock.calls[0]?.[2]).toEqual([10, 60, 60_000, before.refundReceipt?.id]);
    expect(redis.eval.mock.calls[1]?.[2]).toEqual([10, 60, 120_000, after.refundReceipt?.id]);
  });

  it("passes the current fixed window to refund after the receipt expires", async () => {
    const redis = createMockRedis();
    redis.eval.mockResolvedValueOnce([1, 1, 9]).mockResolvedValueOnce([0, 0, 10]);
    const now = vi.fn().mockReturnValueOnce(119_999).mockReturnValueOnce(120_000);
    const store = new UpstashFixedWindowStore({ redis: redis as never, now });
    const policy = createFixedWindowPolicy("clock", 10, 60_000);

    const check = await store.check("client", policy);
    const refund = await store.refund("client", policy, check.refundReceipt);

    expect(now).toHaveBeenCalledTimes(2);
    expect(refund).toMatchObject({ refunded: false, remaining: 10, resetAtMs: 120_000 });
    expect(await store.getStats()).toEqual({ allowed: 1, denied: 0, total: 1 });
    expect(redis.eval.mock.calls[1]?.[2]).toEqual([
      10,
      60,
      60_000,
      check.refundReceipt?.id,
      120_000,
    ]);
  });
});

describe("Shared rate-limit policy validation", () => {
  const cases = [
    {
      Store: UpstashFixedWindowStore,
      policy: { name: "fixed", algorithm: "fixed", limit: 2, windowMs: 1000 },
      fields: ["limit", "windowMs"],
    },
    {
      Store: UpstashSlidingWindowStore,
      policy: { name: "sliding", algorithm: "sliding", limit: 2, windowMs: 1000 },
      fields: ["limit", "windowMs"],
    },
    {
      Store: UpstashTokenBucketStore,
      policy: {
        name: "bucket",
        algorithm: "token-bucket",
        capacity: 2,
        refillRate: 1,
        refillIntervalMs: 1000,
      },
      fields: ["capacity", "refillRate", "refillIntervalMs"],
    },
  ] as const;
  for (const { Store, policy, fields } of cases) {
    for (const field of fields) {
      it.each([NaN, Infinity, 0, -1, Number.MAX_SAFE_INTEGER + 1])(
        `${policy.algorithm} rejects ${field}=%s before Redis or statistics change`,
        async (value) => {
          const redis = createMockRedis();
          const store = new Store({ redis: redis as never });
          const invalidPolicy = { ...policy, [field]: value } as RateLimitPolicy;
          await expect(store.check("key", invalidPolicy)).rejects.toMatchObject({
            code: "ratelimit/invalid-policy",
          });
          const receipt =
            policy.algorithm === "fixed"
              ? ({ algorithm: "fixed", id: "r", windowStart: 0 } as const)
              : policy.algorithm === "sliding"
                ? ({ algorithm: "sliding", id: "r", timestamp: 0 } as const)
                : ({ algorithm: "token-bucket", id: "r", expiresAtMs: 1000 } as const);
          await expect(store.refund("key", invalidPolicy, receipt)).rejects.toMatchObject({
            code: "ratelimit/invalid-policy",
          });
          expect(redis.eval).not.toHaveBeenCalled();
          expect(await store.getStats()).toEqual({ allowed: 0, denied: 0, total: 0 });
        },
      );
    }
  }

  it("validates direct algorithm methods before Redis access", async () => {
    const redis = createMockRedis();
    await expect(
      new UpstashFixedWindowStore({ redis: redis as never }).checkFixedWindow("key", {
        name: "f",
        algorithm: "fixed",
        limit: 1.5,
        windowMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "ratelimit/invalid-policy" });
    await expect(
      new UpstashSlidingWindowStore({ redis: redis as never }).checkSlidingWindow("key", {
        name: "s",
        algorithm: "sliding",
        limit: 2,
        windowMs: 0.5,
      }),
    ).rejects.toMatchObject({ code: "ratelimit/invalid-policy" });
    await expect(
      new UpstashTokenBucketStore({ redis: redis as never }).checkTokenBucket("key", {
        name: "b",
        algorithm: "token-bucket",
        capacity: 2,
        refillRate: Number.MIN_VALUE,
        refillIntervalMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "ratelimit/invalid-policy" });
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
