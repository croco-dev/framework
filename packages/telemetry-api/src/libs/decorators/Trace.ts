import { type Attributes, context, type Context, type Span, trace } from "@opentelemetry/api";
import { recordError, recordException } from "../span.js";
import { getTracer } from "../tracer.js";

export type TraceDecoratorOptions = {
  name?: string;
  attributes?: Attributes;
};

const traceOptionsStore = new WeakMap<object, Map<string | symbol, TraceDecoratorOptions>>();

type TraceableReturn<ReturnType> = ReturnType | Promise<ReturnType> | AsyncIterable<ReturnType>;
type TraceableMethod<Args extends unknown[], ReturnType> = (
  ...args: Args
) => TraceableReturn<ReturnType>;

function isAsyncIterable<ReturnType>(value: unknown): value is AsyncIterable<ReturnType> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

function isAsyncGenerator<ReturnType>(
  value: AsyncIterable<ReturnType>,
): value is AsyncGenerator<ReturnType> {
  const iterator = value as AsyncIterable<ReturnType> & Partial<AsyncIterator<ReturnType>>;
  return (
    typeof iterator.next === "function" &&
    typeof iterator.return === "function" &&
    typeof iterator.throw === "function" &&
    Object.is(value[Symbol.asyncIterator](), value)
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  );
}

async function finalizeAsyncIterator<ReturnType>(
  iterator: AsyncIterator<ReturnType>,
  isDone: boolean,
  hasIterationError: boolean,
  spanContext: Context,
  span: Span,
): Promise<void> {
  try {
    if (isDone) {
      return;
    }

    try {
      const cleanup = iterator.return;
      if (!cleanup) {
        return;
      }

      await context.with(spanContext, () => cleanup.call(iterator));
    } catch (error) {
      if (hasIterationError) {
        recordException(error, span);
        return;
      }

      recordError(error, span);
      throw error;
    }
  } finally {
    span.end();
  }
}

async function* traceAsyncIterableIterator<ReturnType>(
  iterator: AsyncIterator<ReturnType>,
  iterationContext: Context,
  takeSpan: () => Span,
): AsyncGenerator<ReturnType, unknown, unknown> {
  const span = takeSpan();
  const spanContext = trace.setSpan(iterationContext, span);
  let isDone = false;
  let hasIterationError = false;

  try {
    while (true) {
      const result = await context.with(spanContext, () => iterator.next());
      if (result.done) {
        isDone = true;
        return;
      }
      yield await context.with(spanContext, async () => result.value);
    }
  } catch (error) {
    hasIterationError = true;
    recordError(error, span);
    throw error;
  } finally {
    await finalizeAsyncIterator(iterator, isDone, hasIterationError, spanContext, span);
  }
}

async function* emptyTraversal(): AsyncGenerator<never, unknown, unknown> {
  return yield* [];
}

function traceAsyncIterable<ReturnType>(
  iterable: AsyncIterable<ReturnType>,
  methodSpan: Span,
  startSpan: () => Span,
): AsyncIterable<ReturnType> {
  const tracedIterators = new WeakMap<
    AsyncIterator<ReturnType>,
    AsyncGenerator<ReturnType, unknown, unknown>
  >();
  let firstSpan: Span | undefined = methodSpan;
  const takeSpan = (): Span => {
    const span = firstSpan ?? startSpan();
    firstSpan = undefined;
    return span;
  };

  let pendingOperations: Array<() => void> | undefined;
  const submit = <Result>(operation: () => Promise<Result>): Promise<Result> => {
    if (pendingOperations) {
      const pending = pendingOperations;
      const operationContext = context.active();
      return new Promise((resolve, reject) => {
        pending.push(() => {
          try {
            resolve(context.with(operationContext, operation));
          } catch (error) {
            reject(error);
          }
        });
      });
    }

    // A factory can synchronously call another handle before we know whether they share a source.
    // Submit those calls in order after binding this handle. Each source generator queues its own async work.
    const pending: Array<() => void> = [];
    pendingOperations = pending;
    try {
      return operation();
    } finally {
      for (const run of pending) {
        run();
      }
      pendingOperations = undefined;
    }
  };

  const acquireIterator = () => {
    const iterationContext = context.active();
    const source = iterable[Symbol.asyncIterator]();
    const existing = tracedIterators.get(source);
    if (existing) {
      return existing;
    }

    const iterator = traceAsyncIterableIterator(source, iterationContext, takeSpan);
    tracedIterators.set(source, iterator);
    return iterator;
  };

  return {
    [Symbol.asyncIterator]() {
      let iterator: AsyncGenerator<ReturnType, unknown, unknown> | undefined;
      const failUnstarted = (error: unknown) => {
        const closed = emptyTraversal();
        iterator = closed;
        const span = takeSpan();
        try {
          recordError(error, span);
        } finally {
          span.end();
        }
        return closed;
      };

      const traversal: AsyncIterableIterator<ReturnType, unknown, unknown> = {
        [Symbol.asyncIterator]() {
          return traversal;
        },
        next(value?: unknown) {
          return submit(async () => {
            try {
              iterator ??= acquireIterator();
            } catch (error) {
              failUnstarted(error);
              throw error;
            }
            return iterator.next(value);
          });
        },
        return(value?: unknown) {
          return submit(async () => {
            if (!iterator) {
              iterator = emptyTraversal();
              takeSpan().end();
            }
            return iterator.return(value);
          });
        },
        throw(error?: unknown) {
          return submit(async () => (iterator ?? failUnstarted(error)).throw(error));
        },
      };
      return traversal;
    },
  };
}

function traceAsyncGenerator<ReturnType>(
  generator: AsyncGenerator<ReturnType>,
  span: Span,
): AsyncIterableIterator<ReturnType> {
  const spanContext = trace.setSpan(context.active(), span);
  let hasEnded = false;
  const endSpan = (): void => {
    if (!hasEnded) {
      hasEnded = true;
      span.end();
    }
  };
  const call = async (
    operation: () => Promise<IteratorResult<ReturnType>>,
  ): Promise<IteratorResult<ReturnType>> => {
    try {
      const result = await context.with(spanContext, operation);
      if (result.done) {
        endSpan();
      }
      return result;
    } catch (error) {
      recordError(error, span);
      endSpan();
      throw error;
    }
  };
  const tracedIterator: AsyncIterableIterator<ReturnType> = {
    [Symbol.asyncIterator]() {
      return tracedIterator;
    },
    next(value?: unknown) {
      return call(() => generator.next(value));
    },
    return(value?: unknown) {
      return call(() => generator.return(value));
    },
    throw(error?: unknown) {
      return call(() => generator.throw(error));
    },
  };
  return tracedIterator;
}

function cloneOptions(options: TraceDecoratorOptions): TraceDecoratorOptions {
  return {
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.attributes === undefined ? {} : { attributes: { ...options.attributes } }),
  };
}

function setTraceOptions(
  target: object,
  propertyKey: string | symbol,
  options: TraceDecoratorOptions,
): void {
  const existing = traceOptionsStore.get(target);

  if (existing) {
    existing.set(propertyKey, cloneOptions(options));
    return;
  }

  const map = new Map<string | symbol, TraceDecoratorOptions>();
  map.set(propertyKey, cloneOptions(options));
  traceOptionsStore.set(target, map);
}

/**
 * 비동기 메서드 실행을 Span으로 감싸는 데코레이터입니다.
 */
export function Trace<Args extends unknown[] = unknown[], ReturnType = unknown>(
  options: TraceDecoratorOptions = {},
): (
  _target: object,
  propertyKey: string | symbol,
  descriptor: PropertyDescriptor,
) => PropertyDescriptor | undefined {
  return (_target, propertyKey, descriptor) => {
    const originalMethod = descriptor.value as TraceableMethod<Args, ReturnType> | undefined;

    if (!originalMethod) {
      return descriptor;
    }

    setTraceOptions(_target, propertyKey, options);

    descriptor.value = function (this: unknown, ...args: Args): TraceableReturn<ReturnType> {
      const tracer = getTracer();
      const parentContext = context.active();
      const spanName = options.name ?? String(propertyKey);
      const spanAttributes = Object.entries(options.attributes ?? {});
      const startSpan = (): Span => {
        const span = tracer.startSpan(spanName, undefined, parentContext);
        for (const [key, value] of spanAttributes) {
          span.setAttribute(key, value as Parameters<Span["setAttribute"]>[1]);
        }
        return span;
      };
      const span = startSpan();
      const spanContext = trace.setSpan(parentContext, span);

      return context.with(spanContext, () => {
        try {
          const result = originalMethod.apply(this, args);

          if (isPromiseLike(result)) {
            return Promise.resolve(result)
              .catch((error) => {
                recordError(error, span);
                throw error;
              })
              .finally(() => {
                span.end();
              });
          }

          if (isAsyncIterable<ReturnType>(result)) {
            if (isAsyncGenerator(result)) {
              return traceAsyncGenerator(result, span);
            }

            const prototype = Object.getPrototypeOf(result);
            if (prototype === Object.prototype || prototype === null) {
              return traceAsyncIterable(result, span, startSpan);
            }
          }

          span.end();
          return result;
        } catch (error) {
          recordError(error, span);
          span.end();
          throw error;
        }
      });
    } as (...args: Args) => TraceableReturn<ReturnType>;

    return descriptor;
  };
}

/**
 * 대상 메서드에 등록된 Trace 옵션을 조회합니다.
 */
export function getTraceOptions(
  _target: unknown,
  _propertyKey: string | symbol,
): TraceDecoratorOptions | undefined {
  if (typeof _target !== "object" || _target === null) {
    return undefined;
  }

  const target = _target as object;
  const own = traceOptionsStore.get(target)?.get(_propertyKey);
  if (own) {
    return cloneOptions(own);
  }

  const prototype = Object.getPrototypeOf(target);
  if (!prototype || typeof prototype !== "object") {
    return undefined;
  }

  const inherited = traceOptionsStore.get(prototype as object)?.get(_propertyKey);
  return inherited ? cloneOptions(inherited) : undefined;
}
