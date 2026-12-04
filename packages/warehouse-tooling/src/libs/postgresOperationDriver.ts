import { applyOperationPlan, OperationPlanProblem } from "@croco/migration-runner";
import { hash } from "./artifactHash";
import { checkedSnapshot } from "./changePlan";
import { DataConfigProblem } from "./DataConfigProblem";
import { requirePlanInput } from "./planArtifacts";
import { readPostgresPlanSnapshot, withPostgresPlanClient } from "./postgresInspection";
import { POSTGRES_RECEIPT_TABLE } from "./postgresOperationPlan";
import type {
  OperationDriver,
  OperationPlanResult,
  OperationReceipt,
} from "@croco/migration-runner";
import type { Client } from "pg";
import type { PostgresSchemaSnapshot } from "./postgresInspection";
import type { PostgresOperation, PostgresOperationPlan } from "./postgresOperationPlan";

type PersistedState = "planned" | "submitted" | "verified" | "failed";
type ReceiptRow = {
  readonly plan_id: string;
  readonly operation_id: string;
  readonly artifact: string;
  readonly expected_hash: string;
  readonly state: PersistedState;
  readonly attempt: number;
  readonly verified_at: Date | null;
  readonly owned_relations: Readonly<Record<string, string>>;
};

const TABLE = `public.${POSTGRES_RECEIPT_TABLE}`;
const relationKey = (relation: { schema: string; table: string }) =>
  JSON.stringify([relation.schema, relation.table]);
const receiptKey = (plan: string, operation: string) => `${plan}/${operation}`;

function transactionalSql(sql: string): string {
  // PostgreSQL's procedural EXECUTE runs the original SQL through SPI, which
  // rejects transaction commands in the artifact. The runner owns COMMIT.
  let inner = "$croco_artifact$";
  while (sql.includes(inner)) inner = `${inner.slice(0, -1)}_$`;
  const body = `BEGIN EXECUTE ${inner}${sql}${inner}; END;`;
  let outer = "$croco_operation$";
  while (body.includes(outer)) outer = `${outer.slice(0, -1)}_$`;
  return `DO ${outer}${body}${outer}`;
}

function receipt(
  row: ReceiptRow,
  state: OperationReceipt["state"] = row.state,
  reason?: string,
): OperationReceipt {
  const identity = {
    planId: row.plan_id,
    operationId: row.operation_id,
    expectedHash: row.expected_hash,
    attempt: row.attempt,
  };
  if (state !== "verified") return { ...identity, state, ...(reason ? { reason } : {}) };
  requirePlanInput(row.verified_at instanceof Date, "invalid-operation-history");
  return { ...identity, state, verifiedAt: row.verified_at.toISOString() };
}

class PostgresOperationDriver implements OperationDriver<string> {
  readonly modes = ["transactional", "nonTransactional"] as const;
  private readonly current = new Map<string, ReceiptRow>();
  private readonly operations: ReadonlyMap<string, PostgresOperation>;
  private readonly warehouseRelations: ReadonlySet<string>;
  private readonly owned = new Map<string, string>();

  constructor(
    private readonly db: Client,
    private readonly plan: PostgresOperationPlan,
  ) {
    this.operations = new Map(plan.operations.map((operation) => [operation.id, operation]));
    this.warehouseRelations = new Set(
      plan.objects.filter((object) => object.owner === "warehouse").map(relationKey),
    );
  }

  private snapshot(): Promise<PostgresSchemaSnapshot> {
    return readPostgresPlanSnapshot(this.db, this.plan.objects, this.plan.connection, false);
  }

  private fingerprint(snapshot: PostgresSchemaSnapshot): string {
    return hash(checkedSnapshot(snapshot, this.plan.connection, this.plan.objects));
  }

  private async identities(): Promise<Map<string, { oid: string; created: boolean }>> {
    const { rows } = await this.db.query<{
      schema: string;
      table: string;
      oid: string;
      created: boolean;
    }>(
      `SELECT n.nspname AS schema, r.relname AS "table", r.oid::text AS oid,
         coalesce(dependency.xmin = pg_current_xact_id_if_assigned()::xid, false) AS created
       FROM jsonb_to_recordset($1::jsonb) AS requested(schema text, "table" text)
       JOIN pg_namespace n ON n.nspname = requested.schema
       JOIN pg_class r ON r.relnamespace = n.oid AND r.relname = requested."table"
       LEFT JOIN pg_depend dependency ON dependency.classid = 'pg_type'::regclass
         AND dependency.objid = r.reltype AND dependency.refclassid = 'pg_class'::regclass
         AND dependency.refobjid = r.oid AND dependency.deptype = 'i'`,
      [JSON.stringify(this.plan.objects.filter((object) => object.owner === "warehouse"))],
    );
    return new Map(rows.map((row) => [relationKey(row), row]));
  }

  private async verifyRelations(allowCreated = false): Promise<Record<string, string>> {
    const actual = await this.identities();
    for (const [key, oid] of this.owned) {
      if (this.warehouseRelations.has(key))
        requirePlanInput(actual.get(key)?.oid === oid, "warehouse-relation-identity-drift");
    }
    const created: [string, string][] = [];
    for (const [key, relation] of actual) {
      if (this.owned.has(key)) continue;
      // The row type's internal dependency is created with the table. Updates
      // to pg_class on an existing table cannot confer migration ownership.
      requirePlanInput(allowCreated && relation.created, "warehouse-history-adoption-required");
      created.push([key, relation.oid]);
    }
    return Object.fromEntries(created);
  }

  private async ledger(): Promise<boolean> {
    const { rows } = await this.db.query<{ safe: boolean }>(
      `SELECT relkind = 'r' AND relpersistence = 'p'
         AND pg_get_userbyid(relowner) = current_user
         AND relrowsecurity AND NOT relforcerowsecurity AND NOT relhasrules AND NOT relhassubclass
         AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = r.oid)
         AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.oid AND NOT t.tgisinternal)
         AND NOT EXISTS (
           SELECT 1 FROM aclexplode(coalesce(r.relacl, acldefault('r', r.relowner))) a
           WHERE a.grantee <> r.relowner
         )
         AND NOT EXISTS (
           SELECT 1 FROM pg_attribute col CROSS JOIN LATERAL aclexplode(col.attacl) a
           WHERE col.attrelid = r.oid AND a.grantee <> r.relowner
         ) AS safe
       FROM pg_class r WHERE oid = to_regclass($1)`,
      [TABLE],
    );
    if (!rows.length) return false;
    requirePlanInput(rows[0]?.safe, "invalid-operation-history-access");
    return true;
  }

  private async initializeLedger(): Promise<void> {
    await this.db.query("BEGIN");
    try {
      await this.db.query(`CREATE TABLE ${TABLE} (
        plan_id text NOT NULL,
        operation_id text NOT NULL,
        artifact text NOT NULL,
        expected_hash text NOT NULL,
        state text NOT NULL CHECK (state IN ('planned', 'submitted', 'verified', 'failed')),
        attempt integer NOT NULL CHECK (attempt > 0),
        verified_at timestamptz,
        owned_relations jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(owned_relations) = 'object'),
        PRIMARY KEY (plan_id, operation_id),
        CHECK ((state = 'verified') = (verified_at IS NOT NULL))
      )`);
      await this.db.query(`CREATE UNIQUE INDEX ON ${TABLE} (operation_id) WHERE state <> 'failed'`);
      await this.db.query(
        `CREATE UNIQUE INDEX ON ${TABLE} (expected_hash) WHERE state <> 'failed'`,
      );
      await this.db.query(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY`);
      // A newly created table may inherit application grants through default
      // privileges. Remove them only from this runner-owned receipt table.
      const { rows } = await this.db.query<{ role: string }>(
        `SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS role
         FROM pg_class r CROSS JOIN LATERAL aclexplode(r.relacl) a
         WHERE r.oid = to_regclass($1) AND a.grantee <> r.relowner`,
        [TABLE],
      );
      for (const grant of rows)
        await this.db.query(`REVOKE ALL ON TABLE ${TABLE} FROM ${grant.role}`);
      requirePlanInput(await this.ledger(), "invalid-operation-history-access");
    } catch (error) {
      await this.db.query("ROLLBACK");
      throw error;
    }
    await this.db.query("COMMIT");
  }

  async prepare(): Promise<void> {
    // A session-level database-scoped lock also covers the commits that occur
    // inside CREATE INDEX CONCURRENTLY. Disconnect releases it on the server.
    const lock = await this.db.query<{ acquired: boolean; owner: string }>(
      "SELECT pg_try_advisory_lock(246180243, 2861) AS acquired, current_user AS owner",
    );
    const authority = lock.rows[0];
    requirePlanInput(authority?.acquired, "target-migration-in-progress");
    const hasLedger = await this.ledger();
    const snapshot = await this.snapshot();
    const physicalOwner = JSON.stringify(["owner"]);
    const warehouseObjects = snapshot.objects.filter((item) =>
      this.warehouseRelations.has(relationKey(item)),
    );
    requirePlanInput(
      warehouseObjects.every(
        (item) =>
          item.state === "missing" || item.attributes[physicalOwner] === hash(authority.owner),
      ),
      "warehouse-owner-mismatch",
    );
    if (!hasLedger) {
      requirePlanInput(
        !this.plan.history.length && warehouseObjects.every((item) => item.state === "missing"),
        "warehouse-history-adoption-required",
      );
      requirePlanInput(
        this.fingerprint(snapshot) === this.plan.operations[0]?.preconditions,
        "operation-baseline-mismatch",
      );
      await this.initializeLedger();
      return;
    }
    const past = new Map(
      this.plan.history.map((record) => [receiptKey(record.planId, record.operationId), record]),
    );
    const { rows } = await this.db.query<ReceiptRow>(
      `SELECT plan_id, operation_id, artifact, expected_hash, state, attempt, verified_at, owned_relations FROM ${TABLE}`,
    );
    for (const row of rows) {
      const current = this.operations.get(row.operation_id);
      if (row.plan_id === this.plan.id && current) {
        requirePlanInput(
          row.artifact === current.workspacePath && row.expected_hash === current.artifactHash,
          "invalid-operation-history",
        );
        this.current.set(current.id, row);
      } else {
        const key = receiptKey(row.plan_id, row.operation_id);
        const historical = past.get(key);
        requirePlanInput(
          historical &&
            row.state === historical.state &&
            row.artifact === historical.artifact &&
            row.expected_hash === historical.expectedHash,
          "operation-history-drift",
        );
        past.delete(key);
      }
      if (row.state === "verified") {
        requirePlanInput(
          row.verified_at instanceof Date &&
            Number.isFinite(row.verified_at.getTime()) &&
            row.owned_relations &&
            typeof row.owned_relations === "object" &&
            !Array.isArray(row.owned_relations),
          "invalid-operation-history",
        );
        for (const [key, oid] of Object.entries(row.owned_relations)) {
          requirePlanInput(
            typeof oid === "string" && /^\d+$/.test(oid) && !this.owned.has(key),
            "invalid-operation-history",
          );
          this.owned.set(key, oid);
        }
      }
    }
    requirePlanInput(!past.size, "operation-history-drift");
    await this.verifyRelations();
    let mayHaveReceipt = true;
    for (const operation of this.plan.operations) {
      const recorded = this.current.get(operation.id);
      requirePlanInput(!recorded || mayHaveReceipt, "invalid-operation-history-order");
      mayHaveReceipt = recorded?.state === "verified";
    }
  }

  private async record(
    operation: PostgresOperation,
    state: PersistedState,
    attempt: number,
    ownedRelations: Readonly<Record<string, string>> = {},
  ): Promise<ReceiptRow> {
    const { rows } = await this.db.query<ReceiptRow>(
      `INSERT INTO ${TABLE} AS history
         (plan_id, operation_id, artifact, expected_hash, state, attempt, verified_at, owned_relations)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $5 = 'verified' THEN clock_timestamp() END, $7)
       ON CONFLICT (plan_id, operation_id) DO UPDATE SET state = excluded.state, attempt = excluded.attempt,
         verified_at = excluded.verified_at, owned_relations = excluded.owned_relations
       WHERE history.plan_id = excluded.plan_id AND history.artifact = excluded.artifact
         AND history.expected_hash = excluded.expected_hash
       RETURNING *`,
      [
        this.plan.id,
        operation.id,
        operation.workspacePath,
        operation.artifactHash,
        state,
        attempt,
        ownedRelations,
      ],
    );
    const row = rows[0];
    requirePlanInput(row, "operation-history-drift");
    return row;
  }

  private async liveIndex(
    operation: PostgresOperation,
  ): Promise<"missing" | "valid" | "unverified"> {
    const index = operation.index;
    requirePlanInput(index, "invalid-index-artifact");
    const { rows } = await this.db.query<{ valid: boolean }>(
      `SELECT i.indisvalid AND i.indisready AND i.indislive AND relation.relname = $3 AS valid
       FROM pg_class named
       JOIN pg_namespace ns ON ns.oid = named.relnamespace
       LEFT JOIN pg_index i ON i.indexrelid = named.oid
       LEFT JOIN pg_class relation ON relation.oid = i.indrelid AND relation.relnamespace = ns.oid
       WHERE ns.nspname = $1 AND named.relname = $2`,
      [index.schema, index.name, index.table],
    );
    if (!rows.length) return "missing";
    return rows[0]?.valid ? "valid" : "unverified";
  }

  private async postcondition(operation: PostgresOperation): Promise<boolean> {
    await this.verifyRelations();
    return (
      this.fingerprint(await this.snapshot()) === operation.postconditions &&
      (!operation.index || (await this.liveIndex(operation)) === "valid")
    );
  }

  async applyOrReconcile(
    planId: string,
    { id }: { readonly id: string },
    signal?: AbortSignal,
  ): Promise<OperationReceipt> {
    const operation = this.operations.get(id);
    requirePlanInput(planId === this.plan.id && operation, "invalid-operation-identity");
    const previous = this.current.get(id);
    if (previous?.state === "verified") {
      if (id === this.plan.operations.at(-1)?.id)
        requirePlanInput(await this.postcondition(operation), "verified-history-schema-drift");
      return receipt(previous);
    }
    if (operation.mode === "nonTransactional" && previous) {
      // A missing or invalid index after submission needs an operator. The
      // provider cannot infer whether the original statement took effect.
      if (!(await this.postcondition(operation)) || signal?.aborted)
        return receipt(previous, "indeterminate", "index-reconciliation-required");
      return receipt(await this.record(operation, "verified", previous.attempt));
    }
    const before = await this.snapshot();
    if (this.fingerprint(before) !== operation.preconditions) {
      // A planned transactional receipt on a newly acquired session lock
      // proves the original SQL did not commit with its verified receipt.
      requirePlanInput(
        operation.mode === "transactional" && previous?.state === "planned",
        "operation-baseline-mismatch",
      );
      requirePlanInput(!signal?.aborted, "apply-cancelled");
      return receipt(
        await this.record(operation, "failed", previous.attempt),
        "failed",
        "operation-baseline-mismatch",
      );
    }
    await this.verifyRelations();
    const attempt = (previous?.attempt ?? 0) + 1;
    requirePlanInput(!signal?.aborted, "apply-cancelled");
    if (operation.mode === "transactional") {
      await this.record(operation, "planned", attempt);
      await this.db.query("BEGIN");
      let verified: ReceiptRow;
      let created: Record<string, string>;
      try {
        requirePlanInput(
          this.fingerprint(await this.snapshot()) === operation.preconditions,
          "operation-baseline-mismatch",
        );
        await this.verifyRelations();
        await this.db.query(transactionalSql(operation.sql));
        const after = await this.snapshot();
        requirePlanInput(
          this.fingerprint(after) === operation.postconditions,
          "operation-postcondition-mismatch",
        );
        requirePlanInput(!signal?.aborted, "apply-cancelled");
        created = await this.verifyRelations(true);
        verified = await this.record(operation, "verified", attempt, created);
      } catch (error) {
        const rolledBack = await this.db.query("ROLLBACK");
        requirePlanInput(rolledBack.command === "ROLLBACK", "operation-rollback-unconfirmed");
        const reason =
          error instanceof DataConfigProblem ? error.reason : "postgres-statement-failed";
        return receipt(await this.record(operation, "failed", attempt), "failed", reason);
      }
      // COMMIT has a separate uncertainty boundary from a rolled-back statement.
      const result = await this.db.query("COMMIT");
      requirePlanInput(result.command === "COMMIT", "operation-commit-unconfirmed");
      for (const [key, oid] of Object.entries(created)) this.owned.set(key, oid);
      return receipt(verified);
    }
    requirePlanInput(
      (await this.liveIndex(operation)) === "missing",
      "index-target-already-exists",
    );
    const submitted = await this.record(operation, "submitted", attempt);
    try {
      await this.db.query(operation.sql);
    } catch {
      return receipt(submitted, "indeterminate", "index-submission-unconfirmed");
    }
    if (signal?.aborted || !(await this.postcondition(operation)))
      return receipt(submitted, "indeterminate", "index-reconciliation-required");
    return receipt(await this.record(operation, "verified", attempt));
  }
}

export async function applyPostgresOperationPlan(
  plan: PostgresOperationPlan,
  connectionString: string,
  signal?: AbortSignal,
): Promise<OperationPlanResult> {
  return withPostgresPlanClient(
    connectionString,
    { target: plan.target, ...(signal ? { signal } : {}) },
    async (client) => {
      requirePlanInput(!signal?.aborted, "apply-cancelled");
      const driver = new PostgresOperationDriver(client, plan);
      await driver.prepare();
      try {
        return await applyOperationPlan(plan, driver, signal);
      } catch (error) {
        if (error instanceof OperationPlanProblem)
          throw new DataConfigProblem(error.reason, error.message);
        throw error;
      }
    },
  );
}
