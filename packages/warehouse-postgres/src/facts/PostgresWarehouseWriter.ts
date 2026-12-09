import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalPayload,
  encodeIdentity,
  parseDescriptor,
  validateRow,
  WarehouseContractError,
} from "@croco/warehouse-core";
import { appendWarehouseReceiptManifest } from "@croco/warehouse-core/runtime";
import { factColumnName, factTableName, quoteIdentifier, scopeKey } from "./schema";
import type { FactDescriptor } from "@croco/warehouse-core";
import type {
  WarehouseAccess,
  WarehouseCandidate,
  WarehouseReceiptRequest,
  WarehouseWriteRequest,
  WarehouseWriter,
  WriteReceipt,
} from "@croco/warehouse-core/runtime";
import type { WarehousePostgresConnection, WarehousePostgresPool } from "./client";

type CandidateRow = {
  data: WarehouseCandidate;
  state: string;
  fence: string | number;
  scope_key: string;
  model_version: string;
};

export class PostgresWarehouseWriter implements WarehouseWriter {
  constructor(
    private readonly pool: WarehousePostgresPool,
    private readonly descriptor: FactDescriptor,
    private readonly resolveAccess: () => WarehouseAccess,
    /**
     * Recheck durable write eligibility inside the transaction, including on receipt replay and reconciliation.
     * The callback may read and lock eligibility records. A receipt records the batch, so the
     * callback must not rely on durable effects from this transaction.
     */
    private readonly writeParticipant?: (connection: WarehousePostgresConnection) => Promise<void>,
  ) {}

  private async lock(
    db: WarehousePostgresConnection,
    request: WarehouseReceiptRequest,
  ): Promise<CandidateRow> {
    const trusted = this.resolveAccess();
    if (
      scopeKey(trusted.scope) !== scopeKey(request.access.scope) ||
      trusted.actor !== request.access.actor ||
      trusted.permissionEpoch !== request.access.permissionEpoch ||
      trusted.privacyEpoch !== request.access.privacyEpoch ||
      JSON.stringify([...trusted.roles].sort()) !==
        JSON.stringify([...request.access.roles].sort()) ||
      JSON.stringify([...trusted.columns].sort()) !==
        JSON.stringify([...request.access.columns].sort())
    )
      throw new WarehouseContractError("WAREHOUSE_ACCESS_CHANGED");
    if (
      !request.access.roles.includes("import") ||
      !request.access.actor ||
      !request.batchId ||
      !Number.isSafeInteger(request.attempt) ||
      request.attempt < 1
    )
      throw new WarehouseContractError("WAREHOUSE_IMPORT_DENIED");
    const head = await db.query<{
      permission_epoch: string | number;
      privacy_epoch: string | number;
    }>(
      "SELECT permission_epoch,privacy_epoch FROM warehouse_heads WHERE scope_key=$1 AND model_version=$2 FOR UPDATE",
      [scopeKey(request.access.scope), this.descriptor.semanticHash],
    );
    if (
      !head.rows[0] ||
      Number(head.rows[0].permission_epoch) !== request.access.permissionEpoch ||
      Number(head.rows[0].privacy_epoch) !== request.access.privacyEpoch
    )
      throw new WarehouseContractError("WAREHOUSE_EPOCH_CHANGED");
    const result = await db.query<CandidateRow>(
      "SELECT * FROM warehouse_candidates WHERE id=$1 FOR UPDATE",
      [request.candidateId],
    );
    const candidate = result.rows[0];
    if (
      !candidate ||
      candidate.scope_key !== scopeKey(request.access.scope) ||
      candidate.model_version !== this.descriptor.semanticHash ||
      Number(candidate.fence) !== request.fence
    )
      throw new WarehouseContractError("WAREHOUSE_CANDIDATE_FENCE");
    return candidate;
  }

  async reconcileReceipt(request: WarehouseReceiptRequest): Promise<WriteReceipt | null> {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query("BEGIN");
      await this.lock(db, request);
      const result = await db.query<{ receipt: WriteReceipt }>(
        "SELECT receipt FROM warehouse_receipts WHERE candidate_id=$1 AND batch_id=$2",
        [request.candidateId, request.batchId],
      );
      const receipt = result.rows[0]?.receipt ?? null;
      if (receipt) await this.writeParticipant?.(db);
      const { command } = await db.query("COMMIT");
      assertCommitCompleted(command);
      return receipt;
    } catch (error) {
      discard = await rollbackFailed(db);
      throw error;
    } finally {
      db.release(discard || undefined);
    }
  }

  async write(request: WarehouseWriteRequest): Promise<WriteReceipt> {
    if (request.rows.length > 10_000) throw new WarehouseContractError("WAREHOUSE_BATCH_LIMIT");
    const db = await this.pool.connect();
    let committing = false;
    let discard = false;
    let receipt: WriteReceipt = {
      batchId: request.batchId,
      attempt: request.attempt,
      state: "durable",
      providerRef: JSON.stringify([request.candidateId, request.batchId]),
      inserted: 0,
      identical: 0,
    };
    try {
      await db.query("BEGIN");
      const candidate = await this.lock(db, request);
      const model = await db.query<{ descriptor: FactDescriptor }>(
        "SELECT descriptor FROM warehouse_models WHERE model_version=$1",
        [candidate.model_version],
      );
      if (!model.rows[0]) throw new WarehouseContractError("WAREHOUSE_MODEL_UNAVAILABLE");
      const descriptor = await parseDescriptor(JSON.stringify(model.rows[0].descriptor));
      const keys = Object.keys(descriptor.columns).sort();
      if (keys.some((key) => !request.access.columns.includes(key)))
        throw new WarehouseContractError("WAREHOUSE_COLUMN_DENIED");
      const rows = request.rows.map((row) => validateRow(descriptor, row));
      const payloads = rows.map((row) => canonicalPayload(descriptor, row));
      // Bound both retained payloads and each native INSERT's protocol parameters.
      const payloadBytes = payloads.reduce(
        (sum, payload, index) =>
          sum + Buffer.byteLength(JSON.stringify(payload)) + (index === 0 ? 0 : 1),
        2,
      );
      if (payloadBytes > 8 * 1024 * 1024 || keys.length + 4 > 60_000)
        throw new WarehouseContractError("WAREHOUSE_BATCH_LIMIT");
      const digest = createHash("sha256").update(JSON.stringify(payloads)).digest("hex");
      if (request.evidence) {
        const evidence = request.evidence;
        const verified = await appendWarehouseReceiptManifest(
          {
            formatVersion: evidence.formatVersion,
            bindingHash: evidence.bindingHash,
            count: evidence.sequence - 1,
            hash: evidence.previousHash,
          },
          { ...evidence, batchId: request.batchId, payloadHash: digest },
        );
        if (
          verified.evidence.hash !== evidence.hash ||
          rows.length !==
            evidence.through - evidence.from + 1 - evidence.rejected - evidence.filtered
        )
          throw new WarehouseContractError("WAREHOUSE_BATCH_CONFLICT");
        receipt = { ...receipt, evidence: verified.evidence };
      }
      const previous = await db.query<{ receipt: WriteReceipt; payload_hash: string }>(
        "SELECT receipt,payload_hash FROM warehouse_receipts WHERE candidate_id=$1 AND batch_id=$2",
        [request.candidateId, request.batchId],
      );
      if (previous.rows[0]) {
        if (
          previous.rows[0].payload_hash !== digest ||
          !isDeepStrictEqual(previous.rows[0].receipt.evidence ?? null, receipt.evidence ?? null)
        )
          throw new WarehouseContractError("WAREHOUSE_BATCH_CONFLICT");
        await this.writeParticipant?.(db);
        committing = true;
        const { command } = await db.query("COMMIT");
        committing = false;
        assertCommitCompleted(command);
        return previous.rows[0].receipt;
      }
      if (candidate.state !== "open")
        throw new WarehouseContractError("WAREHOUSE_CANDIDATE_CLOSED");
      if (
        candidate.data.permissionEpoch !== request.access.permissionEpoch ||
        candidate.data.privacyEpoch !== request.access.privacyEpoch
      )
        throw new WarehouseContractError("WAREHOUSE_EPOCH_CHANGED");
      const table = quoteIdentifier(factTableName(descriptor));
      let inserted = 0;
      let identical = 0;
      const unique = new Map<string, number>();
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        if (descriptor.kind === "aggregate") {
          const range = candidate.data.partitionSelection;
          const date = row[descriptor.aggregate.date];
          if (
            !range ||
            typeof date !== "string" ||
            date < range.from ||
            date > range.through ||
            Object.entries(range.series).some(([key, value]) => row[key] !== value)
          )
            throw new WarehouseContractError("WAREHOUSE_ROW_OUTSIDE_PARTITION");
        }
        const identity = encodeIdentity(descriptor, row, request.access.scope);
        const prior = unique.get(identity);
        if (prior !== undefined) {
          if (payloads[prior] !== payloads[index])
            throw new WarehouseContractError("WAREHOUSE_FACT_CONFLICT");
          identical++;
        } else unique.set(identity, index);
      }
      const identities = [...unique.keys()];
      if (identities.length) {
        const suppressed = await db.query(
          "SELECT identity FROM warehouse_suppressions WHERE scope_key=$1 AND model_version=$2 AND identity=ANY($3::text[])",
          [candidate.scope_key, candidate.model_version, identities],
        );
        if (suppressed.rows.length)
          throw new WarehouseContractError("WAREHOUSE_IDENTITY_SUPPRESSED");
        const existing = await db.query<{ _identity: string; _payload: string }>(
          `SELECT _identity,_payload FROM ${table} WHERE _scope=$1 AND _identity=ANY($2::text[])${descriptor.kind === "aggregate" ? " AND _candidate=$3" : " AND (_candidate=$3 OR (_visible_from IS NOT NULL AND _visible_to IS NULL))"}`,
          [candidate.scope_key, identities, request.candidateId],
        );
        const present = new Set<string>();
        for (const value of existing.rows) {
          const index = unique.get(value._identity);
          if (index === undefined || value._payload !== payloads[index])
            throw new WarehouseContractError("WAREHOUSE_FACT_CONFLICT");
          present.add(value._identity);
        }
        identical += present.size;
        inserted = unique.size - present.size;
        const entries = [...unique];
        const insertSize = Math.floor(60_000 / (keys.length + 4));
        for (let offset = 0; offset < entries.length; offset += insertSize) {
          const values: unknown[] = [];
          const tuples = entries.slice(offset, offset + insertSize).map(([identity, index]) => {
            const rowValues = [
              candidate.scope_key,
              identity,
              request.candidateId,
              payloads[index],
              ...keys.map((key) => rows[index][key]),
            ];
            const placeholders = rowValues.map((_, index) => `$${values.length + index + 1}`);
            values.push(...rowValues);
            return `(${placeholders.join(",")})`;
          });
          await db.query(
            `INSERT INTO ${table} (_scope,_identity,_candidate,_payload,${keys.map((key) => quoteIdentifier(factColumnName(descriptor, key))).join(",")}) VALUES ${tuples.join(",")} ON CONFLICT(_scope,_candidate,_identity) DO NOTHING`,
            values,
          );
        }
      }
      const durable: WriteReceipt = { ...receipt, inserted, identical };
      await db.query(
        "INSERT INTO warehouse_receipts(candidate_id,batch_id,attempt,payload_hash,receipt) VALUES($1,$2,$3,$4,$5)",
        [request.candidateId, request.batchId, request.attempt, digest, durable],
      );
      await this.writeParticipant?.(db);
      committing = true;
      const { command } = await db.query("COMMIT");
      committing = false;
      assertCommitCompleted(command);
      return durable;
    } catch (error) {
      if (committing) {
        discard = true;
        return { ...receipt, state: "indeterminate" };
      }
      discard = await rollbackFailed(db);
      throw error;
    } finally {
      db.release(discard || undefined);
    }
  }
}

function assertCommitCompleted(command: string | undefined): void {
  if (command !== undefined && command !== "COMMIT")
    throw new WarehouseContractError("WAREHOUSE_COMMIT_REJECTED");
}

async function rollbackFailed(db: WarehousePostgresConnection): Promise<boolean> {
  try {
    await db.query("ROLLBACK");
    return false;
  } catch {
    // Discard a connection whose transaction state could not be recovered.
    return true;
  }
}
