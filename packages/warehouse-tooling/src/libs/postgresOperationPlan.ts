import { basename } from "node:path";
import { hash, hashText } from "./artifactHash";
import {
  parsePlanJson,
  readPlanArtifact,
  readWorkspaceDataArtifacts,
  requirePlanInput,
} from "./planArtifacts";
import { managedPostgresObjects } from "./postgresInspection";
import type { ChangePlan } from "./changePlan";
import type { ManagedPostgresObject, PostgresApplyTarget } from "./postgresInspection";
import type { MigrationOperation, OperationPlan } from "@croco/migration-runner";

type IndexTarget = { readonly schema: string; readonly table: string; readonly name: string };
type HistoryEntry = {
  readonly planId: string;
  readonly operationId: string;
  readonly expectedHash: string;
  readonly artifact: string;
  readonly state: "verified" | "failed";
};

export type PostgresOperation = MigrationOperation<string> & {
  readonly artifact: string;
  readonly workspacePath: string;
  readonly sql: string;
  readonly index?: IndexTarget;
};

export type PostgresOperationPlan = Omit<OperationPlan<string>, "operations"> & {
  readonly operations: readonly PostgresOperation[];
  readonly history: readonly HistoryEntry[];
  readonly objects: readonly ManagedPostgresObject[];
  readonly connection: string;
  readonly environment: string;
  readonly target: PostgresApplyTarget;
};

const DIGEST = /^[a-f0-9]{64}$/;
export const POSTGRES_RECEIPT_TABLE = "croco_data_operation_receipts";
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const CONCURRENT_INDEX =
  /^ *CREATE +(?:UNIQUE +)?INDEX +CONCURRENTLY +([a-z_][a-z0-9_]*) +ON +([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*) *\( *[a-z_][a-z0-9_]*(?: *, *[a-z_][a-z0-9_]*)* *\) *;? *$/i;

type OperationFile = Omit<PostgresOperation, "sql" | "index" | "workspacePath">;
type ExecutionFile = {
  readonly formatVersion: 1;
  readonly changePlan: string;
  readonly changePlanId: string;
  readonly baseline: string;
  readonly desired: string;
  readonly operations: readonly OperationFile[];
  readonly history: readonly HistoryEntry[];
  readonly target: PostgresApplyTarget;
};

export async function readPostgresOperationPlan(
  workspace: string,
  file: string,
  approvedHash: string,
): Promise<PostgresOperationPlan> {
  const input = await readPlanArtifact(workspace, file);
  requirePlanInput(
    DIGEST.test(approvedHash) && hashText(input) === approvedHash,
    "approval-hash-mismatch",
  );
  const plan = parsePlanJson(input) as ExecutionFile;
  requirePlanInput(
    plan?.formatVersion === 1 &&
      typeof plan.changePlan === "string" &&
      plan.target &&
      [plan.target.endpoint, plan.target.database, plan.target.owner].every(
        (value) => typeof value === "string" && DIGEST.test(value),
      ) &&
      Array.isArray(plan.operations) &&
      plan.operations.length > 0 &&
      Array.isArray(plan.history),
    "invalid-execution-plan",
  );
  const saved = await readPlanArtifact(workspace, plan.changePlan);
  const changePlan = parsePlanJson(saved) as ChangePlan;
  requirePlanInput(changePlan?.formatVersion === 1, "invalid-change-plan");
  const { id, ...body } = changePlan;
  requirePlanInput(
    DIGEST.test(id) &&
      plan.changePlanId === id &&
      hash(body) === id &&
      DIGEST.test(changePlan.baselineFingerprints?.manifest) &&
      DIGEST.test(changePlan.desiredManifestHash) &&
      (changePlan.schemaState === "matches-baseline" || changePlan.schemaState === "drift") &&
      changePlan.actualSchemaHash === changePlan.baselineFingerprints.schema &&
      typeof changePlan.desiredSchemaHash === "string" &&
      DIGEST.test(changePlan.desiredSchemaHash) &&
      changePlan.toolchainRefs?.planner === "1",
    "unverified-change-plan",
  );
  const [baseline, desired] = await Promise.all([
    readWorkspaceDataArtifacts(workspace, plan.baseline, changePlan.baselineFingerprints.manifest),
    readWorkspaceDataArtifacts(workspace, plan.desired, changePlan.desiredManifestHash),
  ]);
  requirePlanInput(
    changePlan.toolchainRefs.baselineCompiler === baseline.manifest.compilerVersion &&
      changePlan.toolchainRefs.desiredCompiler === desired.manifest.compilerVersion &&
      changePlan.toolchainRefs.baselineProvider === baseline.manifest.providerVersion &&
      changePlan.toolchainRefs.desiredProvider === desired.manifest.providerVersion,
    "unverified-change-plan",
  );
  requirePlanInput(
    Array.isArray(changePlan.nativeOperations) &&
      Array.isArray(changePlan.drift) &&
      !changePlan.drift.length &&
      Array.isArray(changePlan.backfillRequirements) &&
      !changePlan.backfillRequirements.length &&
      Array.isArray(changePlan.destructiveChanges) &&
      !changePlan.destructiveChanges.length &&
      Array.isArray(changePlan.validationSteps) &&
      changePlan.validationSteps.every(
        (step) =>
          step === "review-migration-ownership-and-artifacts" ||
          step === "reconcile-managed-schema",
      ) &&
      changePlan.nativeOperations.every(
        (operation) =>
          operation?.owner === "warehouse" && operation.disposition === "review-generated-sql",
      ),
    "external-or-manual-migration-required",
  );
  const connection = changePlan.connection;
  const environment = desired.manifest.connections.find((ref) => ref.id === connection)?.env;
  requirePlanInput(
    environment &&
      baseline.manifest.connections.find((ref) => ref.id === connection)?.env === environment,
    "invalid-plan-connection",
  );
  const objects = managedPostgresObjects([baseline.manifest, desired.manifest], connection);
  requirePlanInput(
    objects.length > 0 && hash(objects) === hash(changePlan.managedOwners),
    "invalid-plan-owner",
  );
  requirePlanInput(
    objects.every(({ schema, table }) => schema !== "public" || table !== POSTGRES_RECEIPT_TABLE),
    "reserved-operation-history-relation",
  );
  const nativeArtifacts = new Set(changePlan.nativeOperations.map(({ artifact }) => artifact));
  const occupiedIds = new Set<string>();
  const occupiedHashes = new Set<string>();
  const claim = (operationId: unknown, expectedHash: unknown) => {
    requirePlanInput(
      typeof operationId === "string" &&
        IDENTIFIER.test(operationId) &&
        !occupiedIds.has(operationId) &&
        typeof expectedHash === "string" &&
        DIGEST.test(expectedHash) &&
        !occupiedHashes.has(expectedHash),
      "invalid-operation-identity",
    );
    occupiedIds.add(operationId);
    occupiedHashes.add(expectedHash);
  };
  const history: PostgresOperationPlan["history"][number][] = [];
  const historyIdentities = new Set<string>();
  for (const entry of plan.history) {
    requirePlanInput(
      entry &&
        typeof entry.planId === "string" &&
        DIGEST.test(entry.planId) &&
        typeof entry.operationId === "string" &&
        IDENTIFIER.test(entry.operationId) &&
        typeof entry.expectedHash === "string" &&
        DIGEST.test(entry.expectedHash) &&
        (entry.state === "verified" || entry.state === "failed"),
      "invalid-history-entry",
    );
    const key = `${entry.planId}/${entry.operationId}`;
    requirePlanInput(!historyIdentities.has(key), "invalid-history-entry");
    historyIdentities.add(key);
    if (entry.state === "verified") claim(entry.operationId, entry.expectedHash);
    const sql = await readPlanArtifact(workspace, entry.artifact);
    requirePlanInput(hashText(sql) === entry.expectedHash, "history-artifact-drift");
    history.push(entry);
  }
  const operations: PostgresOperation[] = [];
  let expectedSnapshot = changePlan.baselineFingerprints.schema;
  const operationIds = new Set<string>();
  for (const operation of plan.operations) {
    claim(operation?.id, operation?.artifactHash);
    requirePlanInput(
      operation.target === connection &&
        operation.owner === "warehouse" &&
        operation.preconditions === expectedSnapshot &&
        typeof operation.postconditions === "string" &&
        DIGEST.test(operation.postconditions) &&
        operation.preconditions !== operation.postconditions &&
        Array.isArray(operation.dependencies) &&
        operation.dependencies.every((dependency: string) => operationIds.has(dependency)),
      "invalid-operation-conditions",
    );
    expectedSnapshot = operation.postconditions;
    operationIds.add(operation.id);
    if (operation.mode === "transactional") {
      requirePlanInput(
        operation.recovery === "rollback" &&
          typeof operation.artifact === "string" &&
          operation.artifact.startsWith("desired/migrations/") &&
          nativeArtifacts.delete(operation.artifact),
        "invalid-transactional-artifact",
      );
      const path = operation.artifact.slice("desired/".length);
      requirePlanInput(
        operation.id === basename(path, ".sql") &&
          desired.manifest.artifacts[path] === operation.artifactHash &&
          changePlan.artifactHashes[operation.artifact] === operation.artifactHash,
        "invalid-transactional-artifact",
      );
      const workspacePath = `${plan.desired}/${path}`;
      const sql = await readPlanArtifact(workspace, workspacePath);
      requirePlanInput(hashText(sql) === operation.artifactHash, "artifact-hash-mismatch");
      operations.push({ ...operation, workspacePath, sql });
    } else {
      requirePlanInput(
        operation.mode === "nonTransactional" && operation.recovery === "manual-reconcile",
        "unsupported-operation-mode",
      );
      requirePlanInput(
        operation.artifact === `operations/${operation.id}.sql`,
        "invalid-index-artifact",
      );
      const sql = await readPlanArtifact(workspace, operation.artifact);
      requirePlanInput(hashText(sql) === operation.artifactHash, "artifact-hash-mismatch");
      // Normalize PostgreSQL lexer whitespace for matching and keep the reviewed SQL unchanged.
      const match = CONCURRENT_INDEX.exec(sql.replace(/[\t\n\r\f\v]/g, " "));
      requirePlanInput(
        match && match.slice(1, 4).every((member) => member.length <= 63),
        "unsupported-index-statement",
      );
      const [, name, schema, table] = match.map((value) => value.toLowerCase());
      requirePlanInput(
        objects.some(
          (object) =>
            object.schema === schema && object.table === table && object.owner === "warehouse",
        ),
        "invalid-index-target",
      );
      operations.push({
        ...operation,
        workspacePath: operation.artifact,
        sql,
        index: { name, schema, table },
      });
    }
  }
  requirePlanInput(
    !nativeArtifacts.size && expectedSnapshot === changePlan.desiredSchemaHash,
    "incomplete-execution-plan",
  );
  return {
    id: approvedHash,
    operations,
    history,
    objects,
    connection,
    environment,
    target: plan.target,
  };
}
