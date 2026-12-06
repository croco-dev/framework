import { Problem, ProblemCategory } from "@croco/problems-core";

const MAX_NATIVE_TIMER_DELAY_MS = 2_147_483_647;

export class RateLimitKeyBuilderProblem extends Problem {
  readonly code = "RATE_LIMIT_KEY_BUILDER_ERROR";
  readonly category = ProblemCategory.InternalServerError;

  // biome-ignore lint/complexity/noUselessConstructor: Problem 클래스의 protected constructor 호출 필요
  constructor(detail: string) {
    super(undefined, undefined, detail);
  }
}

export class RateLimitWindowProblem extends Problem {
  readonly code = "RATE_LIMIT_WINDOW_ERROR";
  readonly category = ProblemCategory.BadRequest;

  // biome-ignore lint/complexity/noUselessConstructor: Problem 클래스의 protected constructor 호출 필요
  constructor(detail: string) {
    super(undefined, undefined, detail);
  }
}

export class RateLimitPruneIntervalProblem extends Problem {
  constructor(value: number) {
    super(
      "ratelimit/prune-interval",
      ProblemCategory.ValidationError,
      `Rate limit prune interval must be a finite delay no greater than ${MAX_NATIVE_TIMER_DELAY_MS}ms; received '${String(value)}'.`,
      {
        extensions: {
          maxDelayMs: MAX_NATIVE_TIMER_DELAY_MS,
          value: String(value),
        },
      },
    );
  }
}

export class RateLimitRefundUnsupportedProblem extends Problem {
  constructor() {
    super(
      "RATE_LIMIT_REFUND_UNSUPPORTED",
      ProblemCategory.InternalServerError,
      "Rate limit store does not support refunding a consumed request.",
    );
  }
}

export class RateLimitUnexpectedPolicyProblem extends Problem {
  readonly code = "ratelimit-core/unexpected-policy";
  readonly category = ProblemCategory.InternalServerError;

  constructor(source: "decorator" | "policy", value: never) {
    super(undefined, undefined, `Unexpected rate-limit ${source} value: ${String(value)}`);
  }
}

export class RateLimitDuplicateDefaultPolicyProblem extends Problem {
  constructor(policyName: string, firstClassName: string, secondClassName: string) {
    super(
      "ratelimit-core/duplicate-default-policy",
      ProblemCategory.ValidationError,
      `Default rate-limit policy '${policyName}' is already declared by ${firstClassName}; ${secondClassName} must specify an explicit @RateLimit({ policy: '...' }).`,
      { extensions: { policyName, firstClassName, secondClassName } },
    );
  }
}

const POLICY_CONFIGURATION_PROBLEM = Symbol.for("@croco/ratelimit-core/policy-configuration");

/** A policy configuration error that must propagate even when a store can fail open. */
export abstract class RateLimitPolicyConfigurationProblem extends Problem {
  static {
    Object.defineProperty(this.prototype, POLICY_CONFIGURATION_PROBLEM, { value: true });
  }
}

export function isRateLimitPolicyConfigurationProblem(error: unknown): boolean {
  return (
    error instanceof Error &&
    POLICY_CONFIGURATION_PROBLEM in error &&
    error[POLICY_CONFIGURATION_PROBLEM] === true
  );
}

export class RateLimitPolicyProblem extends RateLimitPolicyConfigurationProblem {
  constructor(field: string, value: unknown, requirement: string) {
    super(
      "ratelimit/invalid-policy",
      ProblemCategory.ValidationError,
      `Rate limit policy ${field} ${requirement}; received '${String(value)}'.`,
      { extensions: { field, value: String(value) } },
    );
  }
}
