import { requirePlanInput } from "./libs/planArtifacts";
import { applyPostgresOperationPlan } from "./libs/postgresOperationDriver";
import { readPostgresOperationPlan } from "./libs/postgresOperationPlan";
import type { OperationPlanResult } from "@croco/migration-runner";
import type { ConnectionRef } from "./libs/types";

export async function applyPostgresDataPlan(options: {
  readonly workspace: string;
  readonly plan: string;
  readonly approvedHash: string;
  readonly connection: (ref: ConnectionRef) => string | undefined;
  readonly signal?: AbortSignal;
}): Promise<OperationPlanResult> {
  const plan = await readPostgresOperationPlan(
    options.workspace,
    options.plan,
    options.approvedHash,
  );
  requirePlanInput(!options.signal?.aborted, "apply-cancelled");
  const connectionString = options.connection({ id: plan.connection, env: plan.environment });
  requirePlanInput(connectionString, "missing-apply-connection");
  return applyPostgresOperationPlan(plan, connectionString, options.signal);
}
