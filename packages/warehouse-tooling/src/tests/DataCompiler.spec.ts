import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { sql } from "drizzle-orm";
import { bigint, integer, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { c, defineFact } from "@croco/warehouse-core";
import { definePipeline, defineProjection } from "@croco/etl-core/pipeline";
import { compileDataConfig } from "../libs/compiler";
import { hash } from "../libs/artifactHash";
import { createDataChangePlan, verifyDataChangePlan } from "../libs/changePlan";
import { managedPostgresObjects, postgresColumnTypeHash } from "../libs/postgresInspection";
import { generateDataArtifacts } from "../libs/generate";
import { readReviewedDataArtifacts, readWorkspaceDataArtifacts } from "../libs/planArtifacts";
import {
  connectionRef,
  defineDataConfig,
  externalModel,
  oltpSourceRef,
  postgresModel,
} from "../libs/config";
import type { DataConfig, DataManifest } from "../libs/types";
import type { PostgresSchemaSnapshot } from "../libs/postgresInspection";

const location = { file: "src/data.ts", line: 3, column: 1 };
const table = pgTable("payments", {
  id: text("id").notNull(),
  at: timestamp("occurred_at", { withTimezone: true }).notNull(),
});
const fact = (description = "Payments", name = "payments") =>
  defineFact(name, {
    version: 1,
    kind: "transaction",
    scope: "tenant",
    description,
    grain: { description: "One payment", key: ["id"] },
    columns: { id: c.id(), at: c.instant({ precision: "millisecond" }) },
    time: { event: "at" },
    write: { mode: "append", duplicate: "ignore-identical", conflict: "reject" },
    sourceRefs: ["payments"],
  });
function fixture(description?: string): DataConfig {
  const target = fact(description);
  const schema = {
    format: "jsonl",
    encoding: "utf-8",
    fields: [
      { name: "id", type: "string" },
      { name: "at", type: "date" },
    ],
    limits: { maxBytes: 1024, maxRecords: 10, maxRowBytes: 1024 },
  } as const;
  const definition = definePipeline({
    id: "load_payments",
    version: 1,
    source: {
      id: "payments",
      partitions: [
        {
          id: "part",
          path: "/does/not/exist.jsonl",
          schema,
          revision: "a".repeat(64),
          replayability: "snapshot-stable",
        },
      ],
      coverage: {
        sourceRef: "payments",
        from: "2026-01-01",
        through: "2026-01-02",
        state: "complete",
        gaps: [],
        late: false,
      },
    },
    project: defineProjection({
      source: schema,
      target,
      columns: {
        id: { kind: "column", field: "id" },
        at: { kind: "column", field: "at", cast: "instant" },
      },
    }),
    load: "strict",
    resume: "checkpoint",
  });
  return defineDataConfig({
    connections: [connectionRef("primary", { env: "DATABASE_URL" })],
    sources: [
      oltpSourceRef("payments", table, {
        connection: "primary",
        columns: { id: "id", at: "at" },
        location,
      }),
    ],
    models: [postgresModel(target, { connection: "primary", location })],
    pipelines: [{ definition, location }],
    overlays: {
      production: {
        connections: { primary: { env: "PRODUCTION_DATABASE_URL" } },
        budgets: { rows: 100 },
      },
    },
  });
}
describe("data declaration compiler", () => {
  it("compiles actual pipeline declarations without opening files and deterministically reorders inputs", async () => {
    const base = fixture();
    const input = {
      ...base,
      connections: [...base.connections, connectionRef("secondary", { env: "SECONDARY_URL" })],
      sources: [
        ...base.sources,
        oltpSourceRef("other", table, { connection: "secondary", columns: { id: "id" }, location }),
      ],
    };
    const result = await compileDataConfig(input, { rootDir: "/project-a" });
    expect(
      await compileDataConfig(
        {
          ...input,
          connections: [...input.connections].reverse(),
          models: [...input.models].reverse(),
          sources: [...input.sources].reverse(),
        },
        { rootDir: "/project-b" },
      ),
    ).toEqual(result);
    expect(result.manifest.order).toEqual([
      "metadata:primary",
      "source:payments",
      "model:payments",
      "pipeline:load_payments",
      "source:other",
    ]);
    expect(
      result.manifest.nodes.find((node) => node.id === "source:payments")?.definition,
    ).toMatchObject({
      table: "payments",
      columns: { at: { name: "occurred_at", dataType: "date" } },
    });
    expect(result.files["migrations/candidate.sql"]).toContain("CREATE TABLE");
    expect(result.files["manifest.json"]).not.toContain("/does/not/exist");
    expect(result.manifest.nodes.every((node) => node.location.file === "src/data.ts")).toBe(true);
  });
  it("keeps documentation, semantics and physical hashes separate", async () => {
    const before = (await compileDataConfig(fixture())).manifest.nodes.find(
      (node) => node.kind === "model",
    );
    const after = (await compileDataConfig(fixture("Reworded docs"))).manifest.nodes.find(
      (node) => node.kind === "model",
    );
    expect(after?.semanticHash).toBe(before?.semanticHash);
    expect(after?.physicalHash).toBe(before?.physicalHash);
    expect(after?.documentationHash).not.toBe(before?.documentationHash);
    const overlay = await compileDataConfig(fixture(), { environment: "production" });
    expect(overlay.manifest.nodes).toEqual((await compileDataConfig(fixture())).manifest.nodes);
    expect(overlay.manifest.connections[0].env).toBe("PRODUCTION_DATABASE_URL");
  });
  it.each(["index", "InDeX"])("reserves the schema barrel for owned model %s", async (name) => {
    const input = fixture();
    const model = postgresModel(fact("Orders", name), { connection: "primary", location });
    await expect(
      compileDataConfig({ ...input, models: [...input.models, model] }),
    ).rejects.toMatchObject({
      code: "warehouse-tooling/invalid-config",
      reason: "reserved-schema-path",
      location,
    });
  });
  it("allows an external index model without re-exporting the schema barrel", async () => {
    const input = fixture();
    const model = externalModel(fact("Orders", "index"), {
      connection: "primary",
      schema: "reporting",
      table: "orders",
      location,
    });
    const original = await compileDataConfig(input);
    const result = await compileDataConfig({ ...input, models: [...input.models, model] });
    expect(result.files["descriptors/index.json"]).toBeDefined();
    expect(result.files["schema/index.ts"]).toContain('"./payments.ts"');
    expect(result.files["schema/index.ts"]).not.toContain('"./index.ts"');
    expect(result.manifest.artifacts).toMatchObject(original.manifest.artifacts);
  });
  it("emits no DDL for read-only external bindings and rejects pipeline writes to them", async () => {
    const input = fixture();
    const models = [
      externalModel(fact(), {
        connection: "primary",
        schema: "reporting",
        table: "payments",
        location,
      }),
    ];
    const result = await compileDataConfig({ ...input, models, pipelines: [] });
    expect(result.files["migrations/candidate.sql"]).toBeUndefined();
    await expect(compileDataConfig({ ...input, models })).rejects.toMatchObject({
      reason: "external-write",
    });
  });
  it("rejects missing and cyclic explicit dependencies", async () => {
    const input = fixture();
    const pipeline = input.pipelines[0];
    const withDependency = (dependency: string) => ({
      ...input,
      pipelines: [
        {
          ...pipeline,
          definition: {
            ...pipeline.definition,
            processor: {
              artifactHash: "b".repeat(64),
              dependencies: [dependency],
              process: (row: Readonly<Record<string, string | boolean | null>>) => row,
            },
          },
        },
      ],
    });
    await expect(compileDataConfig(withDependency("model:missing"))).rejects.toMatchObject({
      reason: "missing-dependency",
    });
    await expect(compileDataConfig(withDependency("pipeline:load_payments"))).rejects.toMatchObject(
      { reason: "dependency-cycle" },
    );
  });
  it("rejects conflicting logical versions and missing Drizzle fields", async () => {
    const input = fixture();
    await expect(
      compileDataConfig({
        ...input,
        models: [...input.models, { ...input.models[0], fact: { ...fact(), version: 2 } }],
      }),
    ).rejects.toMatchObject({ reason: "conflicting-version" });
    await expect(
      compileDataConfig({
        ...input,
        sources: [{ ...input.sources[0], columns: { id: "missing" } }],
      }),
    ).rejects.toMatchObject({ reason: "missing-oltp-column" });
  });
  it("rejects unsupported declarations, semantic overlays and credentials", async () => {
    const input = fixture();
    await expect(
      compileDataConfig({ ...input, schedule: "nightly" } as DataConfig),
    ).rejects.toMatchObject({ reason: "unsupported-field" });
    await expect(
      compileDataConfig({ ...input, overlays: { bad: { models: [] } } } as unknown as DataConfig),
    ).rejects.toMatchObject({ reason: "unsupported-field" });
    await expect(
      compileDataConfig({
        ...input,
        connections: [connectionRef("primary", { env: "postgres://secret@host" })],
      }),
    ).rejects.toMatchObject({ reason: "invalid-connection" });
    await expect(
      compileDataConfig({
        ...input,
        models: [{ ...input.models[0], location: { ...location, file: "../secret.ts" } }],
      }),
    ).rejects.toMatchObject({ reason: "invalid-location" });
  });
  it("rejects OLTP ownership collisions, changed types, deleted model keys and multiple migration databases", async () => {
    const input = fixture();
    const compiled = await compileDataConfig(input);
    const physical = compiled.manifest.nodes.find((node) => node.kind === "model")?.definition
      .table as string;
    const collision = pgTable(physical, { id: text("id").notNull() });
    await expect(
      compileDataConfig({
        ...input,
        sources: [
          ...input.sources,
          oltpSourceRef("collision", collision, {
            connection: "primary",
            columns: { id: "id" },
            location,
          }),
        ],
      }),
    ).rejects.toMatchObject({ reason: "duplicate-owner", location });
    const changed = pgTable("payments", {
      id: timestamp("id").notNull(),
      at: timestamp("at").notNull(),
    });
    await expect(
      compileDataConfig({
        ...input,
        sources: [
          oltpSourceRef("payments", changed, {
            connection: "primary",
            columns: { id: "id", at: "at" },
            location,
          }),
        ],
      }),
    ).rejects.toMatchObject({ reason: "source-type-mismatch", location });
    const changedFact = { ...fact(), columns: { at: c.instant({ precision: "millisecond" }) } };
    await expect(
      compileDataConfig({
        ...input,
        models: [postgresModel(changedFact, { connection: "primary", location })],
      }),
    ).rejects.toMatchObject({ reason: "WAREHOUSE_INVALID_GRAIN", location });
    await expect(
      compileDataConfig({
        ...input,
        connections: [...input.connections, connectionRef("second", { env: "SECOND_URL" })],
        models: [
          ...input.models,
          postgresModel({ ...fact(), name: "other" }, { connection: "second", location }),
        ],
      }),
    ).rejects.toMatchObject({ reason: "multiple-migration-connections" });
  });
  it("emits TypeScript schema modules executable with Node type stripping", async () => {
    const result = await compileDataConfig(fixture());
    const directory = await mkdtemp(join(process.cwd(), ".schema-test-"));
    try {
      await mkdir(join(directory, "schema"));
      for (const [path, content] of Object.entries(result.files))
        if (path.startsWith("schema/")) await writeFile(join(directory, path), content);
      const runner = join(directory, "verify.mjs");
      await writeFile(
        runner,
        'import * as schemas from "./schema/index.ts"; for (const exported of Object.values(schemas)) { const schema = await exported.schema; if (!schema.sql.includes("CREATE TABLE") || !schema.tableName) throw new Error("Invalid generated schema"); }',
      );
      expect(() =>
        execFileSync(process.execPath, ["--experimental-strip-types", runner], { stdio: "pipe" }),
      ).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("reserves every generated metadata table against application and external ownership", async () => {
    const input = fixture();
    const result = await compileDataConfig(input);
    const metadata = result.manifest.nodes.find((node) => node.kind === "metadata");
    expect(metadata).toMatchObject({
      id: "metadata:primary",
      version: 1,
      definition: {
        owner: "warehouse",
        connection: "primary",
        schema: "public",
        providerVersion: "postgres-facts-v1",
      },
    });
    expect(metadata?.physicalHash).toMatch(/^[a-f0-9]{64}$/);
    expect(metadata?.definition.nativeSqlHash).toMatch(/^[a-f0-9]{64}$/);
    const tables = metadata?.definition.tables as readonly string[];
    expect(tables).toEqual([
      "warehouse_candidates",
      "warehouse_heads",
      "warehouse_models",
      "warehouse_mutations",
      "warehouse_receipts",
      "warehouse_snapshots",
      "warehouse_suppressions",
    ]);
    const sourceLocation = { file: "src/application.ts", line: 10, column: 2 };
    const externalLocation = { file: "src/external.ts", line: 20, column: 4 };
    for (const name of tables) {
      const collision = pgTable(name, { id: text("id").notNull() });
      await expect(
        compileDataConfig({
          ...input,
          sources: [
            ...input.sources,
            oltpSourceRef("reserved", collision, {
              connection: "primary",
              columns: { id: "id" },
              location: sourceLocation,
            }),
          ],
        }),
      ).rejects.toMatchObject({ reason: "duplicate-owner", location: sourceLocation });
      const external = externalModel(
        { ...fact(), name: "external_fact" },
        { connection: "primary", schema: "public", table: name, location: externalLocation },
      );
      await expect(
        compileDataConfig({ ...input, models: [external, ...input.models] }),
      ).rejects.toMatchObject({ reason: "duplicate-owner", location: externalLocation });
      await expect(
        compileDataConfig({ ...input, models: [...input.models, external] }),
      ).rejects.toMatchObject({ reason: "duplicate-owner", location: externalLocation });
    }
    const second = postgresModel(
      { ...fact(), name: "other_model" },
      { connection: "primary", location: { ...location, line: 50 } },
    );
    const multiple = { ...input, models: [...input.models, second] };
    expect(await compileDataConfig(multiple)).toEqual(
      await compileDataConfig({ ...multiple, models: [...multiple.models].reverse() }),
    );
    expect(result.manifest.nodes.find((node) => node.kind === "model")?.dependencies).toContain(
      "metadata:primary",
    );
  });
  it("rejects a source location equal to the parent directory", async () => {
    const input = fixture();
    await expect(
      compileDataConfig({
        ...input,
        sources: [{ ...input.sources[0], location: { ...location, file: ".." } }],
      }),
    ).rejects.toMatchObject({ reason: "invalid-location" });
  });
});

describe("data change plan", () => {
  function emptyScope(...manifests: DataManifest[]) {
    const scope = managedPostgresObjects(manifests, "primary");
    return {
      formatVersion: 1 as const,
      connection: "primary",
      scopeHash: hash(scope),
      objects: scope.map(({ schema, table }) => ({
        schema,
        table,
        state: "missing" as const,
        attributes: {},
      })),
    };
  }

  async function review(config: DataConfig, path: string) {
    await generateDataArtifacts(path, await compileDataConfig(config), {
      migrationId: "001_reviewed",
    });
    return readReviewedDataArtifacts(path);
  }

  it("rejects a non-string node ID in a manifest matching the approved hash", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const { manifest } = await review(fixture(), join(directory, "desired"));
      const invalid = {
        ...manifest,
        nodes: manifest.nodes.map((node) => ({ ...node, id: null })),
      };
      await writeFile(join(directory, "desired/manifest.json"), JSON.stringify(invalid));
      await expect(
        readWorkspaceDataArtifacts(directory, "desired", hash(invalid)),
      ).rejects.toMatchObject({
        reason: "invalid-plan-node",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("separates documentation-only changes and detects a changed artifact", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const baseline = await review(fixture("Old wording"), join(directory, "baseline"));
      const desired = await review(fixture("New wording"), join(directory, "desired"));
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      const plan = createDataChangePlan(input);
      expect(plan.changes).toEqual([{ node: "model:payments", kind: "documentation", location }]);
      expect(plan.nativeOperations).toEqual([]);
      expect(plan.compatibility).toBe("compatible");
      expect(plan.impact).toEqual([]);
      verifyDataChangePlan(plan, input);
      const desiredNode = desired.manifest.nodes.find(({ id }) => id === "model:payments");
      Object.assign(desiredNode?.location ?? {}, { line: 100 });
      expect(plan.changes[0]?.location.line).toBe(location.line);
      expect(Object.isFrozen(plan.changes[0]?.location)).toBe(true);
      const sqlPath = join(directory, "desired/migrations/001_reviewed.sql");
      await writeFile(sqlPath, "SELECT 1");
      await expect(readReviewedDataArtifacts(join(directory, "desired"))).rejects.toMatchObject({
        reason: "artifact-hash-mismatch",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires a version and flags grain and required fields for backfill", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const { name: _name, columns, ...payment } = fact();
      const baseColumns = { ...columns, region: c.string(), note: c.nullable(c.string()) };
      const desiredColumns = {
        ...baseColumns,
        note: c.string(),
        memo: c.nullable(c.string()),
        category: c.string(),
      };
      const base = defineFact<typeof baseColumns>("payments", {
        ...payment,
        version: 1,
        columns: baseColumns,
      });
      const next = defineFact<typeof desiredColumns>("payments", {
        ...payment,
        version: 2,
        grain: { description: "One payment per region", key: ["id", "region"] },
        columns: desiredColumns,
      });
      const readFact = (fact: (typeof config.models)[number]["fact"], label: string) =>
        review(
          {
            ...config,
            sources: [],
            pipelines: [],
            models: [
              postgresModel({ ...fact, sourceRefs: [] }, { connection: "primary", location }),
            ],
          },
          join(directory, label),
        );
      const baseline = await readFact(base, "baseline");
      const desired = await readFact(next, "desired");
      const unversioned = await readFact({ ...next, version: 1 }, "unversioned");
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      const plan = createDataChangePlan(input);
      expect(plan.compatibility).toBe("breaking");
      expect(plan.changes).toContainEqual({
        node: "model:payments",
        kind: "nullable-column-added",
        field: "memo",
        location,
      });
      expect(plan.backfillRequirements).toEqual([
        { node: "model:payments", kind: "required-column-added", field: "category", location },
        { node: "model:payments", kind: "required-column", field: "note", location },
        { node: "model:payments", kind: "grain-or-identity", location },
      ]);
      expect(plan.validationSteps).toEqual([
        "expand",
        "backfill",
        "validate",
        "cutover",
        "review-migration-ownership-and-artifacts",
      ]);
      expect(plan.nativeOperations).toEqual([
        {
          owner: "warehouse",
          disposition: "review-generated-sql",
          artifact: "desired/migrations/001_reviewed.sql",
        },
        { owner: "warehouse", disposition: "manual", changes: plan.backfillRequirements },
      ]);
      const nullableColumns = { ...baseColumns, memo: c.nullable(c.string()) };
      const nullableOnly = await readFact(
        defineFact<typeof nullableColumns>("payments", {
          ...payment,
          version: 2,
          columns: nullableColumns,
        }),
        "nullable-only",
      );
      const nullableScope = emptyScope(baseline.manifest, nullableOnly.manifest);
      const nullablePlan = createDataChangePlan({
        ...input,
        desired: nullableOnly,
        baselineSnapshot: nullableScope,
        actualSnapshot: nullableScope,
      });
      expect(nullablePlan.compatibility).toBe("requires-review");
      expect(nullablePlan.backfillRequirements).toEqual([
        { node: "model:payments", kind: "physical-binding", location },
      ]);
      expect(nullablePlan.nativeOperations).toContainEqual({
        owner: "warehouse",
        disposition: "manual",
        changes: nullablePlan.backfillRequirements,
      });
      const nameOnly = {
        ...snapshot,
        objects: snapshot.objects.map((object) => ({ ...object, state: "present" as const })),
      };
      expect(() =>
        createDataChangePlan({ ...input, actualSnapshot: nameOnly, desiredSnapshot: nameOnly }),
      ).toThrow(expect.objectContaining({ reason: "invalid-schema-snapshot" }));
      const missingTarget = createDataChangePlan({ ...input, desiredSnapshot: snapshot });
      expect(missingTarget.schemaState).toBe("matches-baseline");
      expect(missingTarget.nativeOperations).toEqual(plan.nativeOperations);
      const relationsWithoutFactColumns = {
        ...snapshot,
        objects: snapshot.objects.map((object) => ({
          ...object,
          state: "present" as const,
          attributes: {
            '["kind"]': hash("r"),
            '["owner"]': hash("fixture_owner"),
            '["view"]': hash(null),
            '["partitioning"]': hash(null),
          },
        })),
      };
      const incompleteTarget = createDataChangePlan({
        ...input,
        actualSnapshot: relationsWithoutFactColumns,
        desiredSnapshot: relationsWithoutFactColumns,
      });
      expect(incompleteTarget.schemaState).toBe("drift");
      expect(incompleteTarget.nativeOperations).toEqual(plan.nativeOperations);
      const desiredModel = desired.manifest.nodes.find(({ id }) => id === "model:payments");
      const physical = desiredModel?.definition.columns as { readonly name: string }[];
      const wrongFactTypes = {
        ...relationsWithoutFactColumns,
        objects: relationsWithoutFactColumns.objects.map((object) =>
          object.table === desiredModel?.definition.table
            ? {
                ...object,
                attributes: {
                  ...object.attributes,
                  ...Object.fromEntries(
                    physical.flatMap(({ name }) => [
                      [JSON.stringify(["columns", name]), hash("integer")],
                      [JSON.stringify(["column-type", name]), hash("integer")],
                      [JSON.stringify(["column-nullable", name]), hash(true)],
                    ]),
                  ),
                },
              }
            : object,
        ),
      };
      const wrongFact = createDataChangePlan({
        ...input,
        actualSnapshot: wrongFactTypes,
        desiredSnapshot: wrongFactTypes,
      });
      expect(wrongFact.schemaState).toBe("drift");
      expect(wrongFact.nativeOperations).toEqual(plan.nativeOperations);
      const declaredColumns = physical as {
        readonly name: string;
        sqlType: string;
        nullable: boolean;
      }[];
      const installedCatalog = {
        ...relationsWithoutFactColumns,
        objects: relationsWithoutFactColumns.objects.map((object) =>
          object.table === desiredModel?.definition.table
            ? {
                ...object,
                attributes: {
                  ...object.attributes,
                  ...Object.fromEntries(
                    declaredColumns.flatMap(({ name, sqlType, nullable }) => [
                      [JSON.stringify(["columns", name]), hash(name)],
                      [JSON.stringify(["column-type", name]), postgresColumnTypeHash(sqlType)],
                      [JSON.stringify(["column-nullable", name]), hash(nullable)],
                    ]),
                  ),
                },
              }
            : object,
        ),
      };
      const installed = createDataChangePlan({
        ...input,
        actualSnapshot: installedCatalog,
        desiredSnapshot: installedCatalog,
      });
      expect(installed.schemaState).toBe("matches-reviewed-target");
      expect(installed.nativeOperations).toEqual(plan.nativeOperations);
      const generatedSql = await readFile(
        join(directory, "desired/migrations/001_reviewed.sql"),
        "utf8",
      );
      const previousSql = await readFile(
        join(directory, "baseline/migrations/001_reviewed.sql"),
        "utf8",
      );
      expect(previousSql).not.toBe(generatedSql);
      for (const sql of [previousSql, generatedSql]) {
        expect(() =>
          createDataChangePlan({
            ...input,
            applicationMigration: { artifact: "copied.sql", drizzleKitVersion: "0.31.0", sql },
          }),
        ).toThrow(expect.objectContaining({ reason: "conflicting-migration-owners" }));
      }

      const unversionedSnapshot = emptyScope(baseline.manifest, unversioned.manifest);
      expect(() =>
        createDataChangePlan({
          ...input,
          desired: unversioned,
          baselineSnapshot: unversionedSnapshot,
          actualSnapshot: unversionedSnapshot,
        }),
      ).toThrow(expect.objectContaining({ reason: "declaration-version-required" }));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("versions same-typed source remaps and preserves the path through an unchanged pipeline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const payments = pgTable("payments", {
        gross: text("gross").notNull(),
        net: text("net").notNull(),
        at: timestamp("occurred_at", { withTimezone: true }).notNull(),
        memo: text("memo").generatedAlwaysAs(sql`'note'`),
      });
      const revision = (field: "gross" | "net", version: number): DataConfig => ({
        ...config,
        sources: [
          oltpSourceRef("payments", payments, {
            version,
            connection: "primary",
            columns: { id: field, at: "at" },
            location: { ...location, file: "src/orders.ts" },
          }),
        ],
      });
      const baseline = await review(revision("gross", 1), join(directory, "baseline"));
      const bad = await review(revision("net", 1), join(directory, "bad"));
      const desired = await review(revision("net", 2), join(directory, "desired"));
      const scope = emptyScope(baseline.manifest, desired.manifest);
      const snapshot = {
        ...scope,
        objects: scope.objects.map((object) =>
          object.table === "payments"
            ? {
                ...object,
                state: "present" as const,
                attributes: {
                  '["kind"]': hash("r"),
                  '["owner"]': hash("application"),
                  '["partitioning"]': hash(null),
                  '["view"]': hash(null),
                  '["columns","gross"]': hash("gross"),
                  '["columns","net"]': hash("net"),
                  '["column-type","net"]': hash("text"),
                  '["column-nullable","net"]': hash(false),
                  '["column-without-default","net"]': hash(true),
                  '["columns","occurred_at"]': hash("at"),
                  '["column-type","occurred_at"]': postgresColumnTypeHash(
                    "timestamp with time zone",
                  ),
                  '["column-nullable","occurred_at"]': hash(false),
                  '["column-without-default","occurred_at"]': hash(true),
                },
              }
            : object,
        ),
      };

      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      expect(() => createDataChangePlan({ ...input, desired: bad })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      const plan = createDataChangePlan(input);
      expect(plan.changes).toEqual([
        {
          node: "source:payments",
          kind: "source-mapping",
          field: "id",
          location: { ...location, file: "src/orders.ts" },
        },
      ]);
      expect(plan.nativeOperations).toEqual([]);
      const remappedTarget = {
        ...snapshot,
        objects: snapshot.objects.map((object) => {
          if (object.state !== "present") return object;
          const { '["columns","gross"]': _retired, ...attributes } = object.attributes;
          return { ...object, attributes };
        }),
      };
      const remapWithoutOldColumn = createDataChangePlan({
        ...input,
        actualSnapshot: remappedTarget,
        desiredSnapshot: remappedTarget,
      });
      expect(remapWithoutOldColumn.drift).toContainEqual(
        expect.objectContaining({ table: "payments", attributes: ['["columns","gross"]'] }),
      );
      expect(remapWithoutOldColumn.nativeOperations).toEqual([
        { owner: "application", disposition: "manual", changes: plan.changes },
      ]);
      const pendingSnapshot = {
        ...snapshot,
        objects: snapshot.objects.map((object) => {
          if (object.state !== "present") return object;
          const attributes: Record<string, string> = { ...object.attributes };
          delete attributes['["columns","net"]'];
          delete attributes['["column-type","net"]'];
          delete attributes['["column-nullable","net"]'];
          delete attributes['["column-without-default","net"]'];
          return { ...object, attributes };
        }),
      };
      const remap = createDataChangePlan({
        ...input,
        baselineSnapshot: pendingSnapshot,
        actualSnapshot: pendingSnapshot,
        applicationMigration: {
          artifact: "add-net.sql",
          drizzleKitVersion: "0.31.0",
          sql: "ALTER TABLE payments ADD COLUMN net text NOT NULL;",
        },
      });
      expect(remap.nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "external-migration",
          artifact: "application/add-net.sql",
        },
        { owner: "application", disposition: "manual", changes: plan.changes },
      ]);
      const combinedDesired = await review(
        {
          ...config,
          sources: [
            oltpSourceRef("payments", payments, {
              version: 2,
              connection: "primary",
              columns: { id: "net", at: "at", memo: "memo" },
              location: { ...location, file: "src/orders.ts" },
            }),
          ],
        },
        join(directory, "combined"),
      );
      const combinedSnapshot = {
        ...pendingSnapshot,
        scopeHash: emptyScope(baseline.manifest, combinedDesired.manifest).scopeHash,
      };
      const combinedInput = {
        ...input,
        desired: combinedDesired,
        baselineSnapshot: combinedSnapshot,
        actualSnapshot: combinedSnapshot,
      };
      expect(createDataChangePlan(combinedInput).nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "manual",
          changes: [
            expect.objectContaining({ kind: "source-mapping", field: "id" }),
            expect.objectContaining({ kind: "nullable-column-added", field: "memo" }),
            expect.objectContaining({ kind: "source-default-unverified", field: "memo" }),
          ],
        },
      ]);
      const combinedWithSql = createDataChangePlan({
        ...combinedInput,
        applicationMigration: {
          artifact: "add-net-and-memo.sql",
          drizzleKitVersion: "0.31.0",
          sql: "ALTER TABLE payments ADD COLUMN net text NOT NULL, ADD COLUMN memo text GENERATED ALWAYS AS ('note') STORED;",
        },
      });
      expect(combinedWithSql.nativeOperations).toContainEqual({
        owner: "application",
        disposition: "manual",
        changes: [
          expect.objectContaining({ kind: "source-mapping", field: "id" }),
          expect.objectContaining({ kind: "source-default-unverified", field: "memo" }),
        ],
      });
      expect(plan.impactEdges).toContainEqual({
        from: "source:payments",
        to: "pipeline:load_payments",
      });
      expect(plan.impactEdges).toContainEqual({
        from: "pipeline:load_payments",
        to: "model:payments",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires a pipeline version when its cast target changes and treats external bindings as readers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const { name: _name, columns, ...payment } = fact();
      const preciseTarget = defineFact("payments", {
        ...payment,
        version: 2,
        columns: { ...columns, at: c.instant({ precision: "second" }) },
      });
      const { grain: _grain, ...refOptions } = payment;
      const reference = defineFact("payment_reference", {
        ...refOptions,
        columns,
        grain: { description: "Read-only payment", key: ["id"] },
      });
      const external = externalModel(reference, {
        connection: "primary",
        schema: "public",
        table: "payments",
        location,
      });
      const baseline = await review(
        { ...config, models: [...config.models, external] },
        join(directory, "baseline"),
      );
      const revision = (version: number): DataConfig => ({
        ...config,
        models: [postgresModel(preciseTarget, { connection: "primary", location }), external],
        pipelines: config.pipelines.map((entry) => ({
          ...entry,
          definition: {
            ...entry.definition,
            version,
            project: defineProjection({
              source: entry.definition.project.source,
              target: preciseTarget,
              columns: {
                id: { kind: "column", field: "id" },
                at: { kind: "column", field: "at", cast: "instant" },
              },
            }),
          },
        })),
      });
      const bad = await review(revision(1), join(directory, "bad"));
      const desired = await review(revision(2), join(directory, "desired"));
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      expect(() => createDataChangePlan({ ...input, desired: bad })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      const plan = createDataChangePlan(input);
      expect(plan.changes).toContainEqual({
        node: "pipeline:load_payments",
        kind: "projection",
        location,
      });
      expect(plan.managedOwners.filter(({ table }) => table === "payments")).toEqual([
        {
          schema: "public",
          table: "payments",
          owner: "application",
          columns: ["id", "occurred_at"],
        },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains the outgoing warehouse review when a model becomes an external reader", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = { ...fixture(), pipelines: [] };
      const payment = fact();
      const retained = postgresModel(
        { ...payment, name: "retained" },
        { connection: "primary", location },
      );
      const baseline = await review(
        { ...config, models: [...config.models, retained] },
        join(directory, "baseline"),
      );
      const external = externalModel(payment, {
        connection: "primary",
        schema: "public",
        table: "payment_view",
        location,
      });
      const desired = await review(
        { ...config, models: [retained, external] },
        join(directory, "desired"),
      );
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      expect(
        createDataChangePlan({
          baseline,
          desired,
          connection: "primary",
          baselineSnapshot: snapshot,
          actualSnapshot: snapshot,
        }).nativeOperations,
      ).toEqual([
        {
          owner: "warehouse",
          disposition: "manual",
          changes: [{ node: "model:payments", kind: "physical-binding", location }],
        },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects source definitions that would broaden the catalog scope", async () => {
    const { manifest } = await compileDataConfig(fixture());
    for (const owner of ["application", "external"] as const) {
      const nodes = manifest.nodes.map((node) => {
        if (node.kind !== "source") return node;
        const definition = { ...node.definition, owner, table: "alternate" };
        return {
          ...node,
          definition,
          physicalHash: owner === "external" ? hash(definition) : node.physicalHash,
        };
      });
      expect(() => managedPostgresObjects([{ ...manifest, nodes }], "primary")).toThrow(
        expect.objectContaining({ reason: "invalid-plan-owner" }),
      );
    }
  });

  it("requires a data move when an unchanged warehouse fact changes databases", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const { pipelines: _pipelines, ...original } = fixture();
      const config = {
        ...original,
        pipelines: [],
        connections: [...original.connections, connectionRef("archive", { env: "ARCHIVE_DB_URL" })],
      };
      const baseline = await review(config, join(directory, "baseline"));
      const desired = await review(
        { ...config, models: config.models.map((model) => ({ ...model, connection: "archive" })) },
        join(directory, "desired"),
      );
      const owned = managedPostgresObjects([baseline.manifest, desired.manifest], "archive");
      const snapshot = {
        formatVersion: 1 as const,
        connection: "archive",
        scopeHash: hash(owned),
        objects: owned.map(({ schema, table }) => ({
          schema,
          table,
          state: "missing" as const,
          attributes: {},
        })),
      };
      const plan = createDataChangePlan({
        baseline,
        desired,
        connection: "archive",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      });
      expect(plan.backfillRequirements).toContainEqual({
        node: "model:payments",
        kind: "physical-binding",
        location,
      });
      expect(plan.nativeOperations).toContainEqual({
        owner: "warehouse",
        disposition: "manual",
        changes: plan.backfillRequirements,
      });
      expect(plan.validationSteps).toContain("cutover");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains application SQL until the observed catalog proves the declared column change", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const tableBefore = pgTable("payments", {
        id: text("id").notNull(),
        at: timestamp("paid_at", { withTimezone: true, precision: 6 }).notNull(),
      });
      const tableAfter = pgTable("payments", {
        id: text("id").notNull(),
        at: timestamp("paid_at", { withTimezone: true, precision: 3 }).notNull(),
        memo: text("memo"),
      });
      const baseline = await review(
        {
          connections: [connectionRef("primary", { env: "DB_URL" })],
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableBefore, {
              version: 1,
              columns: { id: "id", at: "at" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "baseline"),
      );
      const desired = await review(
        {
          ...fixture(),
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableAfter, {
              version: 2,
              columns: { id: "id", at: "at", memo: "memo" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "desired"),
      );
      const scope = emptyScope(baseline.manifest, desired.manifest);
      const snapshot = (precision: string, memo: boolean, index: boolean, kind = "r") => ({
        ...scope,
        objects: [
          {
            schema: "public",
            table: "payments",
            state: "present" as const,
            attributes: {
              '["kind"]': hash(kind),
              '["owner"]': hash("test"),
              '["partitioning"]': hash(null),
              '["view"]': hash(null),
              '["columns","id"]': hash("test_id"),
              '["column-type","id"]': hash("text"),
              '["column-nullable","id"]': hash(false),
              '["column-without-default","id"]': hash(true),
              '["columns","paid_at"]': hash(`test-paid-at-${precision}`),
              '["column-type","paid_at"]': hash(["timestamp", precision, "with time zone"]),
              '["column-nullable","paid_at"]': hash(false),
              '["column-without-default","paid_at"]': hash(true),
              ...(memo
                ? {
                    '["columns","memo"]': hash("test_memo"),
                    '["column-type","memo"]': hash("text"),
                    '["column-nullable","memo"]': hash(true),
                    '["column-without-default","memo"]': hash(true),
                  }
                : {}),
              ...(index ? { '["indexes","unrelated"]': hash("test_index") } : {}),
            },
          },
        ],
      });
      const applicationMigration = {
        artifact: "drizzle/change.sql",
        sql: "ALTER TABLE payments ADD COLUMN memo text, ALTER COLUMN paid_at TYPE timestamptz(3);",
        drizzleKitVersion: "0.31.0",
      };
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot("6", false, false),
        applicationMigration,
      };
      const indexOnly = snapshot("6", true, true);
      const unsafeMatch = createDataChangePlan({
        ...input,
        actualSnapshot: indexOnly,
        desiredSnapshot: indexOnly,
      });
      expect(unsafeMatch.schemaState).toBe("drift");
      expect(unsafeMatch.nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "external-migration",
          artifact: "application/drizzle/change.sql",
        },
      ]);
      const confirmed = snapshot("3", true, false);
      const completed = createDataChangePlan({
        ...input,
        actualSnapshot: confirmed,
        desiredSnapshot: confirmed,
      });
      expect(completed.schemaState).toBe("matches-reviewed-target");
      expect(completed.nativeOperations).toEqual(unsafeMatch.nativeOperations);
      const sqlWithUnobservedIndex = createDataChangePlan({
        ...input,
        actualSnapshot: confirmed,
        desiredSnapshot: confirmed,
        applicationMigration: {
          ...applicationMigration,
          sql: `${applicationMigration.sql} CREATE INDEX scoped_memo ON payments (memo);`,
        },
      });
      expect(sqlWithUnobservedIndex.schemaState).toBe("matches-reviewed-target");
      expect(sqlWithUnobservedIndex.nativeOperations).toEqual(unsafeMatch.nativeOperations);
      expect(sqlWithUnobservedIndex.id).not.toBe(completed.id);

      const preexistingPrecision = createDataChangePlan({
        ...input,
        baselineSnapshot: snapshot("3", false, false),
        actualSnapshot: confirmed,
        desiredSnapshot: confirmed,
      });
      expect(preexistingPrecision.schemaState).toBe("drift");

      const view = snapshot("3", true, false, "v");
      const viewReplacement = createDataChangePlan({
        ...input,
        actualSnapshot: view,
        desiredSnapshot: view,
      });
      expect(viewReplacement.schemaState).toBe("drift");
      expect(viewReplacement.nativeOperations).toEqual(unsafeMatch.nativeOperations);

      const expanded = await review(
        {
          ...fixture(),
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableAfter, {
              version: 1,
              columns: { id: "id", at: "at", memo: "memo" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "with-removed-column"),
      );
      const withoutMemo = await review(
        {
          ...fixture(),
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableAfter, {
              version: 2,
              columns: { id: "id", at: "at" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "without-removed-column"),
      );
      const removalTarget = snapshot("3", false, false);
      const removal = {
        ...input,
        baseline: expanded,
        desired: withoutMemo,
        baselineSnapshot: confirmed,
        actualSnapshot: removalTarget,
        desiredSnapshot: removalTarget,
        applicationMigration: {
          ...applicationMigration,
          sql: "ALTER TABLE payments DROP COLUMN memo;",
        },
      };
      const removedColumn = createDataChangePlan(removal);
      expect(removedColumn.schemaState).toBe("matches-reviewed-target");
      expect(removedColumn.nativeOperations).toEqual([
        unsafeMatch.nativeOperations[0],
        {
          owner: "application",
          disposition: "manual",
          changes: [{ node: "source:payments", kind: "column-removed", field: "memo", location }],
        },
      ]);
      const removalWithoutSql = createDataChangePlan({
        ...removal,
        applicationMigration: undefined,
      });
      expect(removalWithoutSql.schemaState).toBe("matches-reviewed-target");
      expect(removalWithoutSql.nativeOperations).toEqual(removedColumn.nativeOperations.slice(1));
      const unknownTarget = createDataChangePlan({
        ...removal,
        desiredSnapshot: {
          ...removalTarget,
          objects: removalTarget.objects.map((object) => ({
            ...object,
            state: "unknown",
            attributes: {},
          })),
        },
      });
      expect(unknownTarget.schemaState).toBe("unknown");
      expect(unknownTarget.nativeOperations).toEqual(removedColumn.nativeOperations);
      const retainedColumn = createDataChangePlan({
        ...removal,
        actualSnapshot: confirmed,
        desiredSnapshot: confirmed,
        applicationMigration: {
          ...applicationMigration,
          sql: "CREATE INDEX scoped_memo ON payments (memo);",
        },
      });
      expect(retainedColumn.schemaState).toBe("matches-reviewed-target");
      expect(retainedColumn.nativeOperations).toEqual(unsafeMatch.nativeOperations);
      for (const incorrectPreimage of [
        view,
        {
          ...confirmed,
          objects: confirmed.objects.map((object) => ({
            ...object,
            attributes: { ...object.attributes, '["column-type","memo"]': hash("integer") },
          })),
        },
      ]) {
        expect(
          createDataChangePlan({ ...removal, baselineSnapshot: incorrectPreimage }).schemaState,
        ).toBe("drift");
      }
      const indexOnlyMigration = createDataChangePlan({
        ...input,
        baseline: expanded,
        desired: expanded,
        baselineSnapshot: confirmed,
        actualSnapshot: confirmed,
        desiredSnapshot: confirmed,
        applicationMigration: {
          ...applicationMigration,
          sql: "CREATE INDEX scoped_memo ON payments (memo);",
        },
      });
      expect(indexOnlyMigration.nativeOperations).toEqual(unsafeMatch.nativeOperations);
      expect(indexOnlyMigration.compatibility).toBe("requires-review");
      const outstandingIndex = createDataChangePlan({
        ...input,
        baseline: expanded,
        desired: expanded,
        applicationMigration: undefined,
        baselineSnapshot: confirmed,
        actualSnapshot: confirmed,
        desiredSnapshot: snapshot("3", true, true),
      });
      expect(outstandingIndex.drift).toEqual([]);
      expect(outstandingIndex.schemaState).toBe("drift");
      expect(outstandingIndex.validationSteps).toContain("reconcile-managed-schema");

      const withAlias = await review(
        {
          ...fixture(),
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableBefore, {
              version: 1,
              columns: { id: "id", oldId: "id", at: "at" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "alias-baseline"),
      );
      const mixed = await review(
        {
          ...fixture(),
          pipelines: [],
          sources: [
            oltpSourceRef("payments", tableAfter, {
              version: 2,
              columns: { id: "id", at: "at", memo: "memo" },
              location,
              connection: "primary",
            }),
          ],
        },
        join(directory, "mixed-desired"),
      );
      const mixedScope = emptyScope(withAlias.manifest, mixed.manifest);
      const withApplicationEvidence = (present: PostgresSchemaSnapshot) => ({
        ...mixedScope,
        objects: [
          ...mixedScope.objects.filter(({ table }) => table !== "payments"),
          ...present.objects,
        ],
      });
      const installedApplication = withApplicationEvidence(confirmed);
      const outstandingWarehouse = createDataChangePlan({
        ...input,
        baseline: withAlias,
        desired: mixed,
        baselineSnapshot: withApplicationEvidence(input.baselineSnapshot),
        actualSnapshot: installedApplication,
        desiredSnapshot: installedApplication,
      });
      expect(outstandingWarehouse.nativeOperations).toEqual([
        unsafeMatch.nativeOperations[0],
        {
          owner: "warehouse",
          disposition: "review-generated-sql",
          artifact: "desired/migrations/001_reviewed.sql",
        },
      ]);
      const unknownBaseline = withApplicationEvidence({
        ...input.baselineSnapshot,
        objects: input.baselineSnapshot.objects.map((object) => ({
          ...object,
          state: "unknown" as const,
          attributes: {},
        })),
      });
      const unprovenApplication = createDataChangePlan({
        ...input,
        baseline: withAlias,
        desired: mixed,
        baselineSnapshot: unknownBaseline,
        actualSnapshot: installedApplication,
        desiredSnapshot: installedApplication,
      });
      expect(unprovenApplication.schemaState).toBe("unknown");
      expect(unprovenApplication.nativeOperations).toContainEqual(unsafeMatch.nativeOperations[0]);

      const samePrecision = await review(
        {
          ...fixture(),
          models: [],
          pipelines: [],
          sources: [
            oltpSourceRef(
              "payments",
              pgTable("payments", {
                id: text("id").notNull(),
                at: timestamp("paid_at", { withTimezone: true, precision: 6 }).notNull(),
                memo: text("memo"),
              }),
              {
                version: 2,
                columns: { id: "id", at: "at", memo: "memo" },
                location,
                connection: "primary",
              },
            ),
          ],
        },
        join(directory, "same-precision"),
      );
      expect(
        createDataChangePlan({
          ...input,
          desired: samePrecision,
          actualSnapshot: input.baselineSnapshot,
        }).nativeOperations,
      ).toEqual(unsafeMatch.nativeOperations);
      const alreadyHasColumn = snapshot("6", true, false);
      expect(
        createDataChangePlan({
          ...input,
          desired: samePrecision,
          baselineSnapshot: alreadyHasColumn,
          actualSnapshot: alreadyHasColumn,
        }).nativeOperations,
      ).toEqual(unsafeMatch.nativeOperations);
      expect(
        createDataChangePlan({
          ...input,
          desired: samePrecision,
          baselineSnapshot: alreadyHasColumn,
          actualSnapshot: input.baselineSnapshot,
        }).nativeOperations,
      ).toEqual(unsafeMatch.nativeOperations);
      const wrongExistingColumn = {
        ...alreadyHasColumn,
        objects: alreadyHasColumn.objects.map((object) => ({
          ...object,
          attributes: {
            ...object.attributes,
            '["column-type","memo"]': hash("integer"),
            '["column-nullable","memo"]': hash(false),
          },
        })),
      };
      expect(
        createDataChangePlan({
          ...input,
          desired: samePrecision,
          baselineSnapshot: wrongExistingColumn,
          actualSnapshot: wrongExistingColumn,
          desiredSnapshot: wrongExistingColumn,
        }).nativeOperations,
      ).toEqual(unsafeMatch.nativeOperations);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("checks the old catalog shape when a physical column moves between source mappings", async () => {
    const declarations = async (version: number, precision: 3 | 6) => {
      const payments = pgTable("payments", {
        id: text("id").notNull(),
        at: timestamp("paid_at", { withTimezone: true, precision }).notNull(),
      });
      const options = { version, location, connection: "primary" } as const;
      const { manifest } = await compileDataConfig({
        ...fixture(),
        models: [],
        pipelines: [],
        sources: [
          oltpSourceRef("left", payments, {
            ...options,
            columns: { id: "id", ...(version === 1 ? { at: "at" as const } : {}) },
          }),
          oltpSourceRef("right", payments, {
            ...options,
            columns: { id: "id", ...(version === 2 ? { at: "at" as const } : {}) },
          }),
        ],
      });
      return { manifest, descriptors: new Map() };
    };
    const baseline = await declarations(1, 6);
    const desired = await declarations(2, 3);
    const scope = emptyScope(baseline.manifest, desired.manifest);
    const snapshot = {
      ...scope,
      objects: [
        {
          schema: "public",
          table: "payments",
          state: "present" as const,
          attributes: {
            '["kind"]': hash("r"),
            '["owner"]': hash("test"),
            '["partitioning"]': hash(null),
            '["view"]': hash(null),
            '["columns","id"]': hash("id"),
            '["column-type","id"]': hash("text"),
            '["column-nullable","id"]': hash(false),
            '["column-without-default","id"]': hash(true),
            '["columns","paid_at"]': hash("paid-at-3"),
            '["column-type","paid_at"]': hash(["timestamp", "3", "with time zone"]),
            '["column-nullable","paid_at"]': hash(false),
            '["column-without-default","paid_at"]': hash(true),
          },
        },
      ],
    };
    const plan = createDataChangePlan({
      baseline,
      desired,
      connection: "primary",
      baselineSnapshot: snapshot,
      actualSnapshot: snapshot,
      desiredSnapshot: snapshot,
    });
    expect(plan.schemaState).toBe("matches-baseline");
    expect(plan.nativeOperations).toEqual([{ owner: "application", disposition: "manual" }]);
  });

  it("versions changes to literal defaults and keeps generated defaults in owner review", async () => {
    const revision = async (number: number, version: number, generated = false) => {
      const payments = pgTable("payments", {
        amount: generated
          ? integer("amount")
              .notNull()
              .generatedAlwaysAs(sql`${number}`)
          : integer("amount").notNull().default(number),
      });
      const { manifest } = await compileDataConfig({
        ...fixture(),
        models: [],
        pipelines: [],
        sources: [
          oltpSourceRef("payments", payments, {
            version,
            connection: "primary",
            location,
            columns: { amount: "amount" },
          }),
        ],
      });
      return { manifest, descriptors: new Map() };
    };
    const baseline = await revision(42, 1);
    const desired = await revision(99, 2);
    const snapshot = emptyScope(baseline.manifest, desired.manifest);
    const input = {
      baseline,
      desired,
      connection: "primary",
      baselineSnapshot: snapshot,
      actualSnapshot: snapshot,
    };
    const plan = createDataChangePlan(input);
    expect(plan.changes).toContainEqual({
      node: "source:payments",
      field: "amount",
      kind: "column-default",
      location,
    });
    expect(plan.nativeOperations).toEqual([{ owner: "application", disposition: "manual" }]);
    const unversioned = await revision(99, 1);
    expect(() => createDataChangePlan({ ...input, desired: unversioned })).toThrow(
      expect.objectContaining({ reason: "declaration-version-required" }),
    );
    const generated = createDataChangePlan({
      ...input,
      baseline: await revision(42, 1, true),
      desired: await revision(99, 1, true),
    });
    expect(generated.validationSteps).toContain("review-source-default-evidence");
    expect(generated.nativeOperations).toEqual([
      {
        owner: "application",
        disposition: "manual",
        changes: [
          { node: "source:payments", kind: "source-default-unverified", field: "amount", location },
        ],
      },
    ]);
    const legacyManifest = {
      ...baseline.manifest,
      nodes: baseline.manifest.nodes.map((node) => {
        const definition = {
          ...node.definition,
          columns: {
            amount: { name: "amount", sqlType: "integer", dataType: "number", nullable: false },
          },
        };
        return { ...node, definition, physicalHash: hash(definition) };
      }),
    };
    const legacy = createDataChangePlan({
      ...input,
      baseline: { ...baseline, manifest: legacyManifest },
      desired: unversioned,
    });
    expect(legacy.validationSteps).toContain("review-source-default-evidence");
    expect(legacy.nativeOperations).toEqual(generated.nativeOperations);
  });

  it("distinguishes missing legacy enum evidence from a versioned label change", async () => {
    const declarations = async (label: string) => {
      const paymentStatus = pgEnum("payment_status", ["paid", label]);
      const payments = pgTable("payments", { status: paymentStatus("status").array() });
      const { manifest } = await compileDataConfig({
        ...fixture(),
        pipelines: [],
        models: [],
        sources: [
          oltpSourceRef("payments", payments, {
            connection: "primary",
            columns: { status: "status" },
            location,
          }),
        ],
      });
      return { manifest, descriptors: new Map() };
    };
    const desired = await declarations("pending");
    const legacyManifest = {
      ...desired.manifest,
      nodes: desired.manifest.nodes.map((node) => {
        const definition = {
          ...node.definition,
          columns: {
            status: {
              name: "status",
              sqlType: "payment_status[]",
              dataType: "array",
              nullable: true,
            },
          },
        };
        return { ...node, definition, physicalHash: hash(definition) };
      }),
    };
    const snapshot = emptyScope(legacyManifest, desired.manifest);
    const input = {
      baseline: { ...desired, manifest: legacyManifest },
      desired,
      connection: "primary",
      baselineSnapshot: snapshot,
      actualSnapshot: snapshot,
    };
    const plan = createDataChangePlan(input);
    expect(plan.changes).toEqual([
      { node: "source:payments", field: "status", kind: "source-default-unverified", location },
      { node: "source:payments", field: "status", kind: "source-type-unverified", location },
    ]);
    expect(plan.validationSteps).toContain("review-source-type-evidence");
    const changed = await declarations("settled");
    expect(() => createDataChangePlan({ ...input, baseline: desired, desired: changed })).toThrow(
      expect.objectContaining({ reason: "declaration-version-required" }),
    );
  });

  it("requires review for a new external binding absent from both observed catalogs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = { ...fixture(), pipelines: [] };
      const baseline = await review(config, join(directory, "baseline"));
      const external = externalModel(
        { ...fact(), name: "report" },
        { connection: "primary", schema: "public", table: "report_view", location },
      );
      const desired = await review(
        { ...config, models: [...config.models, external] },
        join(directory, "desired"),
      );
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const plan = createDataChangePlan({
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      });
      expect(plan.schemaState).toBe("matches-baseline");
      expect(plan.compatibility).toBe("requires-review");
      expect(plan.nativeOperations).toEqual([]);
      expect(plan.validationSteps).toEqual(["review-external-bindings"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires a pipeline version when its partition replayability changes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const revision = (version: number): DataConfig => ({
        ...config,
        pipelines: config.pipelines.map(({ definition, location }) => ({
          location,
          definition: {
            ...definition,
            version,
            source: {
              ...definition.source,
              partitions: definition.source.partitions.map((partition) => ({
                ...partition,
                replayability: "non-replayable",
              })),
            },
          },
        })),
      });
      const baseline = await review(config, join(directory, "baseline"));
      const bad = await review(revision(1), join(directory, "bad"));
      const desired = await review(revision(2), join(directory, "desired"));
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      expect(() => createDataChangePlan({ ...input, desired: bad })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      expect(createDataChangePlan(input).changes).toEqual([
        { node: "pipeline:load_payments", kind: "partition-or-storage", location },
      ]);
      const legacy = {
        ...baseline,
        manifest: {
          ...baseline.manifest,
          nodes: baseline.manifest.nodes.map((node) => {
            if (node.kind !== "pipeline") return node;
            const { partitionPolicyHash: _missing, ...definition } = node.definition;
            return { ...node, definition };
          }),
        },
      };
      expect(() => createDataChangePlan({ ...input, baseline: legacy, desired: bad })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      const legacyPlan = createDataChangePlan({ ...input, baseline: legacy });
      expect(legacyPlan.changes).toEqual([
        { node: "pipeline:load_payments", kind: "partition-policy-unverified", location },
      ]);
      expect(legacyPlan.validationSteps).toContain("review-partition-policy-evidence");
      const ordered = (reversed: boolean): DataConfig => ({
        ...config,
        pipelines: config.pipelines.map(({ definition, location }) => {
          const first = definition.source.partitions[0];
          const second = { ...first, id: "another-partition" };
          return {
            location,
            definition: {
              ...definition,
              source: {
                ...definition.source,
                partitions: reversed ? [second, first] : [first, second],
              },
            },
          };
        }),
      });
      const firstOrder = await review(ordered(false), join(directory, "first-order"));
      const secondOrder = await review(ordered(true), join(directory, "second-order"));
      expect(() =>
        createDataChangePlan({ ...input, baseline: firstOrder, desired: secondOrder }),
      ).toThrow(expect.objectContaining({ reason: "declaration-version-required" }));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("assigns connection moves to both owners and keeps representation changes semantic", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const sources = (
        mode: "number" | "bigint",
        connection: string,
        version: number,
        tableName = "payments",
      ) => [
        oltpSourceRef(
          "payments",
          pgTable(tableName, {
            amount:
              mode === "number"
                ? bigint("amount", { mode: "number" })
                : bigint("amount", { mode: "bigint" }),
          }),
          { connection, version, columns: { amount: "amount" }, location },
        ),
      ];
      const config = {
        connections: [
          connectionRef("primary", { env: "DB_URL" }),
          connectionRef("archive", { env: "ARCHIVE_DB_URL" }),
        ],
        models: [],
        pipelines: [],
      };
      const baseline = await review(
        { ...config, sources: sources("number", "primary", 1) },
        join(directory, "baseline"),
      );
      const represented = await review(
        { ...config, sources: sources("bigint", "primary", 2) },
        join(directory, "represented"),
      );
      const moved = await review(
        { ...config, sources: sources("number", "archive", 2) },
        join(directory, "moved"),
      );
      const payment = {
        schema: "public",
        table: "payments",
        state: "missing" as const,
        attributes: {},
      };
      const input = (desired: typeof baseline, connection: string) => {
        const snapshot = {
          formatVersion: 1 as const,
          connection,
          scopeHash: hash(
            managedPostgresObjects([baseline.manifest, desired.manifest], connection),
          ),
          objects: [payment],
        };
        return {
          baseline,
          desired,
          connection,
          baselineSnapshot: snapshot,
          actualSnapshot: snapshot,
        };
      };
      const representation = createDataChangePlan(input(represented, "primary"));
      expect(representation.changes).toEqual([
        { node: "source:payments", kind: "type-or-precision", field: "amount", location },
      ]);
      expect(representation.nativeOperations).toEqual([]);
      const origin = createDataChangePlan(input(moved, "primary"));
      expect(origin.nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "manual",
          changes: [{ node: "source:payments", kind: "physical-binding", location }],
        },
      ]);
      expect(createDataChangePlan(input(moved, "archive")).nativeOperations).toEqual([
        { owner: "application", disposition: "manual" },
      ]);
      const replaced = await review(
        { ...config, sources: sources("number", "primary", 2, "payments_v2") },
        join(directory, "replaced"),
      );
      const scope = emptyScope(baseline.manifest, replaced.manifest);
      const relation = (table: string) => ({
        ...scope,
        objects: scope.objects.map((object) =>
          object.table === table
            ? {
                ...object,
                state: "present" as const,
                attributes: {
                  '["kind"]': hash("r"),
                  '["owner"]': hash("application"),
                  '["partitioning"]': hash(null),
                  '["view"]': hash(null),
                  '["columns","amount"]': hash("amount"),
                  '["column-type","amount"]': postgresColumnTypeHash("bigint"),
                  '["column-nullable","amount"]': hash(true),
                  '["column-without-default","amount"]': hash(true),
                },
              }
            : object,
        ),
      });
      const replacement = createDataChangePlan({
        baseline,
        desired: replaced,
        connection: "primary",
        baselineSnapshot: relation("payments"),
        actualSnapshot: relation("payments_v2"),
        desiredSnapshot: relation("payments_v2"),
      });
      expect(replacement.schemaState).toBe("matches-reviewed-target");
      expect(replacement.nativeOperations).toEqual(origin.nativeOperations);
      const outgoing = relation("payments").objects.find((object) => object.table === "payments");
      if (outgoing?.state !== "present") throw new Error("Missing outgoing payments fixture");
      const {
        '["columns","amount"]': _removed,
        '["column-type","amount"]': _type,
        '["column-nullable","amount"]': _nullable,
        '["column-without-default","amount"]': _default,
        ...oldTableAttributes
      } = outgoing.attributes;
      const replacementSnapshot = {
        ...relation("payments_v2"),
        objects: relation("payments_v2").objects.map((object) =>
          object.table === "payments"
            ? {
                ...outgoing,
                attributes: { ...oldTableAttributes, '["columns","other"]': hash("other") },
              }
            : object,
        ),
      };
      const lostMapping = createDataChangePlan({
        baseline,
        desired: replaced,
        connection: "primary",
        baselineSnapshot: relation("payments"),
        actualSnapshot: replacementSnapshot,
        desiredSnapshot: replacementSnapshot,
      });
      expect(lostMapping.schemaState).toBe("matches-reviewed-target");
      expect(lostMapping.nativeOperations).toEqual(origin.nativeOperations);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports a versioned OLTP change through an opaque processor and rejects stale plans", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const baseline = await review(config, join(directory, "baseline"));
      const extended = pgTable("payments", {
        id: text("id").notNull(),
        at: timestamp("occurred_at", { withTimezone: true, precision: 3 }).notNull(),
      });
      const desiredConfig: DataConfig = {
        ...config,
        sources: [
          oltpSourceRef("payments", extended, {
            version: 2,
            connection: "primary",
            location,
            columns: { id: "id", at: "at" },
          }),
        ],
        pipelines: config.pipelines.map((entry) => ({
          ...entry,
          definition: {
            ...entry.definition,
            version: 2,
            processor: { artifactHash: "d".repeat(64), dependencies: [], process: (row) => row },
          },
        })),
      };
      const desired = await review(desiredConfig, join(directory, "desired"));
      const unversioned = await review(
        {
          ...desiredConfig,
          sources: desiredConfig.sources.map((source) => ({ ...source, version: 1 })),
        },
        join(directory, "unversioned"),
      );
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
        applicationMigration: {
          artifact: "drizzle/001.sql",
          sql: "ALTER TABLE payments ALTER COLUMN occurred_at TYPE timestamptz(3)",
          drizzleKitVersion: "0.31.0",
        },
      };
      expect(() => createDataChangePlan({ ...input, desired: unversioned })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      const plan = createDataChangePlan(input);
      expect(plan.compatibility).toBe("breaking");
      expect(plan.changes).toContainEqual({
        node: "source:payments",
        kind: "type-or-precision",
        field: "at",
        location,
      });
      expect(plan.impact).toContainEqual(
        expect.objectContaining({ node: "pipeline:load_payments", certainty: "unknown" }),
      );
      expect(plan.impact).toContainEqual(
        expect.objectContaining({ node: "model:payments", certainty: "unknown" }),
      );
      expect(plan.validationSteps).toContain("review-opaque-dependencies");
      expect(plan.nativeOperations).toEqual([
        {
          owner: "application",
          disposition: "external-migration",
          artifact: "application/drizzle/001.sql",
        },
      ]);
      const removed = await review(
        {
          ...desiredConfig,
          pipelines: config.pipelines.map((entry) => ({
            ...entry,
            definition: { ...entry.definition, version: 3 },
          })),
        },
        join(directory, "removed"),
      );
      const removal = createDataChangePlan({ ...input, baseline: desired, desired: removed });
      expect(removal.impact).toContainEqual(
        expect.objectContaining({ node: "model:payments", certainty: "unknown" }),
      );
      expect(removal.validationSteps).toContain("review-opaque-dependencies");
      const changedSql = {
        ...input,
        applicationMigration: { ...input.applicationMigration, sql: "SELECT 1" },
      };
      const changedToolchain = {
        ...input,
        applicationMigration: { ...input.applicationMigration, drizzleKitVersion: "0.30.0" },
      };
      const changedSnapshot = {
        ...input,
        actualSnapshot: {
          ...snapshot,
          objects: snapshot.objects.map((object) => ({ ...object, state: "unknown" as const })),
        },
      };
      for (const changed of [changedSql, changedToolchain, changedSnapshot]) {
        expect(createDataChangePlan(changed).id).not.toBe(plan.id);
        expect(() => verifyDataChangePlan(plan, changed)).toThrow(
          expect.objectContaining({ reason: "change-plan-mismatch" }),
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires a version for processor dependencies already implied by the graph", async () => {
    const directory = await mkdtemp(join(tmpdir(), "croco-test-plan-"));
    try {
      const config = fixture();
      const revision = (version: number, dependencies: readonly string[]): DataConfig => ({
        ...config,
        pipelines: config.pipelines.map((entry) => ({
          ...entry,
          definition: {
            ...entry.definition,
            version,
            processor: { artifactHash: "d".repeat(64), dependencies, process: (row) => row },
          },
        })),
      });
      const baseline = await review(revision(1, []), join(directory, "baseline"));
      const unversioned = await review(
        revision(1, ["source:payments"]),
        join(directory, "unversioned"),
      );
      const desired = await review(revision(2, ["source:payments"]), join(directory, "desired"));
      const snapshot = emptyScope(baseline.manifest, desired.manifest);
      const input = {
        baseline,
        desired,
        connection: "primary",
        baselineSnapshot: snapshot,
        actualSnapshot: snapshot,
      };
      expect(() => createDataChangePlan({ ...input, desired: unversioned })).toThrow(
        expect.objectContaining({ reason: "declaration-version-required" }),
      );
      expect(createDataChangePlan(input).changes).toEqual([
        { node: "pipeline:load_payments", kind: "projection", location },
      ]);
      const declared = revision(1, []);
      const partial = await review(
        {
          ...declared,
          pipelines: declared.pipelines.map((entry) => ({
            ...entry,
            definition: {
              ...entry.definition,
              source: {
                ...entry.definition.source,
                coverage: { ...entry.definition.source.coverage, state: "partial" as const },
              },
            },
          })),
        },
        join(directory, "partial"),
      );
      const coverage = createDataChangePlan({ ...input, desired: partial });
      expect(coverage.changes).toEqual([
        { node: "pipeline:load_payments", kind: "source-coverage", location },
      ]);
      expect(coverage.validationSteps).toContain("review-source-coverage-evidence");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
