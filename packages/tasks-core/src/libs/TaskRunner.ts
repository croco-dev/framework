import { ExecutionProblems } from "@croco/execution-core";
import type {
  Execution,
  ExecutionAttemptManager,
  ExecutionAttemptToken,
  ExecutionManager,
} from "@croco/execution-core";
import type { Constructor, ILogger } from "@croco/framework-context";
import { Problem } from "@croco/problems-core";
import { recordError } from "@croco/telemetry-api";
import {
  InvalidTaskReferenceProblem,
  TaskExecutionAlreadySettledProblem,
  TaskExecutionTimeoutProblem,
  TaskNotFoundProblem,
  TaskRunnerDIFailureProblem,
} from "./problems/TasksProblems";
import { isFactoryTaskReference } from "./taskRef";
import { TaskRegistry } from "./TaskRegistry";
import type {
  TaskExecutionContext,
  TaskExecutionOptions,
  TaskOptions,
  TaskReference,
  TaskReferencePayload,
  TaskReferenceResult,
  TaskTimeoutRetryPolicy,
} from "./types";

type RuntimeTaskReference = Pick<TaskReference, "name" | "target" | "methodName">;
type TaskExecutionArguments<TReference extends TaskReference> = TReference extends TaskReference
  ? [
      reference: TReference,
      payload: TaskReferencePayload<TReference>,
      options?: TaskExecutionOptions,
    ]
  : never;

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface TaskRunnerRuntime {
  readonly serviceResolver?: (target: Constructor<object>) => object;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

export type TrackedTaskExecution<TResult = unknown> = Readonly<{
  executionId: string;
  result: TResult;
}>;

const noopLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

async function resolveExecutionIdempotency(
  taskId: string,
  taskIdempotencyKey?: string,
  executionIdempotencyKey?: string,
): Promise<{ idempotencyKey?: string; legacyIdempotencyKeys?: readonly string[] }> {
  const legacyKey =
    executionIdempotencyKey === undefined
      ? taskIdempotencyKey
      : taskIdempotencyKey === undefined
        ? executionIdempotencyKey
        : `${executionIdempotencyKey}:task:${taskIdempotencyKey}`;
  if (legacyKey === undefined) return {};

  const scope = JSON.stringify({
    configuredKey: taskIdempotencyKey ?? null,
    executionKey: executionIdempotencyKey ?? null,
    taskId,
    version: 2,
  });
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  const fingerprint = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return {
    idempotencyKey: `task:v2:${fingerprint}`,
    legacyIdempotencyKeys: [legacyKey],
  };
}

function normalizeThrownError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function readTaskErrorProperty(
  value: object,
  property: "extensions" | "retryable" | "status",
): unknown {
  return (value as Record<string, unknown>)[property];
}

function isTaskErrorRetryable(error: Error, isRetryable?: (error: Error) => boolean): boolean {
  const declaredRetryability = readTaskErrorProperty(error, "retryable");
  if (typeof declaredRetryability === "boolean") {
    return declaredRetryability;
  }

  if (error instanceof Problem) {
    const extensions = readTaskErrorProperty(error, "extensions");
    if (typeof extensions === "object" && extensions !== null) {
      const extensionRetryability = readTaskErrorProperty(extensions, "retryable");
      if (typeof extensionRetryability === "boolean") {
        return extensionRetryability;
      }
    }
  }

  if (isRetryable !== undefined) {
    return isRetryable(error);
  }

  const status = readTaskErrorProperty(error, "status");
  return !(
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

class TaskFailureRecordingAggregateError extends Error {
  readonly errors: readonly unknown[];

  constructor(errors: readonly unknown[]) {
    super("Task failure includes execution failure-recording evidence");
    this.name = "TaskFailureRecordingAggregateError";
    this.errors = errors;
  }
}

function attachFailureRecordingCause(taskError: Error, recordingError: unknown): void {
  try {
    const existingCause = (taskError as Error & { cause?: unknown }).cause;
    const diagnosticCause =
      existingCause === undefined
        ? normalizeThrownError(recordingError)
        : new TaskFailureRecordingAggregateError([existingCause, recordingError]);
    Object.defineProperty(taskError, "cause", {
      value: diagnosticCause,
      configurable: true,
    });
  } catch {
    return;
  }
}

function recordDiagnosticError(error: unknown): void {
  try {
    recordError(error);
  } catch {
    return;
  }
}

function supportsAttemptFencing(
  manager: ExecutionManager,
): manager is ExecutionManager & ExecutionAttemptManager {
  const candidate = manager as ExecutionManager & Partial<ExecutionAttemptManager>;
  return (
    typeof candidate.supportsAttemptFencing === "function" &&
    candidate.supportsAttemptFencing() &&
    typeof candidate.completeAttempt === "function" &&
    typeof candidate.failAttempt === "function" &&
    typeof candidate.timeoutAttempt === "function" &&
    typeof candidate.settleTimedOutAttempt === "function" &&
    typeof candidate.resolveIndeterminateTimeout === "function"
  );
}

function isRuntimeTaskReference(candidate: unknown): candidate is RuntimeTaskReference {
  return typeof candidate === "object" && candidate !== null && isFactoryTaskReference(candidate);
}

export class TaskRunner {
  private readonly serviceResolver: TaskRunnerRuntime["serviceResolver"];
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;

  constructor(
    private executionManager: ExecutionManager,
    private registry: TaskRegistry = TaskRegistry.fromMetadata(),
    private logger: ILogger = noopLogger,
    runtime: TaskRunnerRuntime = {},
  ) {
    this.serviceResolver = runtime.serviceResolver;
    this.now = runtime.now ?? (() => Date.now());
    this.schedule =
      runtime.schedule ??
      ((callback, delayMs) => {
        const timeout = setTimeout(callback, delayMs);
        return () => clearTimeout(timeout);
      });
  }

  execute<TReference extends TaskReference>(
    ...args: TaskExecutionArguments<TReference>
  ): Promise<TaskReferenceResult<TReference>>;
  execute(taskId: string, payload: unknown, options?: TaskExecutionOptions): Promise<unknown>;
  async execute(
    taskIdentifier: unknown,
    payload: unknown,
    options: TaskExecutionOptions = {},
  ): Promise<unknown> {
    return (await this.executeTrackedTask(taskIdentifier, payload, options)).result;
  }

  async executeTracked(
    taskId: string,
    payload: unknown,
    options: TaskExecutionOptions = {},
    onExecutionCreated?: (executionId: string) => void,
  ): Promise<TrackedTaskExecution> {
    return this.executeTrackedTask(taskId, payload, options, onExecutionCreated);
  }

  private async executeTrackedTask(
    taskIdentifier: unknown,
    payload: unknown,
    options: TaskExecutionOptions,
    onExecutionCreated?: (executionId: string) => void,
  ): Promise<TrackedTaskExecution> {
    if (typeof taskIdentifier !== "string" && !isRuntimeTaskReference(taskIdentifier)) {
      throw new InvalidTaskReferenceProblem(
        "<unknown>",
        "The task reference was not created by taskRef",
      );
    }

    const taskId = typeof taskIdentifier === "string" ? taskIdentifier : taskIdentifier.name;
    const task = this.registry.get(taskId);
    if (!task) {
      if (typeof taskIdentifier !== "string") {
        throw new InvalidTaskReferenceProblem(
          taskIdentifier.name,
          "The registry does not contain the referenced task metadata",
        );
      }

      throw new TaskNotFoundProblem(taskId);
    }

    if (typeof taskIdentifier !== "string") {
      if (
        task.name !== taskIdentifier.name ||
        task.metadata.name !== taskIdentifier.name ||
        task.target !== taskIdentifier.target ||
        task.methodName !== taskIdentifier.methodName ||
        task.metadata.target !== taskIdentifier.target ||
        task.metadata.methodName !== taskIdentifier.methodName
      ) {
        throw new InvalidTaskReferenceProblem(
          taskIdentifier.name,
          "The registry handler does not match the referenced task metadata",
        );
      }
    }

    const taskOptions = task.metadata.options ?? {};
    const idempotency = await resolveExecutionIdempotency(
      taskId,
      taskOptions.idempotencyKey,
      options.idempotencyKey,
    );
    const execution = await this.executionManager.create({
      type: taskId,
      payload,
      maxAttempts: taskOptions.maxAttempts,
      timeout: taskOptions.timeout,
      idempotencyKey: idempotency.idempotencyKey,
      ...(idempotency.legacyIdempotencyKeys === undefined
        ? {}
        : { legacyIdempotencyKeys: idempotency.legacyIdempotencyKeys }),
      ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    });

    try {
      onExecutionCreated?.(execution.id);
    } catch (error) {
      try {
        this.logger.error("Failed to observe task execution creation", {
          executionId: execution.id,
          callbackError: error,
        });
      } catch (loggingError) {
        recordDiagnosticError(loggingError);
      }
      recordDiagnosticError(error);
    }

    if (
      execution.status === "failed" ||
      execution.status === "cancelled" ||
      execution.status === "timed_out"
    ) {
      throw new TaskExecutionAlreadySettledProblem(
        taskId,
        execution.id,
        execution.status,
        execution.error?.code,
      );
    }

    const replayed = execution.status === "completed";
    const result = replayed
      ? execution.result
      : await this.runExecution(task.target, task.methodName, execution, taskOptions);
    if (options.onCompleted) {
      try {
        void Promise.resolve(options.onCompleted(replayed ? "replayed" : "processed")).catch(
          recordDiagnosticError,
        );
      } catch (error) {
        recordDiagnosticError(error);
      }
    }
    return { executionId: execution.id, result };
  }

  /**
   * Resumes a retrying execution or retries a failed or safely resolved timed-out execution.
   * Indeterminate timeouts require recoverTimeout() before retrying.
   */
  async retry(executionId: string): Promise<unknown> {
    const execution = await this.executionManager.get(executionId);
    const task = this.registry.get(execution.type);
    if (!task) {
      throw new TaskNotFoundProblem(execution.type);
    }

    if (execution.status === "timed_out" && execution.error?.indeterminate === true) {
      throw ExecutionProblems.indeterminateRetryBlocked(
        `Execution '${executionId}' timed out with an indeterminate outcome; inspect external effects and use recoverTimeout for operator recovery`,
      );
    }

    const retryingExecution =
      execution.status === "retrying" ? execution : await this.executionManager.retry(executionId);
    return this.runExecution(
      task.target,
      task.methodName,
      retryingExecution,
      task.metadata.options ?? {},
    );
  }

  /**
   * Records operator recovery for an indeterminate timeout and retries the execution.
   *
   * The reason is retained as audit metadata. Inspect external effects first, then call this method;
   * retry() remains blocked until the attempt-fenced recovery record has been committed.
   */
  async recoverTimeout(executionId: string, reason: string): Promise<unknown> {
    if (!supportsAttemptFencing(this.executionManager)) {
      throw ExecutionProblems.attemptFencingUnsupported(
        `Execution manager cannot recover indeterminate timeout '${executionId}' without atomic attempt fencing`,
      );
    }

    const execution = await this.executionManager.get(executionId);
    await this.executionManager.resolveIndeterminateTimeout(
      { executionId, attempt: execution.attempts },
      reason,
    );
    return this.retry(executionId);
  }

  private async runExecution(
    target: object,
    methodName: string | symbol,
    execution: Execution,
    taskOptions: TaskOptions,
  ): Promise<unknown> {
    const timeoutRetryPolicy: TaskTimeoutRetryPolicy | undefined = taskOptions.timeoutRetry;
    const hasEnforcedTimeout = execution.timeout !== undefined && execution.timeout > 0;
    const attemptManager: ExecutionAttemptManager | undefined =
      hasEnforcedTimeout && supportsAttemptFencing(this.executionManager)
        ? this.executionManager
        : undefined;
    if (hasEnforcedTimeout && !attemptManager) {
      throw ExecutionProblems.attemptFencingUnsupported(
        `Timed task execution '${execution.id}' requires an execution manager with atomic attempt fencing`,
      );
    }

    const startedExecution = await this.executionManager.start(execution.id);
    const attemptToken: ExecutionAttemptToken = {
      executionId: startedExecution.id,
      attempt: startedExecution.attempts,
    };
    const controller = new AbortController();
    const context: TaskExecutionContext = {
      executionId: startedExecution.id,
      attempt: startedExecution.attempts,
      attemptToken,
      signal: controller.signal,
    };
    const timeoutMs = startedExecution.timeout;
    const deadline =
      timeoutMs !== undefined && timeoutMs > 0 && startedExecution.startedAt !== undefined
        ? startedExecution.startedAt.getTime() + timeoutMs
        : undefined;
    const timeoutProblem =
      deadline === undefined || timeoutMs === undefined
        ? undefined
        : new TaskExecutionTimeoutProblem(
            startedExecution.id,
            timeoutMs,
            timeoutRetryPolicy === "idempotent" || timeoutRetryPolicy === "fenced",
          );
    const declaredOverlapSafe =
      timeoutRetryPolicy === "idempotent" || timeoutRetryPolicy === "fenced";
    let timeoutClaimed = false;
    let handlerSettled = false;
    let handlerReturned = false;
    let settlementScheduled = false;
    let handlerPromise: Promise<unknown> | undefined;
    let timeoutCommit: Promise<Execution> | undefined;
    let cancelTimeout: (() => void) | undefined;
    let triggerTimeout: (() => void) | undefined;
    const settleTimedOutAttempt = (): void => {
      handlerSettled = true;
      if (
        !attemptManager ||
        declaredOverlapSafe ||
        !timeoutClaimed ||
        timeoutCommit === undefined ||
        settlementScheduled
      ) {
        return;
      }
      settlementScheduled = true;
      void timeoutCommit
        .then(() => attemptManager.settleTimedOutAttempt(attemptToken))
        .catch((error: unknown) => {
          if (
            typeof error !== "object" ||
            error === null ||
            !("code" in error) ||
            error.code !== "execution/attempt-fence-conflict"
          ) {
            recordDiagnosticError(error);
          }
        });
    };
    const timeoutPromise =
      timeoutProblem === undefined || deadline === undefined
        ? undefined
        : new Promise<never>((_resolve, reject) => {
            triggerTimeout = () => {
              if (timeoutClaimed) return;
              timeoutClaimed = true;
              timeoutCommit = this.claimTimeout(
                attemptManager,
                attemptToken,
                declaredOverlapSafe || handlerPromise === undefined,
              );
              if (handlerSettled) settleTimedOutAttempt();
              controller.abort(timeoutProblem);
              void timeoutCommit.then(
                (timedOut) =>
                  reject(
                    new TaskExecutionTimeoutProblem(
                      startedExecution.id,
                      timeoutProblem.timeoutMs,
                      timedOut.error?.retryable === true,
                    ),
                  ),
                reject,
              );
            };
            const scheduleTimeout = () => {
              const remaining = deadline - this.now();
              if (remaining <= 0) {
                triggerTimeout?.();
                return;
              }

              cancelTimeout = this.schedule(
                scheduleTimeout,
                Math.min(remaining, MAX_TIMER_DELAY_MS),
              );
            };
            scheduleTimeout();
          });

    try {
      const instance = this.createInstance(target) as Record<string | symbol, unknown>;
      if (deadline !== undefined && this.now() >= deadline) {
        triggerTimeout?.();
        return await timeoutPromise;
      }

      const method = instance[methodName] as (
        payload: unknown,
        context: TaskExecutionContext,
      ) => unknown;
      handlerPromise = Promise.resolve().then(() =>
        method.call(instance, startedExecution.payload, context),
      );
      if (attemptManager && !declaredOverlapSafe) {
        void handlerPromise.then(settleTimedOutAttempt, settleTimedOutAttempt);
      }
      const result = await (timeoutPromise
        ? Promise.race([handlerPromise, timeoutPromise])
        : handlerPromise);

      if (timeoutClaimed && timeoutPromise !== undefined) {
        return await timeoutPromise;
      }

      handlerReturned = true;
      cancelTimeout?.();

      try {
        if (attemptManager) {
          await attemptManager.completeAttempt(attemptToken, result);
        } else {
          await this.executionManager.complete(startedExecution.id, result);
        }
      } catch (error) {
        const current = await this.executionManager.get(startedExecution.id);
        if (current.status === "timed_out" && timeoutProblem !== undefined) {
          throw new TaskExecutionTimeoutProblem(
            startedExecution.id,
            timeoutProblem.timeoutMs,
            current.error?.retryable === true,
          );
        }
        throw error;
      }
      return result;
    } catch (error) {
      cancelTimeout?.();
      if (timeoutClaimed && timeoutPromise !== undefined) {
        return await timeoutPromise;
      }

      if (error instanceof TaskExecutionTimeoutProblem) {
        throw error;
      }

      if (handlerReturned) {
        throw error;
      }

      if (deadline !== undefined && this.now() >= deadline && triggerTimeout !== undefined) {
        triggerTimeout();
        return await timeoutPromise;
      }

      const taskError = normalizeThrownError(error);
      let retryable = false;
      try {
        retryable = isTaskErrorRetryable(taskError, taskOptions.isRetryable);
      } catch (retryabilityError) {
        recordDiagnosticError(retryabilityError);
      }
      const executionError = {
        message: taskError.message,
        retryable,
        code: "code" in taskError ? String(taskError.code) : undefined,
        stack: taskError.stack,
      };

      try {
        if (attemptManager) {
          await attemptManager.failAttempt(attemptToken, executionError);
        } else {
          await this.executionManager.fail(startedExecution.id, executionError);
        }
      } catch (transitionError) {
        let current: Execution;
        try {
          current = await this.executionManager.get(startedExecution.id);
        } catch (reconciliationError) {
          this.reportFailureRecordingError(
            startedExecution.id,
            taskError,
            transitionError,
            reconciliationError,
          );
          throw taskError;
        }
        if (current.status === "timed_out" && timeoutProblem !== undefined) {
          throw new TaskExecutionTimeoutProblem(
            startedExecution.id,
            timeoutProblem.timeoutMs,
            current.error?.retryable === true,
          );
        }
        this.reportFailureRecordingError(startedExecution.id, taskError, transitionError);
        throw taskError;
      }
      throw taskError;
    }
  }

  private reportFailureRecordingError(
    executionId: string,
    taskError: Error,
    recordingError: unknown,
    reconciliationError?: unknown,
  ): void {
    attachFailureRecordingCause(taskError, recordingError);

    try {
      this.logger.error("Failed to record task execution failure", {
        executionId,
        taskError,
        recordingError,
        ...(reconciliationError === undefined ? {} : { reconciliationError }),
      });
    } catch (loggingError) {
      recordDiagnosticError(loggingError);
    }

    for (const diagnosticError of [recordingError, reconciliationError]) {
      if (diagnosticError === undefined) continue;
      recordDiagnosticError(diagnosticError);
    }
  }

  private async claimTimeout(
    attemptManager: ExecutionAttemptManager | undefined,
    attemptToken: ExecutionAttemptToken,
    retryable: boolean,
  ): Promise<Execution> {
    if (!attemptManager) {
      throw ExecutionProblems.attemptFencingUnsupported(
        `Timed task execution '${attemptToken.executionId}' requires an execution manager with atomic attempt fencing`,
      );
    }

    try {
      return await attemptManager.timeoutAttempt(attemptToken, { retryable });
    } catch (error) {
      const current = await this.executionManager.get(attemptToken.executionId);
      if (current.status === "timed_out") {
        return current;
      }
      throw error;
    }
  }

  private createInstance(target: object): object {
    if (typeof target === "function") {
      try {
        if (!this.serviceResolver) {
          throw new TaskRunnerDIFailureProblem(
            target.name || "Unknown",
            "An application serviceResolver is required for class task targets",
          );
        }
        return this.serviceResolver(target as Constructor<object>);
      } catch (error) {
        const targetName = target.name || "Unknown";
        this.logger.warn("DI resolution failed while creating task instance", {
          target: targetName,
          error: error instanceof Error ? error.message : String(error),
        });
        recordError(error);
        throw new TaskRunnerDIFailureProblem(
          targetName,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return target;
  }
}
