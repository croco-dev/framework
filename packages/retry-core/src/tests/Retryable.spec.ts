import "reflect-metadata";
import { Problem, ProblemCategory } from "@croco/problems-core";
import { describe, expect, it, vi } from "vitest";
import { ExponentialBackoff, NoBackoff } from "../libs/BackoffPolicy";
import { CircuitBreaker } from "../libs/CircuitBreaker";
import { InMemoryCircuitBreakerStateStore } from "../libs/CircuitBreakerState";
import {
  CircuitBreakerOpenProblem,
  DuplicateRecoverHandlerProblem,
  LambdaTimeoutProblem,
  RetryAbortedProblem,
  RetryExhaustedProblem,
} from "../libs/errors";
import { runWithLambdaContext } from "../libs/LambdaTimeoutGuard";
import { Recover } from "../libs/Recover";
import { Retryable } from "../libs/Retryable";
import type { RetryPolicy } from "../libs/RetryPolicy";

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return { promise, resolve };
}

describe("@Retryable", () => {
  it("retries method and succeeds", async () => {
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
      })
      async doWork(): Promise<string> {
        attempts++;
        if (attempts < 3) throw new Error("fail");
        return "success";
      }
    }

    const service = new TestService();
    const result = await service.doWork();

    expect(result).toBe("success");
    expect(attempts).toBe(3);
  });

  it("runs a Problem declaring extensions.retryable=false once under the default policy", async () => {
    class PermanentProviderProblem extends Problem {
      constructor() {
        super(
          "TEST_PERMANENT_PROVIDER_FAILURE",
          ProblemCategory.InternalServerError,
          "Provider rejected permanently",
          { extensions: { retryable: false } },
        );
      }
    }
    const problem = new PermanentProviderProblem();
    let attempts = 0;

    class TestService {
      @Retryable({ maxAttempts: 3, backoffPolicy: new NoBackoff() })
      async doWork(): Promise<string> {
        attempts++;
        throw problem;
      }
    }

    await expect(new TestService().doWork()).rejects.toBe(problem);
    expect(attempts).toBe(1);
  });

  it("forwards caller cancellation to the retry engine", async () => {
    const controller = new AbortController();
    controller.abort();
    const callback = vi.fn();

    class TestService {
      @Retryable({ signal: controller.signal })
      async doWork(): Promise<string> {
        callback();
        return "success";
      }
    }

    await expect(new TestService().doWork()).rejects.toThrow(RetryAbortedProblem);
    expect(callback).not.toHaveBeenCalled();
  });

  it("resolves cancellation independently for each invocation", async () => {
    const abortedController = new AbortController();
    const activeController = new AbortController();
    abortedController.abort();

    class TestService {
      attempts = 0;

      @Retryable({ signalResolver: ({ args }) => args[0] as AbortSignal })
      async doWork(_signal: AbortSignal): Promise<string> {
        this.attempts++;
        return "success";
      }
    }

    const service = new TestService();

    await expect(service.doWork(abortedController.signal)).rejects.toThrow(RetryAbortedProblem);
    await expect(service.doWork(activeController.signal)).resolves.toBe("success");
    expect(service.attempts).toBe(1);
  });

  it("preserves this context", async () => {
    class TestService {
      private value = "hello";

      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
      })
      async getValue(): Promise<string> {
        return this.value;
      }
    }

    const service = new TestService();
    const result = await service.getValue();

    expect(result).toBe("hello");
  });

  it("calls recover method on exhaustion", async () => {
    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
        recover: "handleError",
      })
      async doWork(): Promise<string> {
        throw new Error("always fails");
      }

      async handleError(error: Error, ..._args: unknown[]): Promise<string> {
        return `recovered: ${error.message}`;
      }
    }

    const service = new TestService();
    const result = await service.doWork();

    expect(result).toBe("recovered: always fails");
  });

  it("passes arguments to original method", async () => {
    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
      })
      async add(a: number, b: number): Promise<number> {
        return a + b;
      }
    }

    const service = new TestService();
    const result = await service.add(2, 3);

    expect(result).toBe(5);
  });

  it("throws original non-retryable error when it occurs on last attempt", async () => {
    class RetryableError extends Error {}
    class NonRetryableError extends Error {}

    const nonRetryableError = new NonRetryableError("non-retryable on last attempt");
    const retryPolicy: RetryPolicy = {
      shouldRetry(error: unknown): boolean {
        return error instanceof RetryableError;
      },
    };

    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 3,
        wrapExhausted: true,
        backoffPolicy: new NoBackoff(),
        retryPolicy,
      })
      async doWork(): Promise<void> {
        attempts++;

        if (attempts < 3) {
          throw new RetryableError("retryable");
        }

        throw nonRetryableError;
      }
    }

    const service = new TestService();

    await expect(service.doWork()).rejects.toBe(nonRetryableError);
    expect(attempts).toBe(3);
  });

  it("wraps exhausted error in RetryExhaustedProblem when wrapExhausted is true", async () => {
    const originalError = new Error("fail");

    class TestService {
      @Retryable({ maxAttempts: 2, backoffPolicy: new NoBackoff(), wrapExhausted: true })
      async doWork(): Promise<void> {
        throw originalError;
      }
    }

    const service = new TestService();
    await expect(service.doWork()).rejects.toBeInstanceOf(RetryExhaustedProblem);
  });

  it("throws original error when wrapExhausted is false (default)", async () => {
    const originalError = new Error("original");

    class TestService {
      @Retryable({ maxAttempts: 2, backoffPolicy: new NoBackoff() })
      async doWork(): Promise<void> {
        throw originalError;
      }
    }

    const service = new TestService();
    await expect(service.doWork()).rejects.toBe(originalError);
  });

  it("calls listener onError and onSuccess correctly", async () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    const errorAttempts: number[] = [];
    const successAttempts: number[] = [];
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
        listeners: [
          {
            onError: (context, error) => {
              errorAttempts.push(context.attempt);
              onError(context, error);
            },
            onSuccess: (context) => {
              successAttempts.push(context.attempt);
              onSuccess(context);
            },
          },
        ],
      })
      async doWork(): Promise<string> {
        attempts++;
        if (attempts < 3) {
          throw new Error(`fail-${attempts}`);
        }

        return "success";
      }
    }

    const service = new TestService();
    const result = await service.doWork();

    expect(result).toBe("success");
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(errorAttempts).toEqual([1, 2]);
    expect(successAttempts).toEqual([3]);
  });

  it("calls listener onExhausted when retries are exhausted", async () => {
    const onExhausted = vi.fn();

    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
        listeners: [
          {
            onExhausted,
          },
        ],
      })
      async doWork(): Promise<void> {
        throw new Error("always fail");
      }
    }

    const service = new TestService();

    await expect(service.doWork()).rejects.toThrow("always fail");
    expect(onExhausted).toHaveBeenCalledTimes(1);
  });

  it("creates circuit breaker and throws CircuitBreakerOpenProblem when threshold exceeded", async () => {
    const getStateSpy = vi.spyOn(InMemoryCircuitBreakerStateStore.prototype, "getState");
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 1,
          successThreshold: 1,
          timeout: 1000,
        },
      })
      async doWork(): Promise<void> {
        attempts++;
        throw new Error("fail");
      }
    }

    const service = new TestService();

    try {
      await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
      expect(attempts).toBe(1);
      expect(getStateSpy).toHaveBeenCalled();
    } finally {
      getStateSpy.mockRestore();
    }
  });

  it("passes the circuit failure predicate through @Retryable", async () => {
    const error = new Error("caller failure");
    const recordFailure = vi.fn(() => false);
    let calls = 0;

    class TestService {
      @Retryable({
        maxAttempts: 1,
        circuitBreaker: { failureThreshold: 1, recordFailure },
      })
      async doWork(): Promise<void> {
        calls++;
        throw error;
      }
    }

    const service = new TestService();
    await expect(service.doWork()).rejects.toBe(error);
    await expect(service.doWork()).rejects.toBe(error);
    expect(calls).toBe(2);
    expect(recordFailure).toHaveBeenCalledTimes(2);
    expect(recordFailure).toHaveBeenCalledWith(error);
  });

  it("retries an explicitly retryable caller Problem without opening the default circuit", async () => {
    class RetryableConflictProblem extends Problem {
      constructor() {
        super("TEST_RETRYABLE_CONFLICT", ProblemCategory.Conflict, "Retry this conflict", {
          extensions: { retryable: true },
        });
      }
    }
    const problem = new RetryableConflictProblem();
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: { failureThreshold: 1 },
      })
      async doWork(): Promise<string> {
        attempts++;
        if (attempts === 1) throw problem;
        return "success";
      }
    }

    await expect(new TestService().doWork()).resolves.toBe("success");
    expect(attempts).toBe(2);
  });

  it("counts an explicitly non-retryable server Problem without retrying it", async () => {
    class NonRetryableServerProblem extends Problem {
      constructor() {
        super(
          "TEST_NONRETRYABLE_SERVER_FAILURE",
          ProblemCategory.InternalServerError,
          "Do not retry this server failure",
          {
            extensions: { retryable: false },
          },
        );
      }
    }
    const problem = new NonRetryableServerProblem();
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: { failureThreshold: 1 },
      })
      async doWork(): Promise<void> {
        attempts++;
        throw problem;
      }
    }

    const service = new TestService();
    await expect(service.doWork()).rejects.toBe(problem);
    await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    expect(attempts).toBe(1);
  });

  it("preserves explicit retries when the custom circuit predicate ignores the failure", async () => {
    class RetryableServerProblem extends Problem {
      constructor() {
        super(
          "TEST_IGNORED_RETRYABLE_SERVER_FAILURE",
          ProblemCategory.InternalServerError,
          "Retry without opening the circuit",
          {
            extensions: { retryable: true },
          },
        );
      }
    }
    const problem = new RetryableServerProblem();
    const recordFailure = vi.fn(() => false);
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: { failureThreshold: 1, recordFailure },
      })
      async doWork(): Promise<string> {
        attempts++;
        if (attempts === 1) throw problem;
        return "success";
      }
    }

    await expect(new TestService().doWork()).resolves.toBe("success");
    expect(attempts).toBe(2);
    expect(recordFailure).toHaveBeenCalledExactlyOnceWith(problem);
  });

  it("keeps open state for the default circuit id across sequential calls", async () => {
    const attempts: string[] = [];

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 1,
          successThreshold: 1,
          timeout: 1000,
        },
      })
      async doWork(tenantId: string): Promise<void> {
        attempts.push(tenantId);
        throw new Error(`fail:${tenantId}`);
      }
    }

    const service = new TestService();

    await expect(service.doWork("tenant-a")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    await expect(service.doWork("tenant-b")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);

    expect(attempts).toEqual(["tenant-a"]);
  });

  it("allows custom circuit ids to isolate circuit breaker state", async () => {
    const attempts: string[] = [];

    class TestService {
      @Retryable({
        maxAttempts: 3,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 1,
          successThreshold: 1,
          timeout: 1000,
        },
        circuitIdResolver: ({ args, defaultCircuitId }) => `${defaultCircuitId}:${String(args[0])}`,
      })
      async doWork(tenantId: string): Promise<void> {
        attempts.push(tenantId);
        throw new Error(`fail:${tenantId}`);
      }
    }

    const service = new TestService();

    await expect(service.doWork("tenant-a")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    await expect(service.doWork("tenant-b")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    await expect(service.doWork("tenant-a")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);

    expect(attempts).toEqual(["tenant-a", "tenant-b"]);
  });

  it("shares circuit state across service instances", async () => {
    let attempts = 0;

    class TestService {
      @Retryable({
        maxAttempts: 1,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 1,
          timeout: 1000,
        },
      })
      async doWork(): Promise<void> {
        attempts++;
        throw new Error("fail");
      }
    }

    await expect(new TestService().doWork()).rejects.toThrow("fail");
    await expect(new TestService().doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);

    expect(attempts).toBe(1);
  });

  it("keeps open duration and half-open success state across calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    try {
      let attempts = 0;
      let shouldFail = true;

      class TestService {
        @Retryable({
          maxAttempts: 1,
          backoffPolicy: new NoBackoff(),
          circuitBreaker: {
            failureThreshold: 1,
            successThreshold: 2,
            timeout: 1000,
          },
        })
        async doWork(): Promise<string> {
          attempts++;
          if (shouldFail) {
            throw new Error("fail");
          }

          return "success";
        }
      }

      const service = new TestService();
      await expect(service.doWork()).rejects.toThrow("fail");

      shouldFail = false;
      await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
      expect(attempts).toBe(1);

      vi.advanceTimersByTime(1000);

      await expect(service.doWork()).resolves.toBe("success");
      await expect(service.doWork()).resolves.toBe("success");
      await expect(service.doWork()).resolves.toBe("success");
      expect(attempts).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves half-open recovery on the first call after a long open duration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    try {
      const openDuration = 10 * 60 * 1000;
      let attempts = 0;
      let shouldFail = true;

      class TestService {
        @Retryable({
          maxAttempts: 1,
          backoffPolicy: new NoBackoff(),
          circuitBreaker: {
            failureThreshold: 3,
            successThreshold: 2,
            timeout: openDuration,
          },
        })
        async doWork(): Promise<void> {
          attempts++;
          if (shouldFail) {
            throw new Error("fail");
          }
        }
      }

      const service = new TestService();
      await expect(service.doWork()).rejects.toThrow("fail");
      await expect(service.doWork()).rejects.toThrow("fail");
      await expect(service.doWork()).rejects.toThrow("fail");

      vi.advanceTimersByTime(openDuration + 1);
      shouldFail = false;
      await expect(service.doWork()).resolves.toBeUndefined();

      shouldFail = true;
      await expect(service.doWork()).rejects.toThrow("fail");
      await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
      expect(attempts).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the injected clock to preserve half-open recovery after a long open duration", async () => {
    let time = 0;
    const openDuration = 10 * 60 * 1000;
    let attempts = 0;
    let shouldFail = true;

    class TestService {
      @Retryable({
        now: () => time,
        maxAttempts: 1,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 3,
          successThreshold: 2,
          timeout: openDuration,
        },
      })
      async doWork(): Promise<void> {
        attempts++;
        if (shouldFail) {
          throw new Error("fail");
        }
      }
    }

    const service = new TestService();
    await expect(service.doWork()).rejects.toThrow("fail");
    await expect(service.doWork()).rejects.toThrow("fail");
    await expect(service.doWork()).rejects.toThrow("fail");

    time = openDuration + 1;
    shouldFail = false;
    await expect(service.doWork()).resolves.toBeUndefined();

    shouldFail = true;
    await expect(service.doWork()).rejects.toThrow("fail");
    await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    expect(attempts).toBe(5);
  });

  it("uses the injected clock for registry release and idle eviction boundaries", async () => {
    let time = 0;
    const idleTtl = 5 * 60 * 1000;
    const executeSpy = vi.spyOn(CircuitBreaker.prototype, "execute");

    try {
      class TestService {
        @Retryable({
          now: () => time,
          maxAttempts: 1,
          trace: false,
          circuitBreaker: { failureThreshold: 3 },
        })
        async doWork(): Promise<void> {
          if (time === 0) time = 100;
        }
      }

      const service = new TestService();
      await service.doWork();
      const firstBreaker = executeSpy.mock.contexts[0];

      time = 100 + idleTtl;
      await service.doWork();
      expect(executeSpy.mock.contexts[1]).toBe(firstBreaker);

      time += idleTtl + 1;
      await service.doWork();
      expect(executeSpy.mock.contexts[2]).not.toBe(firstBreaker);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it("reopens after a failed half-open probe across calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    try {
      let attempts = 0;

      class TestService {
        @Retryable({
          maxAttempts: 1,
          backoffPolicy: new NoBackoff(),
          circuitBreaker: {
            failureThreshold: 1,
            timeout: 1000,
          },
        })
        async doWork(): Promise<void> {
          attempts++;
          throw new Error("fail");
        }
      }

      const service = new TestService();
      await expect(service.doWork()).rejects.toThrow("fail");
      vi.advanceTimersByTime(1000);
      await expect(service.doWork()).rejects.toThrow("fail");
      await expect(service.doWork()).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits same-id healthy concurrent decorated calls beyond the failure threshold", async () => {
    const first = createDeferred<void>();
    const second = createDeferred<void>();
    const entered: number[] = [];

    class TestService {
      @Retryable({
        maxAttempts: 1,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 2,
          timeout: 1000,
        },
      })
      async doWork(call: number): Promise<void> {
        entered.push(call);
        if (call === 1) {
          return first.promise;
        }
        if (call === 2) {
          return second.promise;
        }
      }
    }

    const service = new TestService();
    const firstCall = service.doWork(1);
    const secondCall = service.doWork(2);

    await vi.waitFor(() => expect(entered).toEqual([1, 2]));
    await expect(service.doWork(3)).resolves.toBeUndefined();
    expect(entered).toEqual([1, 2, 3]);

    first.resolve();
    second.resolve();
    await expect(firstCall).resolves.toBeUndefined();
    await expect(secondCall).resolves.toBeUndefined();
    await expect(service.doWork(4)).resolves.toBeUndefined();
    expect(entered).toEqual([1, 2, 3, 4]);
  });

  it("uses a supplied state store without resetting it during registry churn", async () => {
    const stateStore = new InMemoryCircuitBreakerStateStore({
      idleTtlMs: 0,
      maxEntries: 2000,
    });
    const resetSpy = vi.spyOn(stateStore, "reset");
    const attempts: string[] = [];

    class TestService {
      @Retryable({
        maxAttempts: 1,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 1,
          stateStore,
          timeout: 60_000,
        },
        circuitIdResolver: ({ args }) => String(args[0]),
      })
      async doWork(circuitId: string): Promise<void> {
        attempts.push(circuitId);
        throw new Error(`fail:${circuitId}`);
      }
    }

    const service = new TestService();
    for (let index = 0; index <= 1000; index++) {
      await expect(service.doWork(`circuit-${index}`)).rejects.toThrow(`fail:circuit-${index}`);
    }

    await expect(service.doWork("circuit-0")).rejects.toBeInstanceOf(CircuitBreakerOpenProblem);
    expect(attempts.filter((circuitId) => circuitId === "circuit-0")).toHaveLength(1);
    expect(resetSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("releases registry activity when synchronous invocation setup fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const stateStore = new InMemoryCircuitBreakerStateStore({
      idleTtlMs: 0,
      maxEntries: 2000,
    });
    const resetSpy = vi.spyOn(stateStore, "reset");
    const executeSpy = vi.spyOn(CircuitBreaker.prototype, "execute");

    try {
      class TestService {
        @Retryable({
          maxAttempts: 1,
          backoffPolicy: new NoBackoff(),
          circuitBreaker: {
            failureThreshold: 2,
            stateStore,
            timeout: 1000,
          },
          circuitIdResolver: ({ args }) => String(args[0]),
        })
        async doWork(_circuitId: string): Promise<void> {}
      }

      const service = new TestService();
      const setupFailureReceiver = new Proxy(service, {
        getPrototypeOf: () => {
          throw new Error("prototype unavailable");
        },
      });

      await expect(Reflect.apply(service.doWork, setupFailureReceiver, ["failed"])).rejects.toThrow(
        "prototype unavailable",
      );

      for (let index = 0; index < 1000; index++) {
        vi.setSystemTime(index + 1);
        await expect(service.doWork(`normal-${index}`)).resolves.toBeUndefined();
      }

      const firstNormalBreaker = executeSpy.mock.contexts[0];
      vi.setSystemTime(2000);
      await expect(service.doWork("normal-0")).resolves.toBeUndefined();

      expect(executeSpy.mock.contexts[1000]).toBe(firstNormalBreaker);
      expect(resetSpy).not.toHaveBeenCalled();
    } finally {
      executeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retains exactly one thousand inactive registry entries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const stateStore = new InMemoryCircuitBreakerStateStore({
      idleTtlMs: 0,
      maxEntries: 2000,
    });
    const resetSpy = vi.spyOn(stateStore, "reset");
    const executeSpy = vi.spyOn(CircuitBreaker.prototype, "execute");

    try {
      class TestService {
        @Retryable({
          maxAttempts: 1,
          backoffPolicy: new NoBackoff(),
          circuitBreaker: {
            failureThreshold: 2,
            stateStore,
            timeout: 1000,
          },
          circuitIdResolver: ({ args }) => String(args[0]),
        })
        async doWork(_circuitId: string): Promise<void> {}
      }

      const service = new TestService();
      for (let index = 0; index < 1000; index++) {
        vi.setSystemTime(index + 1);
        await expect(service.doWork(`circuit-${index}`)).resolves.toBeUndefined();
      }

      const firstBreaker = executeSpy.mock.contexts[0];
      const secondBreaker = executeSpy.mock.contexts[1];

      vi.setSystemTime(2000);
      await expect(service.doWork("circuit-0")).resolves.toBeUndefined();
      expect(executeSpy.mock.contexts[1000]).toBe(firstBreaker);

      vi.setSystemTime(2001);
      await expect(service.doWork("circuit-1000")).resolves.toBeUndefined();
      vi.setSystemTime(2002);
      await expect(service.doWork("circuit-1")).resolves.toBeUndefined();

      expect(executeSpy.mock.contexts[1002]).not.toBe(secondBreaker);
      expect(resetSpy).not.toHaveBeenCalled();
    } finally {
      executeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps later healthy calls admissible when failure bookkeeping cannot acquire the store lock", async () => {
    class RejectFirstLockStore extends InMemoryCircuitBreakerStateStore {
      private shouldReject = true;

      override async withCircuitLock<T>(
        circuitId: string,
        operation: () => Promise<T>,
      ): Promise<T> {
        if (this.shouldReject) {
          this.shouldReject = false;
          throw new Error("lock unavailable");
        }

        return super.withCircuitLock(circuitId, operation);
      }
    }

    const first = createDeferred<void>();
    const third = createDeferred<void>();
    const entered: number[] = [];

    class TestService {
      @Retryable({
        maxAttempts: 1,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: {
          failureThreshold: 2,
          stateStore: new RejectFirstLockStore(),
          timeout: 1000,
        },
      })
      async doWork(call: number): Promise<void> {
        entered.push(call);
        if (call === 1) {
          return first.promise;
        }
        if (call === 2) {
          throw new Error("dependency failed");
        }
        if (call === 3) {
          return third.promise;
        }
      }
    }

    const service = new TestService();
    const firstCall = service.doWork(1);
    await vi.waitFor(() => expect(entered).toEqual([1]));

    await expect(service.doWork(2)).rejects.toMatchObject({
      operationError: new Error("dependency failed"),
      bookkeepingError: new Error("lock unavailable"),
    });

    const thirdCall = service.doWork(3);
    await vi.waitFor(() => expect(entered).toEqual([1, 2, 3]));
    await expect(service.doWork(4)).resolves.toBeUndefined();
    expect(entered).toEqual([1, 2, 3, 4]);

    first.resolve();
    third.resolve();
    await expect(firstCall).resolves.toBeUndefined();
    await expect(thirdCall).resolves.toBeUndefined();
  });

  it("calls recover only when error matches recover type", async () => {
    class SpecificError extends Error {
      constructor(..._args: unknown[]) {
        super("specific");
      }
    }

    class OtherError extends Error {
      constructor(..._args: unknown[]) {
        super("other");
      }
    }

    class TestService {
      @Retryable({ maxAttempts: 1, backoffPolicy: new NoBackoff() })
      async doWork(useSpecific: boolean): Promise<string> {
        throw useSpecific ? new SpecificError("specific") : new OtherError("other");
      }

      @Recover(SpecificError)
      async handleSpecific(_error: SpecificError): Promise<string> {
        return "recovered";
      }
    }

    const service = new TestService();

    await expect(service.doWork(true)).resolves.toBe("recovered");
    await expect(service.doWork(false)).rejects.toBeInstanceOf(OtherError);
  });

  describe.each([
    {
      guard: "open circuit",
      options: { circuitBreaker: { failureThreshold: 1 } },
      lambdaContext: null,
      stopProblem: CircuitBreakerOpenProblem,
    },
    {
      guard: "Lambda timeout",
      options: { lambdaTimeoutReserveMs: 50 },
      lambdaContext: { getRemainingTimeInMillis: () => 40 },
      stopProblem: LambdaTimeoutProblem,
    },
  ])("recovery when $guard stops retries", ({ options, lambdaContext, stopProblem }) => {
    it.each([1, 3])(
      "calls typed recovery with the upstream error at maxAttempts=%i",
      async (maxAttempts) => {
        class UpstreamError extends Error {
          constructor(..._args: unknown[]) {
            super("upstream failed");
          }
        }
        const upstreamError = new UpstreamError("upstream failed");
        const original = vi.fn();
        const recover = vi.fn();
        const payload = { id: "request" };

        class TestService {
          readonly prefix = "recovered";

          @Retryable({ ...options, maxAttempts, backoffPolicy: new NoBackoff() })
          async doWork(id: string, input: object): Promise<string> {
            original(id, input);
            throw upstreamError;
          }

          @Recover(UpstreamError)
          async handleError(error: UpstreamError, id: string, input: object): Promise<string> {
            recover(error, id, input);
            return `${this.prefix}:${id}`;
          }
        }

        await expect(
          runWithLambdaContext(lambdaContext, () => new TestService().doWork("item", payload)),
        ).resolves.toBe("recovered:item");
        expect(original).toHaveBeenCalledExactlyOnceWith("item", payload);
        expect(recover).toHaveBeenCalledExactlyOnceWith(upstreamError, "item", payload);
      },
    );

    it("calls options.recover with the upstream error and original arguments", async () => {
      const upstreamError = new Error("upstream failed");
      const original = vi.fn();
      const recover = vi.fn();
      const payload = { id: "request" };

      class TestService {
        readonly prefix = "recovered";

        @Retryable({
          ...options,
          maxAttempts: 3,
          backoffPolicy: new NoBackoff(),
          recover: "handleError",
        })
        async doWork(id: string, input: object): Promise<string> {
          original(id, input);
          throw upstreamError;
        }

        async handleError(error: Error, id: string, input: object): Promise<string> {
          recover(error, id, input);
          return `${this.prefix}:${id}`;
        }
      }

      await expect(
        runWithLambdaContext(lambdaContext, () => new TestService().doWork("item", payload)),
      ).resolves.toBe("recovered:item");
      expect(original).toHaveBeenCalledExactlyOnceWith("item", payload);
      expect(recover).toHaveBeenCalledExactlyOnceWith(upstreamError, "item", payload);
    });

    it.each([false, true])(
      "preserves the stop Problem and cause without recovery, wrapExhausted=%s",
      async (wrapExhausted) => {
        const upstreamError = new Error("upstream failed");
        const original = vi.fn();

        class TestService {
          @Retryable({ ...options, maxAttempts: 3, backoffPolicy: new NoBackoff(), wrapExhausted })
          async doWork(): Promise<void> {
            original();
            throw upstreamError;
          }
        }

        const result = runWithLambdaContext(lambdaContext, () => new TestService().doWork());
        await expect(result).rejects.toBeInstanceOf(stopProblem);
        await expect(result).rejects.toHaveProperty("cause", upstreamError);
        expect(original).toHaveBeenCalledTimes(1);
      },
    );

    it.each([false, true])(
      "uses exhaustion semantics for a typed recovery mismatch, wrapExhausted=%s",
      async (wrapExhausted) => {
        class OtherError extends Error {
          constructor(..._args: unknown[]) {
            super("other");
          }
        }
        const upstreamError = new Error("upstream failed");
        const original = vi.fn();
        const recover = vi.fn();

        class TestService {
          @Retryable({ ...options, maxAttempts: 3, backoffPolicy: new NoBackoff(), wrapExhausted })
          async doWork(): Promise<void> {
            original();
            throw upstreamError;
          }

          @Recover(OtherError)
          async handleOther(error: OtherError): Promise<void> {
            recover(error);
          }
        }

        const result = runWithLambdaContext(lambdaContext, () => new TestService().doWork());
        if (wrapExhausted) {
          await expect(result).rejects.toBeInstanceOf(RetryExhaustedProblem);
          await expect(result).rejects.toHaveProperty("cause", upstreamError);
          await expect(result).rejects.toHaveProperty("lastError", upstreamError);
        } else {
          await expect(result).rejects.toBe(upstreamError);
        }
        expect(original).toHaveBeenCalledTimes(1);
        expect(recover).not.toHaveBeenCalled();
      },
    );
  });

  it.each([1, 3])("recovers an initially open circuit with maxAttempts=%i", async (maxAttempts) => {
    const upstreamError = new Error("upstream failed");
    const original = vi.fn();
    const recover = vi.fn();

    class TestService {
      @Retryable({
        maxAttempts,
        backoffPolicy: new NoBackoff(),
        circuitBreaker: { failureThreshold: 1 },
      })
      async doWork(id: string): Promise<string> {
        original(id);
        throw upstreamError;
      }

      @Recover()
      async handleError(error: Error, id: string): Promise<string> {
        recover(error, id);
        return `recovered:${id}`;
      }
    }

    const service = new TestService();
    await expect(service.doWork("first")).resolves.toBe("recovered:first");
    await expect(service.doWork("second")).resolves.toBe("recovered:second");
    expect(original).toHaveBeenCalledExactlyOnceWith("first");
    expect(recover).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenNthCalledWith(1, upstreamError, "first");
    expect(recover).toHaveBeenNthCalledWith(2, expect.any(CircuitBreakerOpenProblem), "second");
  });

  it("fails fast when duplicate typed recover handlers are registered", () => {
    class SpecificError extends Error {
      constructor(..._args: unknown[]) {
        super("specific");
      }
    }

    expect(() => {
      class TestService {
        @Recover(SpecificError)
        async handleFirst(_error: SpecificError): Promise<string> {
          return "first";
        }

        @Recover(SpecificError)
        async handleSecond(_error: SpecificError): Promise<string> {
          return "second";
        }
      }

      return TestService;
    }).toThrow(DuplicateRecoverHandlerProblem);
  });

  it("fails fast when duplicate catch-all recover handlers are registered", () => {
    expect(() => {
      class TestService {
        @Recover()
        async handleFirst(_error: Error): Promise<string> {
          return "first";
        }

        @Recover()
        async handleSecond(_error: Error): Promise<string> {
          return "second";
        }
      }

      return TestService;
    }).toThrow(DuplicateRecoverHandlerProblem);
  });

  it("waits only for the jitter approved by the Lambda guard across concurrent calls", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const random = vi.fn().mockReturnValueOnce(0.01).mockReturnValueOnce(0.9);
    const backoffPolicy = new ExponentialBackoff({ delay: 20_000 }, { random, sleep });
    class Service {
      @Retryable({ maxAttempts: 2, backoffPolicy, lambdaTimeoutReserveMs: 5_000 })
      async run(operation: () => Promise<string>): Promise<string> {
        return operation();
      }
    }

    const service = new Service();
    const short = vi.fn().mockRejectedValueOnce(new Error("retry")).mockResolvedValue("ok");
    const long = vi.fn().mockRejectedValue(new Error("retry"));
    await runWithLambdaContext({ getRemainingTimeInMillis: () => 6_000 }, async () => {
      const results = await Promise.allSettled([service.run(short), service.run(long)]);
      expect(results).toEqual([
        { status: "fulfilled", value: "ok" },
        { status: "rejected", reason: expect.any(LambdaTimeoutProblem) },
      ]);
    });
    expect(sleep.mock.calls).toEqual([[200]]);
    expect(random).toHaveBeenCalledTimes(2);
  });

  it("uses lambdaTimeoutReserveMs when lambda context provided", async () => {
    class TestService {
      @Retryable({
        maxAttempts: 2,
        backoff: { delay: 20, multiplier: 1, jitter: false },
        lambdaTimeoutReserveMs: 50,
      })
      async doWork(): Promise<void> {
        throw new Error("fail");
      }
    }

    const service = new TestService();
    await runWithLambdaContext(
      {
        getRemainingTimeInMillis: () => 60,
      },
      async () => {
        await expect(service.doWork()).rejects.toThrow("Lambda timeout guard");
      },
    );
  });
});

describe("@Recover inheritance", () => {
  class UpstreamProblem extends Problem {
    constructor() {
      super("UPSTREAM_TIMEOUT", ProblemCategory.InternalServerError, "upstream timed out");
    }
  }

  class TimeoutProblem extends UpstreamProblem {}

  class QuotaProblem extends Problem {
    constructor() {
      super("UPSTREAM_QUOTA", ProblemCategory.InternalServerError, "upstream quota exhausted");
    }
  }

  it("isolates sibling handlers and retains inherited typed recovery", async () => {
    class BaseGateway {
      @Retryable({ maxAttempts: 1, trace: false })
      async call(error: Problem): Promise<string> {
        throw error;
      }

      @Recover(TimeoutProblem)
      async recoverTimeout(): Promise<string> {
        return "base-timeout";
      }
    }

    class PaymentsGateway extends BaseGateway {
      @Recover(QuotaProblem)
      async recoverPaymentsQuota(): Promise<string> {
        return "payments-quota";
      }
    }

    class RefundsGateway extends BaseGateway {
      @Recover(QuotaProblem)
      async recoverRefundsQuota(): Promise<string> {
        return "refunds-quota";
      }
    }

    await expect(new PaymentsGateway().call(new QuotaProblem())).resolves.toBe("payments-quota");
    await expect(new RefundsGateway().call(new QuotaProblem())).resolves.toBe("refunds-quota");
    await expect(new PaymentsGateway().call(new TimeoutProblem())).resolves.toBe("base-timeout");
    await expect(new RefundsGateway().call(new TimeoutProblem())).resolves.toBe("base-timeout");
    const quota = new QuotaProblem();
    await expect(new BaseGateway().call(quota)).rejects.toBe(quota);
  });

  it("preserves parent and inherited catch-all recovery after a child adds a typed handler", async () => {
    class BaseGateway {
      @Retryable({ maxAttempts: 1, trace: false })
      async call(error: Problem): Promise<string> {
        throw error;
      }

      @Recover()
      async recoverAll(): Promise<string> {
        return "base-fallback";
      }
    }

    class PaymentsGateway extends BaseGateway {
      @Recover(QuotaProblem)
      async recoverQuota(): Promise<string> {
        return "payments-quota";
      }
    }

    await expect(new PaymentsGateway().call(new QuotaProblem())).resolves.toBe("payments-quota");
    await expect(new BaseGateway().call(new QuotaProblem())).resolves.toBe("base-fallback");
    await expect(new PaymentsGateway().call(new TimeoutProblem())).resolves.toBe("base-fallback");
  });

  it.each([TimeoutProblem, undefined])(
    "prefers the nearest declaration for %s through multiple levels",
    async (exceptionType) => {
      class BaseGateway {
        @Retryable({ maxAttempts: 1, trace: false })
        async call(): Promise<string> {
          throw new TimeoutProblem();
        }

        @Recover(exceptionType)
        async recoverBase(): Promise<string> {
          return "base";
        }
      }

      class ChildGateway extends BaseGateway {
        @Recover(exceptionType)
        async recoverChild(): Promise<string> {
          return "child";
        }
      }

      class UndecoratedGateway extends ChildGateway {}

      class GrandchildGateway extends UndecoratedGateway {
        @Recover(exceptionType)
        async recoverGrandchild(): Promise<string> {
          return "grandchild";
        }
      }

      await expect(new BaseGateway().call()).resolves.toBe("base");
      await expect(new ChildGateway().call()).resolves.toBe("child");
      await expect(new UndecoratedGateway().call()).resolves.toBe("child");
      await expect(new GrandchildGateway().call()).resolves.toBe("grandchild");
    },
  );

  it("prefers an inherited specific error type over a child catch-all or broader type", async () => {
    class BaseGateway {
      @Retryable({ maxAttempts: 1, trace: false })
      async call(): Promise<string> {
        throw new TimeoutProblem();
      }

      @Recover(TimeoutProblem)
      async recoverTimeout(): Promise<string> {
        return "specific";
      }
    }

    class ChildGateway extends BaseGateway {
      @Recover(UpstreamProblem)
      async recoverProblem(): Promise<string> {
        return "broad";
      }

      @Recover()
      async recoverAll(): Promise<string> {
        return "catch-all";
      }
    }

    await expect(new ChildGateway().call()).resolves.toBe("specific");
  });
});
