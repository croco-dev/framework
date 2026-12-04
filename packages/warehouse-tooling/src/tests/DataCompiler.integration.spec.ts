import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { char, integer, numeric, pgSchema, serial, text } from "drizzle-orm/pg-core";

import { postgresResource } from "@croco/testing-resources";
import { c, compileFact, defineFact, validateRow } from "@croco/warehouse-core";
import {
  generatePostgresFactSchema,
  PostgresWarehouseCatalog,
  PostgresWarehouseReader,
  PostgresWarehouseWriter,
} from "@croco/warehouse-postgres/facts";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { compileDataConfig } from "../libs/compiler";
import { createDataChangePlan } from "../libs/changePlan";
import { hash, hashText } from "../libs/artifactHash";
import { oltpSourceRef } from "../libs/config";
import { generateDataArtifacts } from "../libs/generate";
import { inspectPostgresApplyTarget, inspectPostgresDataSchema } from "../libs/postgresInspection";
import { applyPostgresDataPlan } from "../apply";

import type { PostgresTestConnection } from "@croco/testing-resources";
import type { WarehouseAccess, WarehouseQuality } from "@croco/warehouse-core/runtime";
import type { ChangePlan } from "../libs/changePlan";
import type { PostgresApplyTarget } from "../libs/postgresInspection";
import type { CompiledDataConfig } from "../libs/types";
import type { PoolClient } from "pg";

const fact = defineFact("compiler_payments", {
  version: 1,
  kind: "transaction",
  scope: "tenant",
  grain: { description: "One payment", key: ["id"] },
  columns: {
    id: c.id(),
    amount: c.int64(),
    at: c.instant({ precision: "millisecond" }),
    note: c.nullable(c.string()),
  },
  time: { event: "at" },
  write: { mode: "append", duplicate: "ignore-identical", conflict: "reject" },
});

const quality: WarehouseQuality = {
  freshness: { observedAt: "2026-09-27T12:00:00.000Z", newestEventAt: "2026-09-27T10:00:00.000Z" },
  temporalCompleteness: "complete",
  populationCoverage: "complete",
  validity: "valid",
  reproducibility: "reproducible",
  sourceCoverage: [
    {
      sourceRef: "payments",
      from: "2026-09-27",
      through: "2026-09-27",
      state: "complete",
      gaps: [],
      late: false,
    },
  ],
};

async function withApplyFixture(
  connection: PostgresTestConnection,
  run: (fixture: {
    workspace: string;
    target: Pool;
    reviewed: Pool;
    targetUrl: string;
    reviewedUrl: string;
    identity: PostgresApplyTarget;
  }) => Promise<void>,
): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "croco-apply-"));
  const dbNames = [
    `apply_${randomUUID().replaceAll("-", "")}`,
    `review_${randomUUID().replaceAll("-", "")}`,
  ];
  const pools: Pool[] = [];
  try {
    const urls: string[] = [];
    for (const name of dbNames) {
      await connection.pool.query(`CREATE DATABASE ${name}`);
      const url = new URL(connection.connectionString);
      url.pathname = name;
      urls.push(url.href);
      pools.push(new Pool({ connectionString: url.href }));
    }
    const [target, reviewed] = pools;
    const [targetUrl, reviewedUrl] = urls;
    const owner = decodeURIComponent(new URL(targetUrl).username);
    const identity = await inspectPostgresApplyTarget(targetUrl, owner);
    await run({ workspace, target, reviewed, targetUrl, reviewedUrl, identity });
  } finally {
    for (const pool of pools) await pool.end();
    for (const name of dbNames) await connection.pool.query(`DROP DATABASE IF EXISTS ${name}`);
    await rm(workspace, { recursive: true, force: true });
  }
}

async function writeCompiledData(
  workspace: string,
  path: string,
  compiled: CompiledDataConfig,
): Promise<void> {
  for (const [file, content] of Object.entries(compiled.files)) {
    const output = join(workspace, path, file);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, content);
  }
}

async function authorizeOperations(
  workspace: string,
  name: string,
  target: PostgresApplyTarget,
  changePlan: ChangePlan,
  baseline: string,
  desired: string,
  operations: readonly object[],
  history: readonly object[] = [],
): Promise<{ plan: string; approvedHash: string }> {
  const plan = `${name}.json`;
  const changePlanPath = `${name}-change.json`;
  const source = JSON.stringify({
    formatVersion: 1,
    target,
    changePlan: changePlanPath,
    changePlanId: changePlan.id,
    baseline,
    desired,
    operations,
    history,
  });
  await writeFile(join(workspace, changePlanPath), JSON.stringify(changePlan));
  await writeFile(join(workspace, plan), source);
  return { plan, approvedHash: hashText(source) };
}

async function releaseTestSession(client: PoolClient, cleanup: string): Promise<void> {
  let destroy = true;
  try {
    await client.query(cleanup);
    destroy = false;
  } finally {
    client.release(destroy);
  }
}

async function loseIndexReceipt(
  target: Pool,
  table: string,
  planId: string,
  apply: (signal?: AbortSignal) => Promise<unknown>,
  testSignal: AbortSignal,
): Promise<string> {
  testSignal.throwIfAborted();
  const tableLock = await target.connect();
  const cancelled = new AbortController();
  let active: Promise<unknown> | undefined;
  let backend: number | undefined;
  let completed = false;
  let rejectInterrupted: ((reason: unknown) => void) | undefined;
  const interrupt = () => {
    cancelled.abort();
    rejectInterrupted?.(testSignal.reason);
  };
  testSignal.addEventListener("abort", interrupt, { once: true });
  let notifyDispatched!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    notifyDispatched = resolve;
  });
  const query = Client.prototype.query;
  const querySpy = vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: Client,
    ...args: Parameters<typeof query>
  ) {
    const result = Reflect.apply(query, this, args);
    if (
      typeof args[0] === "string" &&
      args[0].startsWith("CREATE INDEX CONCURRENTLY observed_index")
    )
      notifyDispatched();
    return result;
  });
  try {
    testSignal.throwIfAborted();
    await tableLock.query("BEGIN");
    await tableLock.query(`LOCK TABLE public.${table} IN SHARE ROW EXCLUSIVE MODE`);
    testSignal.throwIfAborted();
    const interrupted = new Promise<never>((_, reject) => {
      rejectInterrupted = reject;
    });
    active = apply(cancelled.signal).catch((error: unknown) => error);
    await Promise.race([
      dispatched,
      interrupted,
      active.then((outcome) => {
        if (outcome instanceof Error) throw outcome;
        throw new Error("Apply finished before dispatching the reviewed index.");
      }),
    ]);
    querySpy.mockRestore();
    backend = await vi.waitFor(async () => {
      const { rows } = await target.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
         AND application_name = 'croco-data-apply' AND wait_event_type = 'Lock'
         AND query LIKE 'CREATE INDEX CONCURRENTLY observed_index%'`,
      );
      expect(rows).toHaveLength(1);
      return rows[0].pid;
    });
    // Disconnect while the backend holds the runner lock and waits on the
    // table. It can still commit the native command after the table is free.
    cancelled.abort();
    expect(await active).toMatchObject({ reason: "apply-session-interrupted" });
    await expect(apply()).rejects.toMatchObject({ reason: "target-migration-in-progress" });
    await tableLock.query("COMMIT");
    const committedIndex = await vi.waitFor(async () => {
      const { rows } = await target.query<{ oid: string }>(
        `SELECT i.indexrelid::text AS oid FROM pg_index i
         WHERE i.indexrelid = to_regclass('public.observed_index') AND i.indisvalid`,
      );
      expect(rows).toHaveLength(1);
      return rows[0].oid;
    });
    const { rows } = await target.query(
      `SELECT state FROM public.croco_data_operation_receipts
       WHERE plan_id = $1 AND operation_id = 'observed-index'`,
      [planId],
    );
    expect(rows).toEqual([{ state: "submitted" }]);
    completed = true;
    return committedIndex;
  } finally {
    testSignal.removeEventListener("abort", interrupt);
    querySpy.mockRestore();
    cancelled.abort();
    try {
      if (!completed && backend !== undefined)
        await target.query("SELECT pg_cancel_backend($1)", [backend]);
    } finally {
      try {
        await releaseTestSession(tableLock, "ROLLBACK");
      } finally {
        await active;
        if (backend !== undefined) {
          await vi.waitFor(async () => {
            const { rows } = await target.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [
              backend,
            ]);
            expect(rows).toHaveLength(0);
          });
        }
      }
    }
  }
}

describe.skipIf(process.env.CROCO_TEST_REAL_RESOURCES !== "1")(
  "compiler PostgreSQL artifact",
  () => {
    let connection: PostgresTestConnection;
    let cancellationPool: Pool;
    let dispose: () => Promise<void> | void;

    beforeAll(async () => {
      const resource = postgresResource({ id: "data-compiler", mode: "commit" });
      const started = await resource.start({
        register: () => undefined,
        testId: "data-compiler",
        workerId: "warehouse-tooling",
      });
      connection = started.connection;
      dispose = started.dispose;
      cancellationPool = new Pool({ connectionString: connection.connectionString, max: 1 });
    }, 180_000);

    afterAll(async () => {
      await cancellationPool?.end();
      await dispose?.();
    });

    it("applies the exact approved artifact and rejects forged receipts and competing sessions", async ({
      signal,
    }) => {
      await withApplyFixture(
        connection,
        async ({ workspace, target, reviewed, targetUrl, reviewedUrl, identity }) => {
          const config = {
            connections: [{ id: "warehouse", env: "DATA_MIGRATION_URL" }],
            sources: [],
            pipelines: [],
            models: [],
          };
          const baseline = await compileDataConfig(config);
          const desired = await compileDataConfig({
            ...config,
            models: [
              {
                backend: "postgres",
                fact,
                connection: "warehouse",
                location: { file: "declarations.ts", line: 3, column: 1 },
              },
            ],
          });
          await writeCompiledData(workspace, "before", baseline);
          await writeCompiledData(workspace, "after", desired);
          const model = await compileFact(fact);
          const { tableName, columns } = await generatePostgresFactSchema(model);
          const manifests = [baseline.manifest, desired.manifest];
          const inspect = () => inspectPostgresDataSchema(manifests, "warehouse", reviewedUrl);
          const empty = await inspect();
          const sql = desired.files["migrations/candidate.sql"];
          await reviewed.query(sql);
          const installed = await inspect();
          const planningInput = {
            baseline: { manifest: baseline.manifest, descriptors: new Map() },
            desired: {
              manifest: desired.manifest,
              descriptors: new Map([[`model:${fact.name}`, model]]),
            },
            connection: "warehouse",
            baselineSnapshot: empty,
            actualSnapshot: empty,
          };
          const change = createDataChangePlan({ ...planningInput, desiredSnapshot: installed });
          const operation = {
            id: "candidate",
            artifactHash: hashText(sql),
            target: "warehouse",
            owner: "warehouse",
            dependencies: [],
            mode: "transactional",
            preconditions: change.baselineFingerprints.schema,
            postconditions: change.desiredSchemaHash,
            recovery: "rollback",
            artifact: "desired/migrations/candidate.sql",
          };
          const approval = await authorizeOperations(
            workspace,
            "install",
            identity,
            change,
            "before",
            "after",
            [operation],
          );
          const apply = (selected = approval) =>
            applyPostgresDataPlan({
              workspace,
              ...selected,
              connection: ({ env }) => (env === "DATA_MIGRATION_URL" ? targetUrl : undefined),
            });
          const indexSql = `CREATE UNIQUE\tINDEX\nCONCURRENTLY payload_reviewed ON public.${tableName} (_payload);`;
          await reviewed.query(indexSql);
          const indexed = await inspect();
          const wrongChange = createDataChangePlan({ ...planningInput, desiredSnapshot: indexed });
          const wrong = await authorizeOperations(
            workspace,
            "wrong",
            identity,
            wrongChange,
            "before",
            "after",
            [{ ...operation, postconditions: wrongChange.desiredSchemaHash }],
          );
          const wrongLogin = new URL(targetUrl);
          wrongLogin.username = "different_login";
          for (const wrongUrl of [wrongLogin.href, reviewedUrl]) {
            await expect(
              applyPostgresDataPlan({ workspace, ...approval, connection: () => wrongUrl }),
            ).rejects.toMatchObject({ reason: "postgres-target-mismatch" });
          }
          const plaintext = new URL(targetUrl);
          plaintext.hostname = "warehouse.invalid";
          await expect(
            applyPostgresDataPlan({ workspace, ...approval, connection: () => plaintext.href }),
          ).rejects.toMatchObject({ reason: "unverified-apply-tls" });
          const wrongDatabase = await authorizeOperations(
            workspace,
            "wrong-database",
            { ...identity, database: "d".repeat(64) },
            change,
            "before",
            "after",
            [operation],
          );
          await expect(apply(wrongDatabase)).rejects.toMatchObject({
            reason: "postgres-target-mismatch",
          });
          const incompatible = {
            ...change,
            toolchainRefs: { ...change.toolchainRefs, planner: "2" },
          };
          const { id: _unusedId, ...incompatibleBody } = incompatible;
          const wrongToolchain = await authorizeOperations(
            workspace,
            "wrong-toolchain",
            identity,
            { ...incompatible, id: hash(incompatibleBody) },
            "before",
            "after",
            [operation],
          );
          await expect(apply(wrongToolchain)).rejects.toMatchObject({
            reason: "unverified-change-plan",
          });
          await writeFile(
            join(workspace, "after/manifest.json"),
            JSON.stringify({
              ...desired.manifest,
              budgets: { ...desired.manifest.budgets, "different-limit": 100 },
            }),
          );
          await expect(apply()).rejects.toMatchObject({ reason: "execution-manifest-mismatch" });
          await writeFile(join(workspace, "after/manifest.json"), desired.files["manifest.json"]);
          expect(
            (
              await target.query(
                "SELECT to_regclass('public.croco_data_operation_receipts') AS ledger",
              )
            ).rows,
          ).toEqual([{ ledger: null }]);
          expect(await inspectPostgresDataSchema(manifests, "warehouse", targetUrl)).toEqual(empty);
          const runtimeRole = `runtime_${randomUUID().replaceAll("-", "")}`;
          await target.query(`CREATE ROLE ${runtimeRole}`);
          await target.query(`ALTER DEFAULT PRIVILEGES GRANT UPDATE ON TABLES TO ${runtimeRole}`);
          const rejected = await applyPostgresDataPlan({
            workspace,
            ...wrong,
            connection: () => targetUrl,
          });
          expect(rejected).toMatchObject({
            state: "incomplete",
            receipts: [{ state: "failed", attempt: 1 }],
          });
          expect(await inspectPostgresDataSchema(manifests, "warehouse", targetUrl)).toEqual(empty);
          // The rejected approval remains durable and cannot be silently replaced.
          await expect(apply()).rejects.toMatchObject({ reason: "operation-history-drift" });
          expect(
            (
              await target.query(
                "SELECT has_table_privilege($1, 'public.croco_data_operation_receipts', 'UPDATE') AS can_write",
                [runtimeRole],
              )
            ).rows,
          ).toEqual([{ can_write: false }]);
          await target.query(`GRANT pg_write_all_data TO ${runtimeRole}`);
          const runtime = await target.connect();
          try {
            await runtime.query("BEGIN");
            await runtime.query(`SET LOCAL ROLE ${runtimeRole}`);
            const changed = await runtime.query(
              "UPDATE public.croco_data_operation_receipts SET attempt = 100",
            );
            expect(changed.rowCount).toBe(0);
          } finally {
            await releaseTestSession(runtime, "ROLLBACK");
          }
          const failedHistory = {
            planId: wrong.approvedHash,
            operationId: "candidate",
            state: "failed",
            expectedHash: operation.artifactHash,
            artifact: "after/migrations/candidate.sql",
          };
          const corrected = await authorizeOperations(
            workspace,
            "corrected",
            identity,
            change,
            "before",
            "after",
            [operation],
            [failedHistory],
          );

          const holding = await target.connect();
          try {
            await holding.query("SELECT pg_advisory_lock(246180243, 2861)");
            await expect(apply(corrected)).rejects.toMatchObject({
              reason: "target-migration-in-progress",
            });
          } finally {
            await releaseTestSession(holding, "SELECT pg_advisory_unlock(246180243, 2861)");
          }
          await writeFile(join(workspace, "after/migrations/candidate.sql"), sql + "\n");
          await expect(apply(corrected)).rejects.toMatchObject({
            reason: "artifact-hash-mismatch",
          });
          await writeFile(join(workspace, "after/migrations/candidate.sql"), sql);
          expect(await apply(corrected)).toMatchObject({
            state: "verified",
            receipts: [{ state: "verified", attempt: 1 }],
          });
          expect(await apply(corrected)).toMatchObject({
            state: "verified",
            receipts: [{ state: "verified", attempt: 1 }],
          });
          await target.query(
            `ALTER TABLE public.croco_data_operation_receipts
             DROP CONSTRAINT croco_data_operation_receipts_attempt_check`,
          );
          try {
            await target.query(
              "UPDATE public.croco_data_operation_receipts SET attempt = 0 WHERE plan_id = $1",
              [corrected.approvedHash],
            );
            await expect(apply(corrected)).rejects.toMatchObject({
              code: "warehouse-tooling/invalid-config",
              reason: "invalid-operation-receipt",
            });
          } finally {
            await target.query(
              "UPDATE public.croco_data_operation_receipts SET attempt = 1 WHERE plan_id = $1",
              [corrected.approvedHash],
            );
            await target.query(
              `ALTER TABLE public.croco_data_operation_receipts
               ADD CONSTRAINT croco_data_operation_receipts_attempt_check CHECK (attempt > 0)`,
            );
          }
          expect(
            (
              await target.query(
                "SELECT state FROM public.croco_data_operation_receipts ORDER BY state",
              )
            ).rows,
          ).toEqual([{ state: "failed" }, { state: "verified" }]);

          const maintain = createDataChangePlan({
            baseline: planningInput.desired,
            desired: planningInput.desired,
            connection: "warehouse",
            baselineSnapshot: installed,
            actualSnapshot: installed,
            desiredSnapshot: indexed,
          });
          await mkdir(join(workspace, "operations"));
          const indexOperation = {
            id: "payload-index",
            artifactHash: hashText(indexSql),
            target: "warehouse",
            owner: "warehouse",
            dependencies: [],
            mode: "nonTransactional",
            preconditions: maintain.baselineFingerprints.schema,
            postconditions: maintain.desiredSchemaHash,
            recovery: "manual-reconcile",
            artifact: "operations/payload-index.sql",
          };
          const history = [
            failedHistory,
            {
              planId: corrected.approvedHash,
              operationId: "candidate",
              state: "verified",
              expectedHash: operation.artifactHash,
              artifact: "after/migrations/candidate.sql",
            },
          ];
          for (const [name, invalidSql] of [
            ["index-invalid-separator", indexSql.replace("CREATE ", "CREATE\u00a0")],
            ["index-invalid-prefix", `\u00a0${indexSql}`],
          ]) {
            await writeFile(join(workspace, indexOperation.artifact), invalidSql);
            const invalidApproval = await authorizeOperations(
              workspace,
              name,
              identity,
              maintain,
              "after",
              "after",
              [{ ...indexOperation, artifactHash: hashText(invalidSql) }],
              history,
            );
            await expect(
              applyPostgresDataPlan({ workspace, ...invalidApproval, connection: () => undefined }),
            ).rejects.toMatchObject({ reason: "unsupported-index-statement" });
          }
          await writeFile(join(workspace, indexOperation.artifact), indexSql);
          const indexApproval = await authorizeOperations(
            workspace,
            "index",
            identity,
            maintain,
            "after",
            "after",
            [indexOperation],
            history,
          );
          const applyIndex = () =>
            applyPostgresDataPlan({
              workspace,
              ...indexApproval,
              connection: () => targetUrl,
            });
          await target.query(`ALTER TABLE public.${tableName} OWNER TO ${runtimeRole}`);
          const wrongOwnerBaseline = await inspectPostgresDataSchema(
            manifests,
            "warehouse",
            targetUrl,
          );
          await target.query(indexSql);
          const wrongOwnerExpected = await inspectPostgresDataSchema(
            manifests,
            "warehouse",
            targetUrl,
          );
          await target.query("DROP INDEX public.payload_reviewed");
          const wrongOwnerChange = createDataChangePlan({
            baseline: planningInput.desired,
            desired: planningInput.desired,
            connection: "warehouse",
            baselineSnapshot: wrongOwnerBaseline,
            actualSnapshot: wrongOwnerBaseline,
            desiredSnapshot: wrongOwnerExpected,
          });
          const wrongOwnerApproval = await authorizeOperations(
            workspace,
            "wrong-owner",
            identity,
            wrongOwnerChange,
            "after",
            "after",
            [
              {
                ...indexOperation,
                preconditions: wrongOwnerChange.baselineFingerprints.schema,
                postconditions: wrongOwnerChange.desiredSchemaHash,
              },
            ],
            history,
          );
          await expect(
            applyPostgresDataPlan({
              workspace,
              ...wrongOwnerApproval,
              connection: () => targetUrl,
            }),
          ).rejects.toMatchObject({ reason: "warehouse-owner-mismatch" });
          expect(
            (
              await target.query(
                "SELECT plan_id FROM public.croco_data_operation_receipts WHERE plan_id = $1",
                [wrongOwnerApproval.approvedHash],
              )
            ).rows,
          ).toEqual([]);
          expect(await inspectPostgresDataSchema(manifests, "warehouse", targetUrl)).toEqual(
            wrongOwnerBaseline,
          );
          await target.query(`ALTER TABLE public.${tableName} OWNER TO CURRENT_USER`);
          await target.query(
            "UPDATE public.croco_data_operation_receipts SET expected_hash = repeat('a', 64) WHERE state = 'verified'",
          );
          await expect(applyIndex()).rejects.toMatchObject({ reason: "operation-history-drift" });
          await target.query(
            "UPDATE public.croco_data_operation_receipts SET expected_hash = $1 WHERE state = 'verified'",
            [operation.artifactHash],
          );
          await target.query(
            `GRANT UPDATE ON public.croco_data_operation_receipts TO ${runtimeRole}`,
          );
          await expect(applyIndex()).rejects.toMatchObject({
            reason: "invalid-operation-history-access",
          });
          await target.query(
            `REVOKE UPDATE ON public.croco_data_operation_receipts FROM ${runtimeRole}`,
          );
          await target.query(`CREATE INDEX unreviewed_over_id ON public.${tableName} (_identity)`);
          await expect(applyIndex()).rejects.toMatchObject({
            reason: "operation-baseline-mismatch",
          });
          await target.query("DROP INDEX public.unreviewed_over_id");
          await reviewed.query("DROP INDEX public.payload_reviewed");
          expect(await inspect()).toEqual(installed);
          const legacyTarget = await inspectPostgresApplyTarget(
            reviewedUrl,
            decodeURIComponent(new URL(reviewedUrl).username),
          );
          const legacy = await authorizeOperations(
            workspace,
            "legacy",
            legacyTarget,
            maintain,
            "after",
            "after",
            [indexOperation],
          );
          await expect(
            applyPostgresDataPlan({ workspace, ...legacy, connection: () => reviewedUrl }),
          ).rejects.toMatchObject({
            reason: "warehouse-history-adoption-required",
          });
          await reviewed.query(indexSql);
          await target.query(
            "INSERT INTO public.warehouse_candidates(id, scope_key, model_version, fence, state, data) VALUES ($1, $2, $3, 1, 'staged', '{}')",
            ["candidate", "scope", model.semanticHash],
          );
          const payload = { id: "payment", amount: 100, at: "2026-12-03T00:00:00Z", note: null };
          for (const identity of ["first", "second"]) {
            const values = [
              identity,
              ...columns.map(({ key }) => payload[key as keyof typeof payload]),
            ];
            await target.query(
              `INSERT INTO public.${tableName} (_identity, ${columns.map(({ name }) => name).join(", ")}, _scope, _candidate, _payload)
             VALUES (${values.map((_, index) => "$" + (index + 1)).join(", ")}, 'scope', 'candidate', 'duplicate')`,
              values,
            );
          }
          expect(await applyIndex()).toMatchObject({
            state: "incomplete",
            receipts: [
              { state: "indeterminate", attempt: 1, reason: "index-submission-unconfirmed" },
            ],
          });
          expect(
            (
              await target.query(
                "SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.payload_reviewed'::regclass",
              )
            ).rows,
          ).toEqual([{ indisvalid: false }]);
          expect(await applyIndex()).toMatchObject({
            state: "incomplete",
            receipts: [{ state: "indeterminate", attempt: 1 }],
          });
          await target.query("DROP INDEX public.payload_reviewed");
          await target.query(`DELETE FROM public.${tableName} WHERE _identity = 'second'`);
          await target.query(indexSql);
          expect(await applyIndex()).toMatchObject({
            state: "verified",
            receipts: [{ state: "verified", attempt: 1 }],
          });
          expect(await inspectPostgresDataSchema(manifests, "warehouse", targetUrl)).toEqual(
            indexed,
          );

          const { name: _firstName, ...factOptions } = fact;
          const nextFact = defineFact("compiler_followup", factOptions);
          const nextModel = await compileFact(nextFact);
          const nextTable = (await generatePostgresFactSchema(nextModel)).tableName;
          const next = await compileDataConfig({
            ...config,
            models: [fact, nextFact].map((declared) => ({
              backend: "postgres",
              fact: declared,
              connection: "warehouse",
              location: { file: "declarations.ts", line: 3, column: 1 },
            })),
          });
          const nextManifest = await generateDataArtifacts(join(workspace, "next"), next, {
            migrationId: "next",
          });
          const nextSql = await readFile(join(workspace, "next/migrations/next.sql"), "utf8");
          const inspectNext = () =>
            inspectPostgresDataSchema([desired.manifest, nextManifest], "warehouse", reviewedUrl);
          const prior = await inspectNext();
          const observedIndexSql = `CREATE INDEX CONCURRENTLY observed_index ON public.${tableName} (_identity);`;
          await writeFile(join(workspace, "operations/observed-index.sql"), observedIndexSql);
          await reviewed.query(observedIndexSql);
          const afterIndex = await inspectNext();
          await reviewed.query(nextSql);
          await reviewed.query(
            `CREATE INDEX missing_from_reviewed_sql ON public.${nextTable} (_identity)`,
          );
          const afterBoth = await inspectNext();
          const followupInput = {
            baseline: planningInput.desired,
            desired: {
              manifest: nextManifest,
              descriptors: new Map([
                ...planningInput.desired.descriptors,
                [`model:${nextFact.name}`, nextModel],
              ]),
            },
            connection: "warehouse",
            baselineSnapshot: prior,
            actualSnapshot: prior,
          };
          const followupChange = createDataChangePlan({
            ...followupInput,
            desiredSnapshot: afterBoth,
          });
          const afterIndexHash = createDataChangePlan({
            ...followupInput,
            desiredSnapshot: afterIndex,
          }).desiredSchemaHash;
          const followup = await authorizeOperations(
            workspace,
            "followup",
            identity,
            followupChange,
            "after",
            "next",
            [
              {
                ...indexOperation,
                id: "observed-index",
                artifact: "operations/observed-index.sql",
                artifactHash: hashText(observedIndexSql),
                preconditions: followupChange.baselineFingerprints.schema,
                postconditions: afterIndexHash,
              },
              {
                ...operation,
                id: "next",
                artifact: "desired/migrations/next.sql",
                artifactHash: hashText(nextSql),
                dependencies: ["observed-index"],
                preconditions: afterIndexHash,
                postconditions: followupChange.desiredSchemaHash,
              },
            ],
            [
              ...history,
              {
                planId: indexApproval.approvedHash,
                operationId: "payload-index",
                state: "verified",
                expectedHash: indexOperation.artifactHash,
                artifact: indexOperation.artifact,
              },
            ],
          );
          const applyFollowup = (signal?: AbortSignal) =>
            applyPostgresDataPlan({
              workspace,
              ...followup,
              connection: () => targetUrl,
              ...(signal ? { signal } : {}),
            });
          const nativeIndexOid = await loseIndexReceipt(
            target,
            tableName,
            followup.approvedHash,
            applyFollowup,
            signal,
          );
          expect(await applyFollowup()).toMatchObject({
            state: "incomplete",
            receipts: [
              {
                operationId: "observed-index",
                state: "verified",
                attempt: 1,
              },
              {
                operationId: "next",
                state: "failed",
                reason: "operation-postcondition-mismatch",
              },
            ],
          });
          expect(
            (
              await target.query(
                `SELECT to_regclass('public.observed_index')::oid::text AS surviving,
                    to_regclass($1) AS rolled_back`,
                [`public.${nextTable}`],
              )
            ).rows,
          ).toEqual([{ surviving: nativeIndexOid, rolled_back: null }]);
          expect(
            (
              await target.query(
                `SELECT operation_id, state FROM public.croco_data_operation_receipts
             WHERE plan_id = $1 ORDER BY operation_id`,
                [followup.approvedHash],
              )
            ).rows,
          ).toEqual([
            { operation_id: "next", state: "failed" },
            { operation_id: "observed-index", state: "verified" },
          ]);
          // Reconstruct the durable state left by a transactional disconnect.
          // The attempted SQL and verified receipt never committed.
          await target.query(
            "UPDATE public.croco_data_operation_receipts SET state = 'planned' WHERE plan_id = $1 AND operation_id = 'next'",
            [followup.approvedHash],
          );
          await target.query(
            `CREATE INDEX later_catalog_change ON public.${tableName} (_identity)`,
          );
          expect(await applyFollowup()).toMatchObject({
            state: "incomplete",
            receipts: [
              { state: "verified", attempt: 1 },
              {
                operationId: "next",
                state: "failed",
                attempt: 1,
                reason: "operation-baseline-mismatch",
              },
            ],
          });
          expect(
            (
              await target.query(
                "SELECT state, attempt FROM public.croco_data_operation_receipts WHERE plan_id = $1 AND operation_id = 'next'",
                [followup.approvedHash],
              )
            ).rows,
          ).toEqual([{ state: "failed", attempt: 1 }]);
          await target.query("DROP INDEX public.later_catalog_change");

          await target.query(`DROP TABLE public.${tableName}`);
          await target.query(sql);
          await target.query(indexSql);
          await target.query(observedIndexSql);
          expect(
            await inspectPostgresDataSchema(
              [desired.manifest, nextManifest],
              "warehouse",
              targetUrl,
            ),
          ).toEqual(afterIndex);
          await expect(applyFollowup()).rejects.toMatchObject({
            reason: "warehouse-relation-identity-drift",
          });
        },
      );
    }, 30_000);

    it("inspects managed PostgreSQL drift with a read-only role", async () => {
      const compiled = await compileDataConfig({
        connections: [{ id: "warehouse", env: "DATABASE_URL" }],
        sources: [],
        models: [
          {
            backend: "external",
            fact,
            connection: "warehouse",
            schema: "reviewed",
            table: "payments",
            location: { file: "src/tests/DataCompiler.integration.spec.ts", line: 20, column: 1 },
          },
        ],
        pipelines: [],
      });
      const role = `schema_reader_${randomUUID().replaceAll("-", "")}`;
      const db = connection.pool;
      const password = randomUUID();
      await db.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
      await db.query("CREATE SCHEMA reviewed");
      await db.query("CREATE TABLE reviewed.payments (id text NOT NULL)");
      await db.query("CREATE TABLE reviewed.unmanaged (id text)");
      await db.query("INSERT INTO reviewed.unmanaged VALUES ('preserve-me')");
      const url = new URL(connection.connectionString);
      url.username = role;
      url.password = password;
      const manifest = compiled.manifest;
      const capture = () => inspectPostgresDataSchema([manifest, manifest], "warehouse", url.href);
      const rejected = new URL(url);
      rejected.password = randomUUID();
      await expect(
        inspectPostgresDataSchema([manifest], "warehouse", rejected.href),
      ).rejects.toMatchObject({
        reason: "inspection-authentication-failed",
        message: "PostgreSQL schema inspection did not complete.",
      });
      const passwordless = new URL(url);
      passwordless.password = "";
      vi.stubEnv("PGPASSWORD", password);
      try {
        await expect(
          inspectPostgresDataSchema([manifest], "warehouse", passwordless.href),
        ).rejects.toMatchObject({ reason: "inspection-authentication-failed" });
      } finally {
        vi.unstubAllEnvs();
      }
      expect((await capture()).objects).toEqual([
        { schema: "reviewed", table: "payments", state: "unknown", attributes: {} },
      ]);
      await db.query(`GRANT USAGE ON SCHEMA reviewed TO "${role}"`);
      vi.stubEnv("PGSSLNEGOTIATION", "direct");
      vi.stubEnv("PGREPLICATION", "true");
      try {
        expect((await capture()).objects[0]?.state).toBe("unknown");
      } finally {
        vi.unstubAllEnvs();
      }
      expect((await capture()).objects[0]?.state).toBe("unknown");
      await db.query(`GRANT SELECT ON reviewed.payments TO "${role}"`);
      const defaultRole = `${role}_default`;
      await db.query(`CREATE ROLE "${defaultRole}"`);
      await db.query(`GRANT "${defaultRole}" TO "${role}"`);
      await db.query(`ALTER ROLE "${role}" SET role TO "${defaultRole}"`);
      expect((await capture()).objects[0]?.state).toBe("present");
      await db.query(`ALTER ROLE "${role}" RESET role`);
      const reader = new Pool({ connectionString: url.href, max: 1 });
      try {
        expect(
          (
            await reader.query(
              "SELECT current_user, session_user, current_setting('transaction_read_only') AS read_only",
            )
          ).rows,
        ).toEqual([{ current_user: role, session_user: role, read_only: "off" }]);
      } finally {
        await reader.end();
      }
      const baselineSnapshot = await capture();
      expect(baselineSnapshot.objects).toHaveLength(1);
      expect(baselineSnapshot.objects[0]?.state).toBe("present");
      await db.query("ALTER TABLE reviewed.payments ADD COLUMN amount numeric(8,2)");
      await db.query("CREATE INDEX payment_amount_idx ON reviewed.payments (amount)");
      await db.query("CREATE INDEX unmanaged_id_idx ON reviewed.unmanaged (id)");
      const actualSnapshot = await capture();
      const amount = actualSnapshot.objects[0]?.attributes;
      expect(amount?.['["column-type","amount"]']).toBe(
        createHash("sha256").update('"numeric(8,2)"').digest("hex"),
      );
      expect(amount?.['["column-nullable","amount"]']).toBe(
        createHash("sha256").update("true").digest("hex"),
      );

      const reviewed = {
        manifest,
        descriptors: new Map([["model:compiler_payments", await compileFact(fact)]]),
      };
      const input = {
        baseline: reviewed,
        desired: reviewed,
        connection: "warehouse",
        baselineSnapshot,
        actualSnapshot,
      };
      const plan = createDataChangePlan(input);
      expect(plan.drift).toEqual([
        {
          schema: "reviewed",
          table: "payments",
          owner: "external",
          state: "changed",
          attributes: ['["columns","amount"]', '["indexes","payment_amount_idx"]'],
        },
      ]);
      expect(plan.schemaState).toBe("drift");
      expect(plan.nativeOperations).toEqual([]);
      const targetMatch = createDataChangePlan({ ...input, desiredSnapshot: actualSnapshot });
      expect(targetMatch.schemaState).toBe("matches-reviewed-target");
      expect(targetMatch.drift).toEqual(plan.drift);
      await db.query(
        "ALTER TABLE reviewed.payments ADD COLUMN seq integer GENERATED ALWAYS AS IDENTITY",
      );
      const identityBaseline = await capture();
      await db.query("ALTER TABLE reviewed.payments ALTER COLUMN seq SET INCREMENT BY 10");
      const identityActual = await capture();
      expect(
        createDataChangePlan({
          ...input,
          baselineSnapshot: identityBaseline,
          actualSnapshot: identityActual,
        }).drift[0]?.attributes,
      ).toEqual(['["columns","seq"]']);
      expect((await db.query("SELECT id FROM reviewed.unmanaged")).rows).toEqual([
        { id: "preserve-me" },
      ]);
      expect(
        (await db.query("SELECT to_regclass('reviewed.warehouse_models') AS checkpoint")).rows,
      ).toEqual([{ checkpoint: null }]);
    }, 30_000);

    it("detects subpartition key drift when relation names and bounds stay the same", async () => {
      const location = { file: "src/tests/DataCompiler.integration.spec.ts", line: 20, column: 1 };
      const { manifest } = await compileDataConfig({
        connections: [{ id: "warehouse", env: "DATABASE_URL" }],
        sources: [],
        models: [
          {
            backend: "external",
            fact,
            connection: "warehouse",
            schema: "nested",
            table: "receipts",
            location,
          },
        ],
        pipelines: [],
      });
      const db = connection.pool;
      await db.query("CREATE SCHEMA nested");
      await db.query(
        "CREATE TABLE nested.receipts (id integer, tenant integer) PARTITION BY RANGE (id)",
      );
      const capture = () =>
        inspectPostgresDataSchema([manifest], "warehouse", connection.connectionString);
      await db.query(
        "CREATE TABLE nested.receipts_first PARTITION OF nested.receipts FOR VALUES FROM (0) TO (100) PARTITION BY HASH (tenant)",
      );
      const expected = await capture();
      await db.query("DROP TABLE nested.receipts_first");
      await db.query(
        "CREATE TABLE nested.receipts_first PARTITION OF nested.receipts FOR VALUES FROM (0) TO (100) PARTITION BY HASH (id)",
      );
      const actual = await capture();
      const reviewed = {
        manifest,
        descriptors: new Map([["model:compiler_payments", await compileFact(fact)]]),
      };
      expect(
        createDataChangePlan({
          baseline: reviewed,
          desired: reviewed,
          connection: "warehouse",
          baselineSnapshot: expected,
          actualSnapshot: actual,
        }).drift,
      ).toEqual([
        {
          schema: "nested",
          table: "receipts",
          owner: "external",
          state: "changed",
          attributes: ['["partitioning"]'],
        },
      ]);
    }, 30_000);

    it("recognizes equivalent Drizzle and PostgreSQL column shapes for source mappings", async () => {
      const location = { file: "src/tests/DataCompiler.integration.spec.ts", line: 20, column: 1 };
      const schema = pgSchema("shape_proof");
      const paymentStatus = schema.enum("payment_status", ["paid", "pending"]);
      const table = schema.table("payments", {
        label: text("label"),
        id: serial("id"),
        amount: numeric("amount", { precision: 8 }),
        currency: char("currency", { length: 3 }),
        status: paymentStatus("status"),
        history: paymentStatus("history").array(),
      });
      const plain = schema.table("payments", {
        label: text("label"),
        id: integer("id").notNull(),
        amount: numeric("amount", { precision: 8 }),
        currency: char("currency", { length: 3 }),
        status: paymentStatus("status"),
        history: paymentStatus("history").array(),
      });
      const explicitDefault = schema.table("payments", {
        label: text("label"),
        id: integer("id").notNull().default(42),
        amount: numeric("amount", { precision: 8 }),
        currency: char("currency", { length: 3 }),
        status: paymentStatus("status"),
        history: paymentStatus("history").array(),
      });
      const config = (
        version: number,
        columns: Readonly<
          Record<string, "label" | "id" | "amount" | "currency" | "status" | "history">
        >,
        source: typeof table | typeof plain | typeof explicitDefault = table,
      ) =>
        compileDataConfig({
          connections: [{ id: "warehouse", env: "DATABASE_URL" }],
          sources: [
            oltpSourceRef("payments", source, {
              connection: "warehouse",
              version,
              columns,
              location,
            }),
          ],
          models: [],
          pipelines: [],
        });
      const first = await config(1, { label: "label" });
      const fields = {
        label: "label",
        id: "id",
        amount: "amount",
        currency: "currency",
        status: "status",
        history: "history",
      } as const;
      const next = await config(2, fields);
      const capture = () =>
        inspectPostgresDataSchema(
          [first.manifest, next.manifest],
          "warehouse",
          connection.connectionString,
        );
      await connection.pool.query("CREATE SCHEMA shape_proof");
      await connection.pool.query(
        "CREATE TYPE shape_proof.payment_status AS ENUM ('paid', 'pending')",
      );
      await connection.pool.query(
        "CREATE TABLE shape_proof.payments (label text, id serial, amount numeric(8), currency char(3), status shape_proof.payment_status, history shape_proof.payment_status[])",
      );
      const snapshot = await capture();
      const input = {
        baseline: { manifest: first.manifest, descriptors: new Map() },
        desired: { manifest: next.manifest, descriptors: new Map() },
        connection: "warehouse",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
        desiredSnapshot: snapshot,
      };
      const matched = createDataChangePlan(input);
      expect(matched.schemaState).toBe("matches-reviewed-target");
      expect(matched.nativeOperations).toEqual([]);
      await connection.pool.query(
        "ALTER TYPE shape_proof.payment_status RENAME VALUE 'paid' TO 'settled'",
      );
      const enumChanged = await capture();
      const wrongLabels = createDataChangePlan({
        ...input,
        actualSnapshot: enumChanged,
        desiredSnapshot: enumChanged,
      });
      expect(wrongLabels.schemaState).toBe("drift");
      expect(wrongLabels.nativeOperations).toEqual([
        { owner: "application", disposition: "manual" },
      ]);
      expect(wrongLabels.drift[0]?.attributes).toEqual(
        expect.arrayContaining(['["columns","status"]', '["columns","history"]']),
      );
      await connection.pool.query(
        "ALTER TYPE shape_proof.payment_status RENAME VALUE 'settled' TO 'paid'",
      );
      await connection.pool.query(
        "ALTER TABLE shape_proof.payments ALTER COLUMN amount TYPE numeric(8,2)",
      );
      const changed = await capture();
      const mismatch = createDataChangePlan({
        ...input,
        actualSnapshot: changed,
        desiredSnapshot: changed,
      });
      expect(mismatch.schemaState).toBe("drift");
      expect(mismatch.nativeOperations).toEqual([{ owner: "application", disposition: "manual" }]);
      await connection.pool.query(
        "ALTER TABLE shape_proof.payments ALTER COLUMN amount TYPE numeric(8,0), ALTER COLUMN id SET DEFAULT 42",
      );
      const differentDefault = await capture();
      await connection.pool.query("ALTER TABLE shape_proof.payments ALTER COLUMN id DROP DEFAULT");
      const withoutDefault = await capture();
      const unprovedSerial = createDataChangePlan({
        ...input,
        baselineSnapshot: withoutDefault,
        actualSnapshot: withoutDefault,
        desiredSnapshot: withoutDefault,
      });
      expect(unprovedSerial.schemaState).toBe("matches-baseline");
      expect(unprovedSerial.nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "manual",
          changes: [
            { node: "source:payments", kind: "required-column-added", field: "id", location },
          ],
        },
      ]);
      const replacement = await config(
        3,
        {
          label: "label",
          orderId: "id",
          amount: "amount",
          currency: "currency",
          status: "status",
          history: "history",
        },
        plain,
      );
      const keepMigration = {
        ...input,
        baseline: input.desired,
        desired: { manifest: replacement.manifest, descriptors: new Map() },
        applicationMigration: {
          artifact: "drizzle/remove-default.sql",
          sql: "ALTER TABLE shape_proof.payments ALTER COLUMN id DROP DEFAULT;",
          drizzleKitVersion: "0.31.0",
        },
      };
      expect(createDataChangePlan(keepMigration).nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "external-migration",
          artifact: "application/drizzle/remove-default.sql",
        },
      ]);
      const pending = createDataChangePlan({
        ...keepMigration,
        actualSnapshot: differentDefault,
        desiredSnapshot: differentDefault,
      });
      expect(pending.schemaState).toBe("drift");
      expect(pending.nativeOperations).toEqual(
        createDataChangePlan(keepMigration).nativeOperations,
      );
      const confirmed = createDataChangePlan({
        ...keepMigration,
        actualSnapshot: withoutDefault,
        desiredSnapshot: withoutDefault,
      });
      expect(confirmed.schemaState).toBe("matches-reviewed-target");
      expect(confirmed.nativeOperations).toEqual(pending.nativeOperations);
      const withoutSerialWithDefault = await config(3, fields, explicitDefault);
      const expectConstantDefault = createDataChangePlan({
        ...keepMigration,
        desired: { manifest: withoutSerialWithDefault.manifest, descriptors: new Map() },
        actualSnapshot: withoutDefault,
        desiredSnapshot: withoutDefault,
        applicationMigration: {
          ...keepMigration.applicationMigration,
          sql: "ALTER TABLE shape_proof.payments ALTER COLUMN id SET DEFAULT 42;",
        },
      });
      expect(expectConstantDefault.schemaState).toBe("drift");
      expect(expectConstantDefault.nativeOperations).toEqual(
        createDataChangePlan(keepMigration).nativeOperations,
      );
      await connection.pool.query(
        "ALTER TABLE shape_proof.payments ALTER COLUMN id SET DEFAULT 99",
      );
      const wrongConstantDefault = await capture();
      const noConstantDefault = await config(4, fields, plain);
      const ordinary = createDataChangePlan({
        ...keepMigration,
        baseline: { manifest: withoutSerialWithDefault.manifest, descriptors: new Map() },
        desired: { manifest: noConstantDefault.manifest, descriptors: new Map() },
        baselineSnapshot: differentDefault,
        actualSnapshot: wrongConstantDefault,
        desiredSnapshot: wrongConstantDefault,
      });
      expect(ordinary.schemaState).toBe("drift");
      expect(ordinary.nativeOperations).toEqual(confirmed.nativeOperations);
      expect(
        createDataChangePlan({
          ...keepMigration,
          baseline: { manifest: withoutSerialWithDefault.manifest, descriptors: new Map() },
          desired: { manifest: noConstantDefault.manifest, descriptors: new Map() },
          baselineSnapshot: differentDefault,
          actualSnapshot: withoutDefault,
          desiredSnapshot: withoutDefault,
        }).schemaState,
      ).toBe("matches-reviewed-target");
    }, 30_000);

    it("installs compiler SQL in public and serves validated published rows without runtime installers", async () => {
      const compiled = await compileDataConfig({
        connections: [{ id: "warehouse", env: "DATABASE_URL" }],
        sources: [],
        models: [
          {
            backend: "postgres",
            fact,
            connection: "warehouse",
            location: { file: "src/tests/DataCompiler.integration.spec.ts", line: 20, column: 1 },
          },
        ],
        pipelines: [],
      });
      const descriptor = await compileFact(fact);
      const generated = await generatePostgresFactSchema(descriptor);
      const migration = compiled.files["migrations/candidate.sql"];
      expect(migration).toBeTypeOf("string");
      const client = await connection.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("CREATE SCHEMA app");
        await client.query(
          "CREATE TABLE app.warehouse_candidates (application_owned TEXT PRIMARY KEY)",
        );
        await client.query("INSERT INTO app.warehouse_candidates VALUES ('preserve-me')");
        await client.query("SET LOCAL search_path=app,public");
        await client.query(migration);
        expect((await client.query("SELECT * FROM app.warehouse_candidates")).rows).toEqual([
          { application_owned: "preserve-me" },
        ]);
        expect(
          (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='app'")).rows,
        ).toEqual([{ tablename: "warehouse_candidates" }]);
        const metadata = await client.query<{ tablename: string }>(
          "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'warehouse_%' ORDER BY tablename",
        );
        expect(metadata.rows.map((entry) => entry.tablename)).toEqual([
          "warehouse_candidates",
          "warehouse_heads",
          "warehouse_models",
          "warehouse_mutations",
          "warehouse_receipts",
          "warehouse_snapshots",
          "warehouse_suppressions",
        ]);
        const physical = await client.query<{ name: string; sql_type: string; nullable: boolean }>(
          `SELECT attname AS name, format_type(atttypid, atttypmod) AS sql_type, NOT attnotnull AS nullable
         FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped AND attname LIKE 'c_%'
         ORDER BY attname`,
          [`public.${generated.tableName}`],
        );
        expect(physical.rows).toEqual(
          generated.columns.map((column) => ({
            name: column.name,
            sql_type: column.sqlType
              .replace(/^TIMESTAMPTZ\((\d)\)$/, "timestamp($1) with time zone")
              .toLowerCase(),
            nullable: column.nullable,
          })),
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const access: WarehouseAccess = {
        scope: { application: "compiler-test", environment: "test", tenant: "one" },
        actor: "operator",
        roles: ["read", "import", "publish"],
        columns: Object.keys(descriptor.columns),
        permissionEpoch: 0,
        privacyEpoch: 0,
      };
      const catalog = new PostgresWarehouseCatalog(connection.pool, descriptor, () => access);
      const writer = new PostgresWarehouseWriter(connection.pool, descriptor, () => access);
      const reader = new PostgresWarehouseReader(
        connection.pool,
        descriptor,
        () => access,
        "compiler-integration-cursor-secret-32bytes",
        cancellationPool,
      );
      const candidate = await catalog.createCandidate({
        access,
        id: randomUUID(),
        transformHash: "compiler-artifact",
        sourceRefs: ["payments"],
        expectedHead: null,
        partitionSelection: null,
        audit: {
          reason: "verify generated migration",
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        },
      });
      const row = validateRow(descriptor, {
        id: "payment-1",
        amount: "9007199254740993",
        at: "2026-09-27T10:00:00.000Z",
        note: null,
      });
      const receipt = await writer.write({
        access,
        candidateId: candidate.id,
        fence: candidate.fence,
        batchId: "one",
        attempt: 1,
        rows: [row],
      });
      expect(receipt).toMatchObject({ state: "durable", inserted: 1 });
      await catalog.sealCandidate({
        access,
        candidateId: candidate.id,
        fence: candidate.fence,
        expectedBatchIds: ["one"],
        quality,
        audit: { reason: "validated row", expectedRevision: 0, idempotencyKey: randomUUID() },
      });
      const snapshot = await catalog.publishCandidate({
        access,
        candidateId: candidate.id,
        fence: candidate.fence,
        audit: {
          reason: "publish generated schema data",
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        },
      });
      const page = await reader.read({
        access,
        snapshotId: snapshot.id,
        projection: ["id", "amount", "at", "note"],
        filters: [],
        order: [{ column: "id", direction: "asc" }],
        maxRows: 10,
        maxBytes: 4096,
        timeoutMs: 5000,
      });
      expect(page.rows).toEqual([row]);
    }, 120_000);
  },
);
