import { createHash, randomUUID } from "node:crypto";
import { char, integer, numeric, pgSchema, serial, text } from "drizzle-orm/pg-core";

import { postgresResource } from "@croco/testing-resources";
import { c, compileFact, defineFact, validateRow } from "@croco/warehouse-core";
import {
  generatePostgresFactSchema,
  PostgresWarehouseCatalog,
  PostgresWarehouseReader,
  PostgresWarehouseWriter,
} from "@croco/warehouse-postgres/facts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { compileDataConfig } from "../libs/compiler";
import { createDataChangePlan } from "../libs/changePlan";
import { oltpSourceRef } from "../libs/config";
import { inspectPostgresDataSchema } from "../libs/postgresInspection";

import type { PostgresTestConnection } from "@croco/testing-resources";
import type { WarehouseAccess, WarehouseQuality } from "@croco/warehouse-core/runtime";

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
