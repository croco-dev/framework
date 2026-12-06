import { runInNewContext } from "node:vm";
import { PassThrough, Readable } from "node:stream";
import {
  context,
  type Exception,
  SpanStatusCode,
  type SpanOptions as OtelSpanOptions,
  type Span,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { TraceDecoratorOptions } from "../libs/decorators/Trace";
import { getTraceOptions, Trace } from "../libs/decorators/Trace";
import { getActiveTraceInfo, recordError, recordEvent, withSpan } from "../libs/span";
import * as tracerModule from "../libs/tracer";
import { getTracer } from "../libs/tracer";

const asyncContextManager = new AsyncLocalStorageContextManager().enable();
const isContextManagerRegistered = context.setGlobalContextManager(asyncContextManager);

if (!isContextManagerRegistered) {
  asyncContextManager.disable();
}

afterAll(() => {
  if (isContextManagerRegistered) {
    asyncContextManager.disable();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function decorateMethodWithTrace(
  target: object,
  methodName: string,
  options: TraceDecoratorOptions,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, methodName);
  if (!descriptor) {
    throw new Error(`Method descriptor not found: ${methodName}`);
  }

  const decoratedDescriptor = Trace(options)(target, methodName, descriptor) ?? descriptor;
  Object.defineProperty(target, methodName, decoratedDescriptor);
}

function createMockSpan() {
  const setAttribute = vi.fn();
  const setStatus = vi.fn();
  const recordException = vi.fn();
  const end = vi.fn();

  const spanContext = () => ({
    traceId: "00000000000000000000000000000001",
    spanId: "0000000000000001",
    traceFlags: 1,
    isRemote: false,
  });

  const span: Span = {
    spanContext,
    setAttribute,
    setAttributes: vi.fn(),
    addEvent: vi.fn(),
    addLink: vi.fn(),
    addLinks: vi.fn(),
    setStatus,
    updateName: vi.fn(),
    end,
    isRecording: vi.fn(() => true),
    recordException,
  } as unknown as Span;

  return {
    span,
    setAttribute,
    setStatus,
    recordException,
    end,
  };
}

function createMockTracer(mockSpan: Span): Tracer {
  return {
    startSpan: () => mockSpan,
    startActiveSpan: async <T>(_name: string, fn: (span: Span) => T, _options?: OtelSpanOptions) =>
      fn(mockSpan),
  } as Tracer;
}

function createTracedAsyncIterable<ReturnType>(
  iterable: AsyncIterable<ReturnType>,
  mockSpan: Span,
  ...additionalSpans: Span[]
): AsyncIterable<ReturnType> {
  const startSpan = vi.fn(() => mockSpan).mockReturnValueOnce(mockSpan);
  for (const span of additionalSpans) {
    startSpan.mockReturnValueOnce(span);
  }
  vi.spyOn(tracerModule, "getTracer").mockReturnValue({ ...createMockTracer(mockSpan), startSpan });

  class TestService {
    stream(): AsyncIterable<ReturnType> {
      return iterable;
    }
  }

  decorateMethodWithTrace(TestService.prototype, "stream", { name: "async-iterable-operation" });
  return new TestService().stream();
}

describe("Trace", () => {
  it("should return descriptor when value is undefined", () => {
    const descriptor: PropertyDescriptor = { writable: true, enumerable: true, configurable: true };

    const result = Trace()({}, "method", descriptor);

    expect(result).toBe(descriptor);
  });

  it("should decorate async methods with tracing", async () => {
    class TestService {
      value = 0;

      async increment(): Promise<number> {
        this.value += 1;
        return this.value;
      }
    }

    decorateMethodWithTrace(TestService.prototype, "increment", { name: "test-operation" });

    const service = new TestService();
    const result = await service.increment();

    expect(result).toBe(1);
  });

  it.each([undefined, null, false, 0, "value", { value: 1 }, () => 42, { then: "value" }])(
    "should return synchronous value %j unchanged and end its span immediately",
    (value) => {
      const mockSpan = createMockSpan();
      const parentSpan = trace.getSpan(context.active());
      vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

      class TestService {
        value = value;

        run(argument: string) {
          expect(argument).toBe("input");
          expect(trace.getSpan(context.active())).toBe(mockSpan.span);
          expect(mockSpan.end).not.toHaveBeenCalled();
          return this.value;
        }
      }

      decorateMethodWithTrace(TestService.prototype, "run", {});
      expect(new TestService().run("input")).toBe(value);
      expect(mockSpan.end).toHaveBeenCalledTimes(1);
      expect(mockSpan.recordException).not.toHaveBeenCalled();
      expect(mockSpan.setStatus).not.toHaveBeenCalled();
      expect(trace.getSpan(context.active())).toBe(parentSpan);
    },
  );

  it.each([new Error("sync failure"), "sync failure"])(
    "should record and synchronously rethrow %j while ending its span once",
    (error) => {
      const mockSpan = createMockSpan();
      const parentSpan = trace.getSpan(context.active());
      vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

      class TestService {
        run(): never {
          throw error;
        }
      }

      decorateMethodWithTrace(TestService.prototype, "run", {});
      let caught: unknown;
      try {
        new TestService().run();
      } catch (failure) {
        caught = failure;
      }
      expect(caught).toBe(error);
      expect(mockSpan.end).toHaveBeenCalledTimes(1);
      expect(mockSpan.recordException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "sync failure" }),
      );
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
        message: "sync failure",
      });
      expect(trace.getSpan(context.active())).toBe(parentSpan);
    },
  );

  it.each(["resolve", "reject"] as const)(
    "should keep the span open until a returned Promise settles via %s",
    async (outcome) => {
      const mockSpan = createMockSpan();
      vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
      let resolve!: (value: object) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<object>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      const value = { outcome };
      class TestService {
        run(): Promise<object> {
          return promise;
        }
      }
      decorateMethodWithTrace(TestService.prototype, "run", {});
      const result = new TestService().run();
      expect(mockSpan.end).not.toHaveBeenCalled();
      if (outcome === "resolve") {
        resolve(value);
        await expect(result).resolves.toBe(value);
        expect(mockSpan.recordException).not.toHaveBeenCalled();
      } else {
        const error = new Error("deferred failure");
        reject(error);
        await expect(result).rejects.toBe(error);
        expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
      }
      expect(mockSpan.end).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["object", "function", "cross-realm"] as const)(
    "should await a %s Promise-like return without requiring catch or finally methods",
    async (kind) => {
      const mockSpan = createMockSpan();
      vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
      const promise = Promise.resolve(42);
      const then = promise.then.bind(promise);
      const value: PromiseLike<number> =
        kind === "cross-realm"
          ? runInNewContext("Promise.resolve(42)")
          : kind === "function"
            ? Object.assign(() => {}, { then })
            : { then };
      class TestService {
        run(): PromiseLike<number> {
          return value;
        }
      }
      decorateMethodWithTrace(TestService.prototype, "run", {});
      const result = new TestService().run();
      expect(mockSpan.end).not.toHaveBeenCalled();
      await expect(result).resolves.toBe(42);
      expect(mockSpan.end).toHaveBeenCalledTimes(1);
      expect(mockSpan.recordException).not.toHaveBeenCalled();
    },
  );

  it("should preserve active span context after await", async () => {
    class TestService {
      async run(): Promise<void> {
        const spanBeforeAwait = trace.getSpan(context.active());
        if (!spanBeforeAwait) {
          throw new Error("Expected active span before await");
        }

        await Promise.resolve();
        const spanAfterMicrotaskAwait = trace.getSpan(context.active());
        if (!spanAfterMicrotaskAwait) {
          throw new Error("Expected active span after microtask await");
        }

        await new Promise((resolve) => setTimeout(resolve, 0));
        const spanAfterMacrotaskAwait = trace.getSpan(context.active());
        if (!spanAfterMacrotaskAwait) {
          throw new Error("Expected active span after macrotask await");
        }

        expect(spanAfterMicrotaskAwait).toBe(spanBeforeAwait);
        expect(spanAfterMacrotaskAwait).toBe(spanBeforeAwait);
      }
    }

    decorateMethodWithTrace(TestService.prototype, "run", { name: "async-context-test" });

    const service = new TestService();

    await service.run();
  });

  it("should record exception details for decorated method errors", async () => {
    const mockSpan = createMockSpan();

    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

    class TestService {
      async failingMethod(): Promise<void> {
        throw new Error("Test error");
      }
    }

    decorateMethodWithTrace(TestService.prototype, "failingMethod", { name: "failing-operation" });

    const service = new TestService();

    await expect(service.failingMethod()).rejects.toThrow("Test error");

    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: expect.any(Number),
      message: "Test error",
    });
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Error",
        message: "Test error",
        stack: expect.stringContaining("Test error"),
      }),
    );
  });

  it("should record non-Error exception messages for decorated method failures", async () => {
    const mockSpan = createMockSpan();

    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

    class TestService {
      async failingMethod(): Promise<void> {
        throw "string failure";
      }
    }

    decorateMethodWithTrace(TestService.prototype, "failingMethod", {
      name: "string-failure-operation",
    });

    const service = new TestService();

    await expect(service.failingMethod()).rejects.toBe("string failure");

    expect(mockSpan.recordException).toHaveBeenCalledWith({
      message: "string failure",
    });
  });

  it("should not set span status on successful completion", async () => {
    const mockSpan = createMockSpan();

    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

    class TestService {
      async succeed(): Promise<string> {
        return "ok";
      }
    }

    decorateMethodWithTrace(TestService.prototype, "succeed", { name: "success-without-status" });

    const service = new TestService();
    await expect(service.succeed()).resolves.toBe("ok");

    expect(mockSpan.setStatus).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should expose decorator options via getTraceOptions", () => {
    class TestService {
      async run(): Promise<void> {}
    }

    decorateMethodWithTrace(TestService.prototype, "run", {
      name: "stored-options-operation",
      attributes: { feature: "trace-options" },
    });

    const options = getTraceOptions(TestService.prototype, "run");
    expect(options).toEqual({
      name: "stored-options-operation",
      attributes: { feature: "trace-options" },
    });
  });

  it("should resolve inherited options from prototype chain", () => {
    class BaseService {
      async run(): Promise<void> {}
    }

    class ChildService extends BaseService {}

    decorateMethodWithTrace(BaseService.prototype, "run", {
      name: "base-operation",
      attributes: { level: "base" },
    });

    const options = getTraceOptions(ChildService.prototype, "run");
    expect(options).toEqual({
      name: "base-operation",
      attributes: { level: "base" },
    });
  });

  it("should return undefined when target is not an object", () => {
    const options = getTraceOptions("string", "method");
    expect(options).toBeUndefined();
  });

  it("should return undefined when target is null", () => {
    const options = getTraceOptions(null, "method");
    expect(options).toBeUndefined();
  });

  it("should return cloned options to prevent external mutation", () => {
    class TestService {
      async run(): Promise<void> {}
    }

    decorateMethodWithTrace(TestService.prototype, "run", {
      name: "clone-operation",
      attributes: { stable: "yes" },
    });

    const first = getTraceOptions(TestService.prototype, "run");
    expect(first).not.toBeUndefined();
    if (!first?.attributes) {
      throw new Error("Expected attributes to be defined");
    }
    first.attributes.stable = "mutated";

    const second = getTraceOptions(TestService.prototype, "run");
    expect(second?.attributes).toEqual({ stable: "yes" });
  });
});

describe("Trace return value identity", () => {
  it("should return a Web ReadableStream with its reader API and end its span immediately", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello"));
        controller.close();
      },
    });
    class TestService {
      stream(): ReadableStream<Uint8Array> {
        return source;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "stream", {});

    const result = new TestService().stream();
    expect(result).toBe(source);
    expect(result).toBeInstanceOf(ReadableStream);
    expect(mockSpan.end).toHaveBeenCalledOnce();
    const chunk = await result.getReader().read();
    expect(new TextDecoder().decode(chunk.value)).toBe("hello");
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should return a Node Readable that can still be piped and end its span immediately", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    const source = Readable.from(["a", "b"]);
    class TestService {
      stream(): Readable {
        return source;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "stream", {});

    const result = new TestService().stream();
    expect(result).toBe(source);
    expect(result).toBeInstanceOf(Readable);
    expect(mockSpan.end).toHaveBeenCalledOnce();
    const destination = new PassThrough();
    result.pipe(destination);
    const chunks: string[] = [];
    for await (const chunk of destination) {
      chunks.push(String(chunk));
    }
    expect(chunks.join("")).toBe("ab");
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should preserve async generator next and end its span once on completion", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class TestService {
      async *rows(): AsyncGenerator<number> {
        yield 1;
        yield 2;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "rows", {});

    const result = new TestService().rows();
    expect(result[Symbol.asyncIterator]()).toBe(result);
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result.next()).resolves.toEqual({ value: 1, done: false });
    await expect(result.next()).resolves.toEqual({ value: 2, done: false });
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result.next()).resolves.toEqual({ value: undefined, done: true });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should pass next(value) through to the async generator and preserve its return value", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class TestService {
      async *exchange(): AsyncGenerator<string, string, string> {
        const received = yield "ready";
        return received;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "exchange", {});

    const result = new TestService().exchange();
    await expect(result.next()).resolves.toEqual({ value: "ready", done: false });
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result.next("sent value")).resolves.toEqual({ value: "sent value", done: true });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should preserve async generator return and end its span once", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class TestService {
      async *rows(): AsyncGenerator<number> {
        yield 1;
        yield 2;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "rows", {});

    const result = new TestService().rows();
    await expect(result.next()).resolves.toEqual({ value: 1, done: false });
    await expect(result.return(42)).resolves.toEqual({ value: 42, done: true });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should keep the span open when return(value) yields from finally", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class TestService {
      async *rows(): AsyncGenerator<number, number | void, unknown> {
        try {
          yield 1;
        } finally {
          yield 2;
        }
      }
    }
    decorateMethodWithTrace(TestService.prototype, "rows", {});

    const result = new TestService().rows();
    await expect(result.next()).resolves.toEqual({ value: 1, done: false });
    await expect(result.return(42)).resolves.toEqual({ value: 2, done: false });
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result.next()).resolves.toEqual({ value: 42, done: true });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should preserve async generator throw and end its span once", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class TestService {
      async *rows(): AsyncGenerator<number> {
        yield 1;
        yield 2;
      }
    }
    decorateMethodWithTrace(TestService.prototype, "rows", {});

    const result = new TestService().rows();
    const error = new Error("consumer stopped iteration");
    await expect(result.next()).resolves.toEqual({ value: 1, done: false });
    await expect(result.throw(error)).rejects.toBe(error);
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: error.message }),
    );
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should pass throw(error) to the async generator and keep tracing a handled error", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    const error = new Error("handled by generator");
    class TestService {
      async *rows(): AsyncGenerator<number> {
        try {
          yield 1;
        } catch (caught) {
          if (caught !== error) {
            throw caught;
          }
          yield 2;
        }
      }
    }
    decorateMethodWithTrace(TestService.prototype, "rows", {});

    const result = new TestService().rows();
    await expect(result.next()).resolves.toEqual({ value: 1, done: false });
    await expect(result.throw(error)).resolves.toEqual({ value: 2, done: false });
    expect(mockSpan.recordException).not.toHaveBeenCalled();
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result.next()).resolves.toEqual({ value: undefined, done: true });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should await a thenable that is also an async iterable", async () => {
    const mockSpan = createMockSpan();
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
    class OrderQuery implements PromiseLike<{ id: number }[]>, AsyncIterable<{ id: number }> {
      then<TResult1 = { id: number }[], TResult2 = never>(
        onfulfilled?: ((value: { id: number }[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): PromiseLike<TResult1 | TResult2> {
        return Promise.resolve([{ id: 1 }]).then(onfulfilled, onrejected);
      }

      async *[Symbol.asyncIterator]() {
        yield { id: 1 };
      }
    }
    class TestService {
      findOrders(): OrderQuery {
        return new OrderQuery();
      }
    }
    decorateMethodWithTrace(TestService.prototype, "findOrders", {});

    const result = new TestService().findOrders();
    expect(mockSpan.end).not.toHaveBeenCalled();
    await expect(result).resolves.toEqual([{ id: 1 }]);
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });

  it("should continue tracing plain and null-prototype async iterables through consumption", async () => {
    for (const prototype of [Object.prototype, null]) {
      const mockSpan = createMockSpan();
      vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));
      const source: AsyncIterable<number> = Object.assign(Object.create(prototype), {
        async *[Symbol.asyncIterator]() {
          yield 1;
        },
      });
      class TestService {
        stream(): AsyncIterable<number> {
          return source;
        }
      }
      decorateMethodWithTrace(TestService.prototype, "stream", {});

      const result = new TestService().stream();
      expect(mockSpan.end).not.toHaveBeenCalled();
      const values: number[] = [];
      for await (const value of result) {
        values.push(value);
      }
      expect(values).toEqual([1]);
      expect(mockSpan.end).toHaveBeenCalledOnce();
      vi.restoreAllMocks();
    }
  });
});

describe("Trace async iterable lifecycle", () => {
  it.each(["sequential", "concurrent"])("should preserve %s traversals", async (mode) => {
    const firstSpan = createMockSpan();
    const secondSpan = createMockSpan();
    const iterable = createTracedAsyncIterable(
      {
        async *[Symbol.asyncIterator]() {
          yield 1;
          yield 4;
        },
      },
      firstSpan.span,
      secondSpan.span,
    );

    const collect = async () => {
      const values: number[] = [];
      for await (const value of iterable) {
        values.push(value);
      }
      return values;
    };

    const values =
      mode === "sequential"
        ? [await collect(), await collect()]
        : await Promise.all([collect(), collect()]);

    expect(values).toEqual([
      [1, 4],
      [1, 4],
    ]);
    expect(firstSpan.end).toHaveBeenCalledOnce();
    expect(secondSpan.end).toHaveBeenCalledOnce();
  });

  it("should claim the invocation span on first use and keep its parent for later traversals", async () => {
    const parentContext = trace.setSpan(context.active(), createMockSpan().span);
    const consumerContext = trace.setSpan(context.active(), createMockSpan().span);
    const methodSpan = createMockSpan().span;
    const siblingSpan = createMockSpan().span;
    const iterable = context.with(parentContext, () =>
      createTracedAsyncIterable(
        {
          async *[Symbol.asyncIterator]() {
            yield trace.getSpan(context.active());
          },
        },
        methodSpan,
        siblingSpan,
      ),
    );
    const startSpan = vi.mocked(getTracer().startSpan);

    await context.with(consumerContext, async () => {
      const first = iterable[Symbol.asyncIterator]();
      const second = iterable[Symbol.asyncIterator]();

      expect(startSpan).toHaveBeenCalledTimes(1);
      expect((await second.next()).value).toBe(methodSpan);
      await second.return?.();

      expect(startSpan).toHaveBeenCalledTimes(1);
      expect((await first.next()).value).toBe(siblingSpan);
      await first.return?.();
    });

    expect(startSpan).toHaveBeenCalledTimes(2);
    expect(startSpan).toHaveBeenNthCalledWith(
      1,
      "async-iterable-operation",
      undefined,
      parentContext,
    );
    expect(startSpan).toHaveBeenNthCalledWith(
      2,
      "async-iterable-operation",
      undefined,
      parentContext,
    );
  });

  it.each(["cancellation", "failure"])("should isolate %s to its own traversal", async (mode) => {
    const firstSpan = createMockSpan();
    const secondSpan = createMockSpan();
    const failure = new Error("first traversal failed");
    const firstCleanup = vi.fn(
      async (): Promise<IteratorResult<number>> => ({ done: true, value: undefined }),
    );
    const secondCleanup = vi.fn(
      async (): Promise<IteratorResult<number>> => ({ done: true, value: undefined }),
    );
    const firstNext = vi
      .fn<() => Promise<IteratorResult<number>>>()
      .mockResolvedValueOnce({ done: false, value: 1 })
      .mockRejectedValueOnce(failure);
    const secondNext = vi
      .fn<() => Promise<IteratorResult<number>>>()
      .mockResolvedValueOnce({ done: false, value: 2 })
      .mockResolvedValueOnce({ done: false, value: 4 })
      .mockResolvedValue({ done: true, value: undefined });
    const iterable = createTracedAsyncIterable(
      {
        [Symbol.asyncIterator]: vi
          .fn<() => AsyncIterator<number>>()
          .mockReturnValueOnce({ next: firstNext, return: firstCleanup })
          .mockReturnValueOnce({ next: secondNext, return: secondCleanup }),
      },
      firstSpan.span,
      secondSpan.span,
    );
    const first = iterable[Symbol.asyncIterator]();
    const second = iterable[Symbol.asyncIterator]();

    await expect(first.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(second.next()).resolves.toEqual({ done: false, value: 2 });
    if (mode === "failure") {
      await expect(first.next()).rejects.toBe(failure);
      expect(firstSpan.recordException).toHaveBeenCalledOnce();
    } else {
      await expect(first.return?.()).resolves.toEqual({ done: true, value: undefined });
    }

    await expect(first.return?.()).resolves.toEqual({ done: true, value: undefined });
    expect(firstCleanup).toHaveBeenCalledOnce();
    expect(firstSpan.end).toHaveBeenCalledOnce();
    expect(secondSpan.end).not.toHaveBeenCalled();
    await expect(second.next()).resolves.toEqual({ done: false, value: 4 });
    await expect(second.next()).resolves.toEqual({ done: true, value: undefined });
    expect(secondCleanup).not.toHaveBeenCalled();
    expect(secondSpan.recordException).not.toHaveBeenCalled();
    expect(secondSpan.end).toHaveBeenCalledOnce();
  });

  it.each(["during acquisition", "after acquisition"])(
    "should preserve operation order and clean up a shared source iterator only once when canceled %s",
    async (mode) => {
      const methodSpan = createMockSpan();
      const otherSpan = createMockSpan();
      let resolveRead: ((result: IteratorResult<number>) => void) | undefined;
      const pendingRead = new Promise<IteratorResult<number>>((resolve) => {
        resolveRead = resolve;
      });
      const cleanup = vi
        .fn<() => Promise<IteratorResult<number>>>()
        .mockResolvedValueOnce({ done: true, value: undefined })
        .mockRejectedValue(new Error("source was already closed"));
      const source = {
        next: vi
          .fn<() => Promise<IteratorResult<number>>>()
          .mockResolvedValueOnce({ done: false, value: 1 })
          .mockReturnValueOnce(pendingRead)
          .mockResolvedValueOnce({ done: false, value: 9 }),
        return: cleanup,
      };
      let acquired = 0;
      let cancellation: Promise<IteratorResult<number>> | undefined;
      const iterable = createTracedAsyncIterable(
        {
          [Symbol.asyncIterator]() {
            acquired++;
            if (acquired === 2 && mode === "during acquisition") {
              cancellation = second.return?.();
            }
            return source;
          },
        },
        methodSpan.span,
        otherSpan.span,
      );
      const first = iterable[Symbol.asyncIterator]();
      const second = iterable[Symbol.asyncIterator]();

      await expect(first.next()).resolves.toEqual({ done: false, value: 1 });
      const read = second.next();
      const close = cancellation ?? second.return?.();
      const readAfterClose = first.next();
      resolveRead?.({ done: false, value: 4 });

      await expect(read).resolves.toEqual({ done: false, value: 4 });
      await expect(close).resolves.toEqual({ done: true, value: undefined });
      await expect(readAfterClose).resolves.toEqual({ done: true, value: undefined });
      await expect(first.return?.()).resolves.toEqual({ done: true, value: undefined });

      expect(cleanup).toHaveBeenCalledOnce();
      expect(methodSpan.end).toHaveBeenCalledOnce();
      expect(otherSpan.end).not.toHaveBeenCalled();
    },
  );

  it("should preserve read order when a reentrant factory returns the same source", async () => {
    const methodSpan = createMockSpan();
    const otherSpan = createMockSpan();
    const next = vi
      .fn<() => Promise<IteratorResult<number>>>()
      .mockResolvedValueOnce({ done: false, value: 1 })
      .mockResolvedValueOnce({ done: false, value: 4 });
    const sourceIterator = { next };
    let acquired = 0;
    let laterRead: Promise<IteratorResult<number>> | undefined;
    const iterable = createTracedAsyncIterable(
      {
        [Symbol.asyncIterator]() {
          acquired++;
          if (acquired === 1) {
            laterRead = later.next();
          }
          return sourceIterator;
        },
      },
      methodSpan.span,
      otherSpan.span,
    );

    const first = iterable[Symbol.asyncIterator]();
    const later = iterable[Symbol.asyncIterator]();
    await expect(first.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(laterRead).resolves.toEqual({ done: false, value: 4 });
    await first.return?.();
    expect(methodSpan.end).toHaveBeenCalledOnce();
    expect(otherSpan.end).not.toHaveBeenCalled();
  });

  it("should reserve the method span before the source factory starts another traversal", async () => {
    const methodSpan = createMockSpan().span;
    const siblingSpan = createMockSpan().span;
    let acquired = 0;
    let laterRead: Promise<IteratorResult<Span | undefined>> | undefined;
    const iterable = createTracedAsyncIterable<Span | undefined>(
      {
        [Symbol.asyncIterator]() {
          acquired++;
          if (acquired === 1) {
            laterRead = later.next();
          }
          return { next: async () => ({ done: false, value: trace.getSpan(context.active()) }) };
        },
      },
      methodSpan,
      siblingSpan,
    );

    const first = iterable[Symbol.asyncIterator]();
    const later = iterable[Symbol.asyncIterator]();
    expect((await first.next()).value).toBe(methodSpan);
    expect((await laterRead)?.value).toBe(siblingSpan);
    await first.return?.();
    await later.return?.();
  });

  it("should allow the acquired iterator to be consumed as an async iterable", async () => {
    const mockSpan = createMockSpan();
    const iterable: AsyncIterable<number> = {
      async *[Symbol.asyncIterator]() {
        yield 1;
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();
    expect(Reflect.get(iterator, Symbol.asyncIterator)).toEqual(expect.any(Function));
    const iterableIterator = iterator as AsyncIterableIterator<number>;
    const values: number[] = [];

    for await (const value of iterableIterator) {
      values.push(value);
    }

    expect(values).toEqual([1]);
    expect(iterableIterator[Symbol.asyncIterator]()).toBe(iterator);
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should end the span once when the consumer cancels before iteration starts", async () => {
    const mockSpan = createMockSpan();
    const createIterator = vi.fn(
      (): AsyncIterator<number> => ({
        next: vi.fn(async (): Promise<IteratorResult<number>> => ({ done: false, value: 1 })),
      }),
    );
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]: createIterator,
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });

    expect(createIterator).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should record iterator acquisition failure and end the span once", async () => {
    const mockSpan = createMockSpan();
    const acquisitionError = new Error("iterator acquisition failed");
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        throw acquisitionError;
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBe(acquisitionError);

    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "iterator acquisition failed" }),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should queue cancellation triggered during iterator acquisition", async () => {
    const methodSpan = createMockSpan();
    const cleanup = vi.fn(
      async (): Promise<IteratorResult<number>> => ({ done: true, value: undefined }),
    );
    const controller = new AbortController();
    const iterable = createTracedAsyncIterable(
      {
        [Symbol.asyncIterator]() {
          controller.abort();
          return { next: async () => ({ done: false, value: 4 }), return: cleanup };
        },
      },
      methodSpan.span,
    );
    const iterator = iterable[Symbol.asyncIterator]();
    let cancellation: Promise<IteratorResult<number>> | undefined;
    controller.signal.addEventListener(
      "abort",
      () => {
        cancellation = iterator.return?.();
      },
      { once: true },
    );

    await expect(iterator.next()).resolves.toEqual({ done: false, value: 4 });
    await expect(cancellation).resolves.toEqual({ done: true, value: undefined });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(methodSpan.end).toHaveBeenCalledOnce();
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("should end the span when recording an iterator acquisition error fails", async () => {
    const methodSpan = createMockSpan();
    const iterable = createTracedAsyncIterable(
      {
        [Symbol.asyncIterator]() {
          throw Object.create(null);
        },
      },
      methodSpan.span,
    );
    const iterator = iterable[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBeInstanceOf(TypeError);
    expect(methodSpan.end).toHaveBeenCalledOnce();
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("should record an invalid iterator result and close the traversal", async () => {
    const methodSpan = createMockSpan();
    const createIterator = vi.fn(() => null as unknown as AsyncIterator<number>);
    const iterable = createTracedAsyncIterable(
      { [Symbol.asyncIterator]: createIterator },
      methodSpan.span,
    );
    const iterator = iterable[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBeInstanceOf(TypeError);
    expect(methodSpan.recordException).toHaveBeenCalledOnce();
    expect(methodSpan.end).toHaveBeenCalledOnce();
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(createIterator).toHaveBeenCalledOnce();
  });

  it("should end the span once after normal completion without cleaning up again", async () => {
    const mockSpan = createMockSpan();
    const cleanup = vi.fn(
      async (): Promise<IteratorResult<number>> => ({ done: true, value: undefined }),
    );
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        let yielded = false;

        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => {
            if (yielded) {
              return { done: true, value: undefined };
            }

            yielded = true;
            return { done: false, value: 1 };
          }),
          return: cleanup,
        };
      },
    };

    const values: number[] = [];
    for await (const value of createTracedAsyncIterable(iterable, mockSpan.span)) {
      values.push(value);
    }

    expect(values).toEqual([1]);
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should preserve the active span while iterating and resolving consumer cancellation", async () => {
    const mockSpan = createMockSpan();
    const observedSpans: Array<Span | undefined> = [];
    const cleanup = vi.fn(async (): Promise<IteratorResult<number>> => {
      observedSpans.push(trace.getSpan(context.active()));
      return { done: true, value: undefined };
    });
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => {
            observedSpans.push(trace.getSpan(context.active()));
            return { done: false, value: 1 };
          }),
          return: cleanup,
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });

    expect(observedSpans).toEqual([mockSpan.span, mockSpan.span]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should record and propagate cleanup rejection while ending the span once", async () => {
    const mockSpan = createMockSpan();
    const cleanupError = new Error("cleanup failed");
    const cleanup = vi.fn(async (): Promise<IteratorResult<number>> => {
      throw cleanupError;
    });
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => ({ done: false, value: 1 })),
          return: cleanup,
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(iterator.return?.()).rejects.toBe(cleanupError);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "cleanup failed" }),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should record and propagate cleanup lookup failure while ending the span once", async () => {
    const mockSpan = createMockSpan();
    const cleanupError = new Error("cleanup lookup failed");
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => ({ done: false, value: 1 })),
          get return(): AsyncIterator<number>["return"] {
            throw cleanupError;
          },
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(iterator.return?.()).rejects.toBe(cleanupError);

    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "cleanup lookup failed" }),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should record iteration failure and end the span after successful cleanup", async () => {
    const mockSpan = createMockSpan();
    const iterationError = new Error("iteration failed");
    const cleanup = vi.fn(
      async (): Promise<IteratorResult<number>> => ({ done: true, value: undefined }),
    );
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => {
            throw iterationError;
          }),
          return: cleanup,
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBe(iterationError);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "iteration failed" }),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should preserve iteration failure precedence while recording cleanup rejection", async () => {
    const mockSpan = createMockSpan();
    const iterationError = new Error("iteration failed");
    const cleanupError = new Error("cleanup failed");
    const cleanup = vi.fn(async (): Promise<IteratorResult<number>> => {
      throw cleanupError;
    });
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn(async (): Promise<IteratorResult<number>> => {
            throw iterationError;
          }),
          return: cleanup,
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBe(iterationError);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ message: "iteration failed" }),
    );
    expect(mockSpan.recordException).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ message: "cleanup failed" }),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("should retain the iteration Problem diagnostics when cleanup also fails", async () => {
    const mockSpan = createMockSpan();
    const iterationError = Object.assign(new Error("iteration failed"), {
      code: "stream/iteration-failed",
      category: "Internal",
      status: 500,
    });
    const cleanupError = Object.assign(new Error("cleanup failed"), {
      code: "stream/cleanup-failed",
      category: "Unavailable",
      status: 503,
    });
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<number>> => {
            throw iterationError;
          },
          return: async (): Promise<IteratorResult<number>> => {
            throw cleanupError;
          },
        };
      },
    };

    const iterator = createTracedAsyncIterable(iterable, mockSpan.span)[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBe(iterationError);

    expect(mockSpan.setAttribute).toHaveBeenCalledTimes(3);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.code", iterationError.code);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.category", iterationError.category);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.status", iterationError.status);
    expect(mockSpan.recordException).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ message: iterationError.message }),
    );
    expect(mockSpan.recordException).toHaveBeenNthCalledWith(2, {
      message: cleanupError.message,
      name: cleanupError.name,
      stack: cleanupError.stack,
    });
    expect(mockSpan.setStatus).toHaveBeenCalledOnce();
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: iterationError.message,
    });
    expect(mockSpan.end).toHaveBeenCalledOnce();
  });
});

describe("withSpan", () => {
  it("should wrap function execution with span", async () => {
    let capturedSpan!: unknown;

    const result = await withSpan(
      async (span) => {
        capturedSpan = span;
        return 42;
      },
      { name: "test-span", attributes: { key: "value" } },
    );

    expect(result).toBe(42);
    expect(capturedSpan).not.toBeUndefined();
  });

  it("should record errors and rethrow", async () => {
    await expect(
      withSpan(async () => {
        throw new Error("Test error");
      }),
    ).rejects.toThrow("Test error");
  });

  it("should not set span status on successful completion", async () => {
    const mockSpan = createMockSpan();

    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

    await expect(withSpan(async () => "ok", { name: "with-span-success" })).resolves.toBe("ok");

    expect(mockSpan.setStatus).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });
});

describe("recordError", () => {
  it("should not throw when no active span", () => {
    expect(() => recordError(new Error("test"))).not.toThrow();
  });

  it("should not throw when active span exists", async () => {
    await withSpan(
      async () => {
        expect(() => recordError(new Error("test"))).not.toThrow();
      },
      { name: "test-operation" },
    );
  });

  it("should record Error name, message, and stack on the provided span", () => {
    const mockSpan = createMockSpan();
    const error = new TypeError("broken value");

    recordError(error, mockSpan.span);

    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining<Exception>({
        name: "TypeError",
        message: "broken value",
        stack: expect.stringContaining("TypeError: broken value"),
      }),
    );
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: expect.any(Number),
      message: "broken value",
    });
    expect(mockSpan.setAttribute).not.toHaveBeenCalled();
  });

  it("should not treat an Error with only a code as a Problem", () => {
    const mockSpan = createMockSpan();
    const error = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });

    recordError(error, mockSpan.span);

    expect(mockSpan.setAttribute).not.toHaveBeenCalled();
    expect(mockSpan.recordException).toHaveBeenCalledOnce();
  });

  it("should record Problem metadata on the span without replacing exception details", async () => {
    class TestProblem extends Error {
      readonly code = "orders/not-found";
      readonly category = "NotFound";
      readonly status = 404;
    }

    const mockSpan = createMockSpan();
    const problem = new TestProblem("Order not found");
    vi.spyOn(tracerModule, "getTracer").mockReturnValue(createMockTracer(mockSpan.span));

    await expect(
      withSpan(() => {
        throw problem;
      }),
    ).rejects.toBe(problem);

    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.code", "orders/not-found");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.category", "NotFound");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("problem.status", 404);
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining<Exception>({
        message: "Order not found",
        name: "Error",
        stack: expect.stringContaining("Order not found"),
      }),
    );
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "Order not found",
    });
  });
});

describe("recordEvent", () => {
  it("should not throw when no active span", () => {
    expect(() => recordEvent("test-event", { key: "value" })).not.toThrow();
  });

  it("should not throw when active span exists", async () => {
    await withSpan(
      async () => {
        expect(() => recordEvent("test-event", { key: "value" })).not.toThrow();
      },
      { name: "test-operation" },
    );
  });
});

describe("getActiveTraceInfo", () => {
  it("should return empty object when no active trace", () => {
    const info = getActiveTraceInfo();
    expect(info).toEqual({});
  });

  it("should return trace info when span is active", async () => {
    const info = await withSpan(
      async () => {
        return getActiveTraceInfo();
      },
      { name: "test-operation" },
    );

    expect(info).toHaveProperty("traceId");
    expect(info).toHaveProperty("spanId");
    expect(info).toHaveProperty("traceFlags");
    expect(info).toHaveProperty("isValid");
  });

  it("should report a valid unsampled span context as valid", () => {
    const parentContext = trace.setSpanContext(context.active(), {
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      traceFlags: 0,
      isRemote: true,
    });

    context.with(parentContext, () => {
      const info = getActiveTraceInfo();
      expect(info).toEqual({
        traceId: "0123456789abcdef0123456789abcdef",
        spanId: "0123456789abcdef",
        traceFlags: 0,
        isValid: true,
      });
    });
  });

  it("should report zero trace and span ids as invalid", () => {
    const parentContext = trace.setSpanContext(context.active(), {
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      traceFlags: 1,
      isRemote: true,
    });

    context.with(parentContext, () => {
      const info = getActiveTraceInfo();
      expect(info).toEqual({
        traceId: "00000000000000000000000000000000",
        spanId: "0000000000000000",
        traceFlags: 1,
        isValid: false,
      });
    });
  });

  it("should report malformed trace ids as invalid", () => {
    const parentContext = trace.setSpanContext(context.active(), {
      traceId: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
      spanId: "0123456789abcdef",
      traceFlags: 1,
      isRemote: true,
    });

    context.with(parentContext, () => {
      const info = getActiveTraceInfo();
      expect(info).toEqual({
        traceId: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
        spanId: "0123456789abcdef",
        traceFlags: 1,
        isValid: false,
      });
    });
  });
});

describe("getTracer", () => {
  it("should return tracer instance", () => {
    const tracer = getTracer();
    expect(tracer).not.toBeUndefined();
  });

  it("should use custom name when provided", () => {
    const tracer = getTracer({ name: "custom-tracer" });
    expect(tracer).not.toBeUndefined();
  });
});

describe("@Trace + withSpan error recording", () => {
  it("should not record error twice when @Trace wraps withSpan", async () => {
    class TestService {
      async methodWithInnerSpan(): Promise<void> {
        await withSpan(
          async () => {
            throw new Error("Test error");
          },
          { name: "inner-operation" },
        );
      }
    }

    decorateMethodWithTrace(TestService.prototype, "methodWithInnerSpan", {
      name: "outer-operation",
    });

    const service = new TestService();

    try {
      await service.methodWithInnerSpan();
      expect.fail("Should have thrown an error");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Test error");
    }
  });
});

describe("getTraceOptions", () => {
  it("should update existing options when decorating same method twice", () => {
    class TestService {
      async run(): Promise<void> {}
    }

    decorateMethodWithTrace(TestService.prototype, "run", {
      name: "first-operation",
      attributes: { version: "1" },
    });

    decorateMethodWithTrace(TestService.prototype, "run", {
      name: "second-operation",
      attributes: { version: "2" },
    });

    const options = getTraceOptions(TestService.prototype, "run");
    expect(options).toEqual({
      name: "second-operation",
      attributes: { version: "2" },
    });
  });
});
