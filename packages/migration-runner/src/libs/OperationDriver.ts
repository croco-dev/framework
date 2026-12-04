import { Problem, ProblemCategory } from "@croco/problems-core";

export type OperationMode = "transactional" | "nonTransactional" | "async";

export type MigrationOperation<Condition = unknown> = {
  readonly id: string;
  readonly artifactHash: string;
  readonly target: string;
  readonly owner: string;
  readonly dependencies: readonly string[];
  readonly mode: OperationMode;
  readonly preconditions: Condition;
  readonly postconditions: Condition;
  readonly recovery: "rollback" | "forward-fix" | "manual-reconcile";
};

/** Every receipt carries the plan ID, operation ID, expected artifact hash, and attempt number. */
export type OperationReceipt = {
  readonly planId: string;
  readonly operationId: string;
  readonly expectedHash: string;
  readonly attempt: number;
  readonly providerRef?: string;
} & (
  | { readonly state: "verified"; readonly verifiedAt: string }
  | {
      readonly state: "planned" | "submitted" | "failed" | "indeterminate";
      readonly reason?: string;
    }
);

export interface OperationDriver<Condition = unknown> {
  readonly modes: readonly OperationMode[];
  applyOrReconcile(
    planId: string,
    operation: MigrationOperation<Condition>,
    signal?: AbortSignal,
  ): Promise<OperationReceipt>;
}

export type OperationPlan<Condition = unknown> = {
  readonly id: string;
  readonly operations: readonly MigrationOperation<Condition>[];
};

export type OperationPlanResult = {
  readonly state: "verified" | "incomplete" | "cancelled";
  readonly receipts: readonly OperationReceipt[];
};

export class OperationPlanProblem extends Problem {
  readonly code = "migration-runner/operation-plan";
  readonly category = ProblemCategory.Conflict;

  constructor(readonly reason: string) {
    super(undefined, undefined, "The reviewed operation plan could not proceed.", {
      extensions: { reason },
    });
  }
}

export async function applyOperationPlan<Condition>(
  plan: OperationPlan<Condition>,
  driver: OperationDriver<Condition>,
  signal?: AbortSignal,
): Promise<OperationPlanResult> {
  const orderedIds = new Set<string>();
  for (const operation of plan.operations) {
    if (orderedIds.has(operation.id) || operation.dependencies.some((id) => !orderedIds.has(id)))
      throw new OperationPlanProblem("invalid-operation-order");
    if (!driver.modes.includes(operation.mode))
      throw new OperationPlanProblem("unsupported-operation-mode");
    orderedIds.add(operation.id);
  }

  const receipts: OperationReceipt[] = [];
  for (const operation of plan.operations) {
    if (signal?.aborted) return { state: "cancelled", receipts };
    const receipt = await driver.applyOrReconcile(plan.id, operation, signal);
    if (
      receipt.planId !== plan.id ||
      receipt.operationId !== operation.id ||
      receipt.expectedHash !== operation.artifactHash ||
      !Number.isSafeInteger(receipt.attempt) ||
      receipt.attempt < 1 ||
      (receipt.state === "verified" && !Number.isFinite(Date.parse(receipt.verifiedAt)))
    )
      throw new OperationPlanProblem("invalid-operation-receipt");
    receipts.push(receipt);
    if (signal?.aborted) return { state: "cancelled", receipts };
    if (receipt.state !== "verified") return { state: "incomplete", receipts };
  }
  return { state: "verified", receipts };
}
