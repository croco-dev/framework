import type { ExecutionAttemptToken } from "@croco/execution-core";

/**
 * Task options for configuring task behavior.
 */
export type TaskOptions = {
  /**
   * Optional task name. If not provided, defaults to 'ClassName.methodName'.
   */
  name?: string;
  /**
   * Maximum attempts, including the first attempt; a positive safe integer (default: 1).
   */
  maxAttempts?: number;
  /**
   * Classifies task handler errors that do not declare a boolean `retryable` value.
   *
   * Ordinary errors are retryable by default. An error-level `retryable` property or
   * Problem `extensions.retryable` value takes precedence over this predicate.
   */
  isRetryable?: (error: Error) => boolean;
  /**
   * Finite, non-negative timeout in milliseconds; 0 or undefined means no timeout.
   */
  timeout?: number;
  /**
   * Optional idempotency key for deduplication.
   */
  idempotencyKey?: string;
  /**
   * Explicit contract permitting retry after timeout.
   *
   * The default waits for the abandoned handler to settle before retry becomes safe.
   * Idempotent handlers tolerate duplicate effects. Fenced handlers reject stale attemptToken mutations.
   */
  timeoutRetry?: TaskTimeoutRetryPolicy;
};

export type TaskTimeoutRetryPolicy = "after_settlement" | "fenced" | "idempotent";

declare const TASK_REFERENCE_CONTRACT: unique symbol;

/**
 * Task reference for identifying tasks while preserving the handler contract.
 */
export type TaskReference<TPayload = unknown, TResult = unknown, TName extends string = string> = {
  /** Task name */
  name: TName;
  /** Target class constructor */
  target: object;
  /** Method name */
  methodName: string;
  /** Type-only task handler contract. */
  readonly [TASK_REFERENCE_CONTRACT]?: {
    readonly payload: TPayload;
    readonly result: TResult;
  };
};

export type TaskReferencePayload<TReference extends TaskReference> =
  TReference extends TaskReference<infer TPayload, unknown, string> ? TPayload : never;

export type TaskReferenceResult<TReference extends TaskReference> =
  TReference extends TaskReference<unknown, infer TResult, string> ? TResult : never;

export type TaskReferenceName<TReference extends TaskReference> =
  TReference extends TaskReference<unknown, unknown, infer TName> ? TName : never;

/**
 * Runtime options for a single task execution.
 */
export type TaskExecutionOptions = {
  /**
   * Optional parent execution ID when this task is part of a workflow or batch.
   */
  parentId?: string;
  /**
   * Optional execution-level idempotency key for deduplicating this task run.
   */
  idempotencyKey?: string;
  /**
   * Optional execution metadata for inspection and operations views.
   */
  metadata?: Record<string, unknown>;
  /** Observe whether this call completed the task or returned its stored completion. */
  onCompleted?: (outcome: "processed" | "replayed") => void;
};

/**
 * Runtime context provided as the optional second argument to task handlers.
 */
export type TaskExecutionContext = {
  /** Persisted execution identifier used for inspection and retry. */
  executionId: string;
  /** Persisted attempt number returned by ExecutionManager.start(). */
  attempt: number;
  /** Token Croco-managed effects use to reject stale attempt mutations. */
  attemptToken: ExecutionAttemptToken;
  /** Cooperative cancellation signal aborted when the execution deadline expires. */
  signal: AbortSignal;
};

/**
 * Task metadata stored by the decorator.
 */
export type TaskMetadata = {
  /** Task name */
  name: string;
  /** Options provided to decorator */
  options?: TaskOptions;
  /** Target class */
  target: object;
  /** Method name (string or symbol) */
  methodName: string | symbol;
};
