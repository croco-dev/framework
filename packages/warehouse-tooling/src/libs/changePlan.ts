import { canonical, hash, hashText } from "./artifactHash";
import {
  managedPostgresObjects,
  postgresColumnTypeHash,
  validCatalogAttributes,
} from "./postgresInspection";
import { requirePlanInput } from "./planArtifacts";
import type { Column, FactDescriptor } from "@croco/warehouse-core";
import type { ReviewedDataArtifacts } from "./planArtifacts";
import type { DataManifest, DataNode, SourceLocation } from "./types";
import type { ManagedPostgresObject, PostgresSchemaSnapshot } from "./postgresInspection";

type ChangeKind =
  | "documentation"
  | "added"
  | "removed"
  | "nullable-column-added"
  | "required-column-added"
  | "required-column"
  | "nullable-column"
  | "column-removed"
  | "type-or-precision"
  | "column-default"
  | "source-default-unverified"
  | "source-type-unverified"
  | "column-semantics"
  | "source-mapping"
  | "grain-or-identity"
  | "currency-or-unit"
  | "time-semantics"
  | "projection"
  | "opaque-transform"
  | "physical-binding"
  | "partition-or-storage"
  | "partition-policy-unverified"
  | "source-coverage"
  | "semantics";

type DeclarationChange = {
  readonly node: string;
  readonly kind: ChangeKind;
  readonly location: SourceLocation;
  readonly field?: string;
};

type Impact = {
  readonly node: string;
  readonly location: SourceLocation;
  readonly certainty: "declared" | "unknown";
  readonly dependencyPath: readonly string[];
};

type SchemaChange = {
  readonly schema: string;
  readonly table: string;
  readonly owner: ManagedPostgresObject["owner"];
  readonly state: "added" | "removed" | "changed" | "unknown";
  readonly attributes: readonly string[];
};

type NativeOperation = {
  readonly owner: "warehouse" | "application";
  readonly disposition: "review-generated-sql" | "external-migration" | "manual";
  readonly artifact?: string;
  readonly changes?: readonly DeclarationChange[];
};

export type DataChangePlanInput = {
  readonly baseline: ReviewedDataArtifacts;
  readonly desired: ReviewedDataArtifacts;
  readonly connection: string;
  readonly baselineSnapshot: PostgresSchemaSnapshot;
  readonly actualSnapshot: PostgresSchemaSnapshot;
  readonly desiredSnapshot?: PostgresSchemaSnapshot;
  readonly applicationMigration?: {
    readonly artifact: string;
    readonly sql: string;
    readonly drizzleKitVersion: string;
  };
};

export type ChangePlan = {
  readonly id: string;
  readonly formatVersion: 1;
  readonly connection: string;
  readonly toolchainRefs: Readonly<Record<string, string>>;
  readonly baselineFingerprints: { readonly manifest: string; readonly schema: string };
  readonly desiredManifestHash: string;
  readonly managedOwners: readonly ManagedPostgresObject[];
  readonly changes: readonly DeclarationChange[];
  readonly drift: readonly SchemaChange[];
  readonly actualSchemaHash: string;
  readonly desiredSchemaHash?: string;
  readonly schemaState: "matches-baseline" | "matches-reviewed-target" | "drift" | "unknown";
  readonly nativeOperations: readonly NativeOperation[];
  readonly impact: readonly Impact[];
  readonly impactEdges: readonly { readonly from: string; readonly to: string }[];
  readonly backfillRequirements: readonly DeclarationChange[];
  readonly validationSteps: readonly string[];
  readonly compatibility: "compatible" | "breaking" | "requires-review";
  readonly destructiveChanges: readonly DeclarationChange[];
  readonly artifactHashes: Readonly<Record<string, string>>;
};

const BREAKING = new Set<ChangeKind>([
  "removed",
  "column-removed",
  "required-column-added",
  "required-column",
  "type-or-precision",
  "column-semantics",
  "source-mapping",
  "grain-or-identity",
  "currency-or-unit",
  "time-semantics",
  "projection",
  "semantics",
]);
const DESTRUCTIVE = new Set<ChangeKind>(["removed", "column-removed"]);
const NO_VERSION_CHANGE = new Set<ChangeKind>([
  "documentation",
  "physical-binding",
  "opaque-transform",
  "source-coverage",
  "source-type-unverified",
  "source-default-unverified",
]);

function different(a: unknown, b: unknown): boolean {
  return canonical([a ?? null]) !== canonical([b ?? null]);
}

function columnChanges(before: Column, after: Column): ChangeKind[] {
  const changes: ChangeKind[] = [];
  if (Boolean(before.nullable) !== Boolean(after.nullable))
    changes.push(after.nullable ? "nullable-column" : "required-column");
  if (
    before.type !== after.type ||
    (before.type === "decimal" &&
      after.type === "decimal" &&
      (before.precision !== after.precision || before.scale !== after.scale))
  )
    changes.push("type-or-precision");
  if (before.type === "money" && after.type === "money" && before.currency !== after.currency)
    changes.push("currency-or-unit");
  if (
    (before.type === "date" && after.type === "date" && before.zone !== after.zone) ||
    (before.type === "instant" && after.type === "instant" && before.precision !== after.precision)
  )
    changes.push("time-semantics");
  if (
    before.sensitivity !== after.sensitivity ||
    (before.type === "subject" && after.type === "subject" && before.subject !== after.subject) ||
    ((before.type === "int64" || before.type === "money") &&
      (after.type === "int64" || after.type === "money") &&
      (before.min !== after.min || before.max !== after.max))
  )
    changes.push("column-semantics");
  return changes;
}

type AddChange = (kind: ChangeKind, field?: string) => void;

function compareColumns<T>(
  before: Readonly<Record<string, T>>,
  after: Readonly<Record<string, T>>,
  nullable: (column: T) => boolean,
  compare: (a: T, b: T) => ChangeKind[],
  add: AddChange,
): void {
  for (const field of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = Object.hasOwn(before, field) ? before[field] : undefined;
    const b = Object.hasOwn(after, field) ? after[field] : undefined;
    if (a === undefined && b !== undefined)
      add(nullable(b) ? "nullable-column-added" : "required-column-added", field);
    else if (a !== undefined && b === undefined) add("column-removed", field);
    else if (a !== undefined && b !== undefined) for (const kind of compare(a, b)) add(kind, field);
  }
}

function compareFacts(before: FactDescriptor, after: FactDescriptor, add: AddChange): void {
  compareColumns(
    before.columns,
    after.columns,
    (column) => column.nullable === true,
    columnChanges,
    add,
  );
  if (different(before.grain.key, after.grain.key) || before.scope !== after.scope)
    add("grain-or-identity");
  if (different(before.time, after.time)) add("time-semantics");
  if (different(before.aggregate?.measures, after.aggregate?.measures)) add("currency-or-unit");
  if (
    different(before.aggregate?.series, after.aggregate?.series) ||
    different(before.aggregate?.dimensions, after.aggregate?.dimensions)
  )
    add("grain-or-identity");
  if (different(before.aggregate?.date, after.aggregate?.date)) add("time-semantics");
  if (
    before.kind !== after.kind ||
    different(before.write, after.write) ||
    different(before.policyRefs, after.policyRefs) ||
    different(before.sourceRefs, after.sourceRefs)
  )
    add("semantics");
}

type SourceColumn = {
  readonly name: string;
  readonly sqlType: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly enumType?: readonly string[];
  readonly hasDatabaseDefault?: boolean;
  readonly defaultHash?: string;
};

function sourceColumns(node: DataNode | undefined): Readonly<Record<string, SourceColumn>> {
  return node?.kind === "source"
    ? ((node.definition.columns as Record<string, SourceColumn> | undefined) ?? {})
    : {};
}

function sourceColumn(
  node: DataNode | undefined,
  field: string | undefined,
): SourceColumn | undefined {
  const columns = sourceColumns(node);
  return field !== undefined && Object.hasOwn(columns, field) ? columns[field] : undefined;
}

function isApplicationTable(attributes: Readonly<Record<string, string>>): boolean {
  return attributes['["kind"]'] === hash("r") || attributes['["kind"]'] === hash("p");
}

function differentSourceType(before: SourceColumn, after: SourceColumn): boolean {
  return (
    before.sqlType !== after.sqlType ||
    (before.enumType !== undefined &&
      after.enumType !== undefined &&
      different(before.enumType, after.enumType))
  );
}

function enumEvidenceMissing(before: SourceColumn, after: SourceColumn): boolean {
  return (
    before.sqlType === after.sqlType &&
    (before.enumType === undefined) !== (after.enumType === undefined)
  );
}

function differentDatabaseDefault(before: SourceColumn, after: SourceColumn): boolean {
  return (
    (before.hasDatabaseDefault !== undefined &&
      after.hasDatabaseDefault !== undefined &&
      before.hasDatabaseDefault !== after.hasDatabaseDefault) ||
    (before.defaultHash !== undefined &&
      after.defaultHash !== undefined &&
      before.defaultHash !== after.defaultHash)
  );
}

function opaqueSourceDefault(column: SourceColumn): boolean {
  return column.hasDatabaseDefault === true && column.defaultHash === undefined;
}

function defaultEvidenceMissing(before: SourceColumn, after: SourceColumn): boolean {
  return (before.hasDatabaseDefault === undefined) !== (after.hasDatabaseDefault === undefined);
}

function differentSourceStorage(before: SourceColumn, after: SourceColumn): boolean {
  return (
    differentSourceType(before, after) ||
    before.nullable !== after.nullable ||
    differentDatabaseDefault(before, after)
  );
}

function observedColumnMatches(
  attributes: Readonly<Record<string, string>>,
  column: Pick<SourceColumn, "name" | "sqlType" | "nullable" | "enumType">,
): boolean {
  const typeMatches = column.enumType
    ? attributes[JSON.stringify(["column-enum", column.name])] === hash(column.enumType)
    : attributes[JSON.stringify(["column-type", column.name])] ===
      postgresColumnTypeHash(column.sqlType);
  return (
    Object.hasOwn(attributes, JSON.stringify(["columns", column.name])) &&
    typeMatches &&
    attributes[JSON.stringify(["column-nullable", column.name])] === hash(column.nullable) &&
    (!usesSerialDefault(column) ||
      attributes[JSON.stringify(["column-serial", column.name])] === hash(true))
  );
}

function usesSerialDefault(column: Pick<SourceColumn, "sqlType" | "enumType">): boolean {
  return column.enumType === undefined && /^(?:small|big)?serial$/i.test(column.sqlType);
}

function provesSourceColumn(
  attributes: Readonly<Record<string, string>>,
  column: SourceColumn,
): boolean {
  return (
    observedColumnMatches(attributes, column) &&
    (usesSerialDefault(column) ||
      (column.hasDatabaseDefault === false &&
        attributes[JSON.stringify(["column-without-default", column.name])] === hash(true)))
  );
}

function compareSources(before: DataNode, after: DataNode, add: AddChange): void {
  const sameRelation = !["connection", "schema", "table"].some((key) =>
    different(before.definition[key], after.definition[key]),
  );
  if (!sameRelation) add("physical-binding");
  const beforeColumns = sourceColumns(before);
  const afterColumns = sourceColumns(after);
  compareColumns(
    beforeColumns,
    afterColumns,
    (column) => column.nullable,
    (a, b) => {
      const changes: ChangeKind[] = [];
      const typeChanged = differentSourceType(a, b);
      if (a.nullable !== b.nullable)
        changes.push(b.nullable ? "nullable-column" : "required-column");
      if (typeChanged || a.dataType !== b.dataType) changes.push("type-or-precision");
      if (differentDatabaseDefault(a, b)) changes.push("column-default");
      if (a.name !== b.name) changes.push("source-mapping");
      return changes;
    },
    add,
  );
  const beforeByName = new Map(
    (sameRelation ? Object.values(beforeColumns) : []).map((column) => [column.name, column]),
  );
  const compared = new Set<string>();
  for (const field of Object.keys(afterColumns).sort()) {
    const column = afterColumns[field];
    if (!column || compared.has(column.name)) continue;
    compared.add(column.name);
    const previous = beforeByName.get(column.name);
    if (
      opaqueSourceDefault(column) ||
      (previous && (opaqueSourceDefault(previous) || defaultEvidenceMissing(previous, column)))
    )
      add("source-default-unverified", field);
    if (!previous) continue;
    if (enumEvidenceMissing(previous, column)) add("source-type-unverified", field);
    if (differentSourceStorage(previous, column)) add("physical-binding", field);
  }
}

function compareDeclarations(
  baseline: ReviewedDataArtifacts,
  desired: ReviewedDataArtifacts,
): DeclarationChange[] {
  const before = new Map(baseline.manifest.nodes.map((node) => [node.id, node]));
  const after = new Map(desired.manifest.nodes.map((node) => [node.id, node]));
  const changes: DeclarationChange[] = [];
  const targetChanged = (previous: DataNode, next: DataNode): boolean => {
    const earlier = baseline.descriptors.get(`model:${String(previous.definition.target)}`);
    const later = desired.descriptors.get(`model:${String(next.definition.target)}`);
    requirePlanInput(earlier && later, "missing-plan-descriptor");
    let changed = false;
    compareFacts(earlier, later, () => {
      changed = true;
    });
    return changed;
  };
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const previous = before.get(id);
    const next = after.get(id);
    const node = next ?? previous;
    if (!node) continue;
    const start = changes.length;
    const add: AddChange = (kind, field) => {
      changes.push({
        node: id,
        kind,
        location: node.location,
        ...(field === undefined ? {} : { field }),
      });
    };
    if (!previous || !next) {
      add(next ? "added" : "removed");
      continue;
    }
    if (next.documentationHash !== previous.documentationHash) add("documentation");
    if (node.kind === "source") compareSources(previous, next, add);
    if (node.kind === "model") {
      const earlier = baseline.descriptors.get(id);
      const later = desired.descriptors.get(id);
      requirePlanInput(earlier && later, "missing-plan-descriptor");
      compareFacts(earlier, later, add);
    }
    if (node.kind === "pipeline") {
      const {
        transformHash: oldTransform,
        transformVersion: _oldVersion,
        partitionSelection: oldPartition,
        partitionPolicyHash: oldPolicy,
        processorDependenciesHash: oldProcessorDependencies,
        sourceCoverageHash: oldCoverage,
        ...oldDefinition
      } = previous.definition;
      const {
        transformHash: newTransform,
        transformVersion: _newVersion,
        partitionSelection: newPartition,
        partitionPolicyHash: newPolicy,
        processorDependenciesHash: newProcessorDependencies,
        sourceCoverageHash: newCoverage,
        ...newDefinition
      } = next.definition;
      const hasProcessorEvidence =
        previous.processorHash !== undefined && next.processorHash !== undefined;
      if (
        different(oldDefinition, newDefinition) ||
        different(previous.dependencies, next.dependencies) ||
        targetChanged(previous, next) ||
        (oldProcessorDependencies !== undefined &&
          newProcessorDependencies !== undefined &&
          different(oldProcessorDependencies, newProcessorDependencies)) ||
        (hasProcessorEvidence && previous.processorHash !== next.processorHash)
      )
        add("projection");
      else if (!hasProcessorEvidence && different(oldTransform, newTransform))
        add("opaque-transform");
      if (oldPolicy === undefined || newPolicy === undefined) add("partition-policy-unverified");
      if (
        oldCoverage === undefined ||
        newCoverage === undefined ||
        different(oldCoverage, newCoverage)
      )
        add("source-coverage");
      if (
        different(oldPartition, newPartition) ||
        (oldPolicy !== undefined && newPolicy !== undefined && different(oldPolicy, newPolicy))
      )
        add("partition-or-storage");
    }
    if (
      (node.kind === "model" || node.kind === "metadata") &&
      previous.physicalHash !== next.physicalHash
    )
      add("physical-binding");
    requirePlanInput(next.version >= previous.version, "declaration-version-regressed");
    requirePlanInput(
      next.version > previous.version ||
        !changes.slice(start).some(({ kind }) => !NO_VERSION_CHANGE.has(kind)),
      "declaration-version-required",
    );
  }
  return changes;
}

function collectImpact(
  baseline: ReviewedDataArtifacts,
  desired: ReviewedDataArtifacts,
  changes: readonly DeclarationChange[],
) {
  const declarations = [...baseline.manifest.nodes, ...desired.manifest.nodes];
  const nodes = new Map(declarations.map((node) => [node.id, node]));
  const opaque = new Set(
    declarations
      .filter((node) => node.kind === "pipeline" && node.processorHash !== null)
      .map((node) => node.id),
  );
  const outgoing = new Map<string, Set<string>>();
  const edge = (from: string, to: string) => {
    let consumers = outgoing.get(from);
    if (!consumers) outgoing.set(from, (consumers = new Set()));
    consumers.add(to);
  };
  for (const node of declarations) {
    for (const dependency of node.dependencies) {
      // A pipeline consumes its source/dependencies and produces its target model.
      if (node.kind === "pipeline" && dependency === `model:${String(node.definition.target)}`)
        edge(node.id, dependency);
      else edge(dependency, node.id);
    }
  }
  const visited = new Map<string, Impact>();
  const pending = [
    ...new Set(changes.filter(({ kind }) => kind !== "documentation").map(({ node }) => node)),
  ].map((node) => ({ node, dependencyPath: [node], certainty: "declared" as Impact["certainty"] }));
  for (const entry of pending) {
    const node = nodes.get(entry.node);
    if (!node) continue;
    const certainty = entry.certainty === "unknown" || opaque.has(node.id) ? "unknown" : "declared";
    const previous = visited.get(entry.node);
    if (previous?.certainty === "unknown" || previous?.certainty === certainty) continue;
    visited.set(entry.node, { ...entry, certainty, location: node.location });
    for (const target of [...(outgoing.get(entry.node) ?? [])].sort()) {
      pending.push({ node: target, dependencyPath: [...entry.dependencyPath, target], certainty });
    }
  }
  const impacted = [...visited.keys()].sort();
  return {
    impact: impacted.map((key) => visited.get(key) as Impact),
    impactEdges: impacted.flatMap((from) =>
      [...(outgoing.get(from) ?? [])]
        .sort()
        .filter((to) => visited.has(to))
        .map((to) => ({ from, to })),
    ),
  };
}

export function checkedSnapshot(
  snapshot: PostgresSchemaSnapshot,
  connection: string,
  scope: readonly ManagedPostgresObject[],
) {
  requirePlanInput(
    snapshot && typeof snapshot === "object" && !Array.isArray(snapshot),
    "invalid-schema-snapshot",
  );
  requirePlanInput(
    snapshot?.formatVersion === 1 &&
      snapshot.connection === connection &&
      snapshot.scopeHash === hash(scope) &&
      Array.isArray(snapshot.objects) &&
      snapshot.objects.length === scope.length,
    "snapshot-scope-mismatch",
  );
  const objects = new Map(
    snapshot.objects.map((object) => [canonical([object.schema, object.table]), object]),
  );
  requirePlanInput(objects.size === scope.length, "snapshot-scope-mismatch");
  return scope.map(({ schema, table }) => {
    const object = objects.get(canonical([schema, table]));
    requirePlanInput(
      object &&
        ["present", "missing", "unknown"].includes(object.state) &&
        validCatalogAttributes(object.attributes, object.state === "present"),
      "invalid-schema-snapshot",
    );
    return { schema, table, state: object.state, attributes: object.attributes };
  });
}

function compareSnapshots(
  scope: readonly ManagedPostgresObject[],
  before: ReturnType<typeof checkedSnapshot>,
  after: ReturnType<typeof checkedSnapshot>,
): SchemaChange[] {
  return scope.flatMap(({ schema, table, owner }, index): SchemaChange[] => {
    const a = before[index];
    const b = after[index];
    if (a.state === "unknown" || b.state === "unknown")
      return [{ schema, table, owner, state: "unknown", attributes: [] }];
    if (a.state !== b.state)
      return [
        {
          schema,
          table,
          owner,
          state: b.state === "present" ? "added" : "removed",
          attributes: [],
        },
      ];
    const attributes = [...new Set([...Object.keys(a.attributes), ...Object.keys(b.attributes)])]
      .sort()
      .filter((key) => !key.startsWith('["column-') && a.attributes[key] !== b.attributes[key]);
    return attributes.length ? [{ schema, table, owner, state: "changed", attributes }] : [];
  });
}

export function createDataChangePlan(input: DataChangePlanInput): ChangePlan {
  const { baseline, desired, connection, applicationMigration } = input;
  const managedOwners = managedPostgresObjects([baseline.manifest, desired.manifest], connection);
  requirePlanInput(managedOwners.length > 0, "empty-inspection-scope");
  const expected = checkedSnapshot(input.baselineSnapshot, connection, managedOwners);
  const actual = checkedSnapshot(input.actualSnapshot, connection, managedOwners);
  const target =
    input.desiredSnapshot === undefined
      ? undefined
      : checkedSnapshot(input.desiredSnapshot, connection, managedOwners);
  const drift = compareSnapshots(managedOwners, expected, actual);
  const changes = compareDeclarations(baseline, desired);
  const { impact, impactEdges } = collectImpact(baseline, desired, changes);
  const byId = new Map(
    [...baseline.manifest.nodes, ...desired.manifest.nodes].map((node) => [node.id, node]),
  );
  const desiredOwners = managedPostgresObjects([desired.manifest], connection);
  const previousById = new Map(baseline.manifest.nodes.map((node) => [node.id, node]));
  const relationFor = (rows: ReturnType<typeof checkedSnapshot>, node: DataNode) =>
    rows.find(
      ({ schema, table }) => schema === node.definition.schema && table === node.definition.table,
    );
  const unretainedSourceColumn = (id: string, field: string | undefined) => {
    const previous = previousById.get(id);
    const column = sourceColumn(previous, field);
    if (
      !previous ||
      !column ||
      desiredOwners.some(
        ({ schema, table, columns }) =>
          schema === previous.definition.schema &&
          table === previous.definition.table &&
          columns?.includes(column.name),
      )
    )
      return undefined;
    return { previous, column };
  };
  const baselineColumns = (relation: DataNode, name: string) =>
    baseline.manifest.nodes
      .filter(
        (node) =>
          node.kind === "source" &&
          node.definition.connection === relation.definition.connection &&
          node.definition.schema === relation.definition.schema &&
          node.definition.table === relation.definition.table,
      )
      .flatMap((node) =>
        Object.values(sourceColumns(node)).filter((column) => column.name === name),
      );
  const retiredBindings = changes.filter(({ node, kind, field }) => {
    if (kind !== "physical-binding" || field !== undefined) return false;
    const previous = previousById.get(node);
    const next = byId.get(node);
    if (previous?.definition.connection !== connection) return false;
    if (
      next?.definition.connection !== connection ||
      next.definition.owner !== previous.definition.owner
    )
      return true;
    if (
      previous.kind !== "source" ||
      (previous.definition.schema === next.definition.schema &&
        previous.definition.table === next.definition.table)
    )
      return false;
    const oldColumns = Object.values(sourceColumns(previous));
    return [actual, ...(target ? [target] : [])].some((snapshot) => {
      const retained = relationFor(snapshot, previous);
      return (
        retained?.state !== "present" ||
        !isApplicationTable(retained.attributes) ||
        !oldColumns.every((column) => observedColumnMatches(retained.attributes, column))
      );
    });
  });
  const bindingChanges = changes.filter(({ node: id, kind, field }) => {
    const node = byId.get(id);
    if (node?.definition.connection !== connection) return false;
    if (
      kind === "added" ||
      kind === "removed" ||
      kind === "physical-binding" ||
      kind === "source-default-unverified" ||
      kind === "source-type-unverified"
    )
      return true;
    if (node.kind !== "source") return false;
    if (kind === "column-removed") {
      const removal = unretainedSourceColumn(id, field);
      const reviewed = target && removal && relationFor(target, removal.previous);
      return (
        removal !== undefined &&
        reviewed?.state === "present" &&
        !Object.hasOwn(reviewed.attributes, JSON.stringify(["columns", removal.column.name]))
      );
    }
    if (
      kind !== "nullable-column-added" &&
      kind !== "required-column-added" &&
      kind !== "source-mapping"
    )
      return false;
    const column = sourceColumn(node, field);
    const previous = relationFor(expected, node);
    const observed = relationFor(actual, node);
    return (
      column &&
      (baselineColumns(node, column.name).some(
        (old) =>
          differentSourceStorage(old, column) ||
          enumEvidenceMissing(old, column) ||
          defaultEvidenceMissing(old, column) ||
          opaqueSourceDefault(old),
      ) ||
        previous?.state !== "present" ||
        !isApplicationTable(previous.attributes) ||
        !provesSourceColumn(previous.attributes, column) ||
        observed?.state !== "present" ||
        !isApplicationTable(observed.attributes) ||
        !provesSourceColumn(observed.attributes, column))
    );
  });
  const containsDeclaration = (
    snapshot: ReturnType<typeof checkedSnapshot>,
    { schema, table, owner }: ManagedPostgresObject,
  ) => {
    const object = snapshot.find((row) => row.schema === schema && row.table === table);
    if (object?.state !== "present") return false;
    if (owner === "warehouse" && object.attributes['["kind"]'] !== hash("r")) return false;
    if (owner === "application" && !isApplicationTable(object.attributes)) return false;
    const declared = desired.manifest.nodes.flatMap(({ kind, definition }) => {
      if (
        definition.owner !== owner ||
        definition.connection !== connection ||
        definition.schema !== schema ||
        definition.table !== table
      )
        return [];
      if (kind === "source")
        return Object.values(definition.columns as Record<string, SourceColumn>);
      if (kind === "model" && owner === "warehouse" && Array.isArray(definition.columns))
        return definition.columns as Pick<SourceColumn, "name" | "sqlType" | "nullable">[];
      return [];
    });
    return declared.every((column) => observedColumnMatches(object.attributes, column));
  };
  const confirmsBinding = (
    snapshot: ReturnType<typeof checkedSnapshot>,
    { node: id, kind, field }: DeclarationChange,
  ) => {
    const node = byId.get(id);
    if (
      !node ||
      kind === "removed" ||
      kind === "source-default-unverified" ||
      kind === "source-type-unverified" ||
      node.definition.owner === "warehouse"
    )
      return false;
    if (node.kind === "source") {
      if (field === undefined) {
        const reviewed = relationFor(snapshot, node);
        return (
          relationFor(expected, node)?.state === "missing" &&
          reviewed?.state === "present" &&
          isApplicationTable(reviewed.attributes) &&
          Object.values(sourceColumns(node)).every((column) =>
            provesSourceColumn(reviewed.attributes, column),
          )
        );
      }
      const previousNode = previousById.get(id);
      const relation = kind === "column-removed" ? previousNode : node;
      if (!relation) return false;
      const previous = relationFor(expected, relation);
      const reviewed = relationFor(snapshot, relation);
      if (reviewed?.state !== "present" || !isApplicationTable(reviewed.attributes)) return false;
      const column = sourceColumn(kind === "column-removed" ? previousNode : node, field);
      if (!column) return false;
      const oldColumns = baselineColumns(relation, column.name);
      const key = JSON.stringify(["columns", column.name]);
      const previousTable =
        previous?.state === "present" && isApplicationTable(previous.attributes);
      const typedPreimage =
        previousTable &&
        oldColumns.length > 0 &&
        oldColumns.every(
          (old) =>
            observedColumnMatches(previous.attributes, old) &&
            (old.hasDatabaseDefault === undefined ||
              usesSerialDefault(old) ||
              previous.attributes[JSON.stringify(["column-without-default", old.name])] ===
                hash(!old.hasDatabaseDefault)),
        );
      if (kind === "column-removed") {
        return typedPreimage && !Object.hasOwn(reviewed.attributes, key);
      }
      if (
        oldColumns.some(
          (old) => enumEvidenceMissing(old, column) || defaultEvidenceMissing(old, column),
        ) ||
        ((kind === "physical-binding" || oldColumns.length > 0) && !typedPreimage) ||
        (previous?.state === "present" && !previousTable)
      )
        return false;
      const restored =
        kind !== "physical-binding" &&
        previous?.state === "present" &&
        provesSourceColumn(previous.attributes, column);
      return (
        provesSourceColumn(reviewed.attributes, column) &&
        (restored || previous?.attributes[key] !== reviewed.attributes[key])
      );
    }
    const { definition } = node;
    return drift.some(
      ({ owner, schema, table, state }) =>
        state !== "unknown" &&
        owner === definition.owner &&
        schema === definition.schema &&
        (table === definition.table ||
          (Array.isArray(definition.tables) && definition.tables.includes(table))),
    );
  };
  const reviewedTargetMatches =
    target &&
    hash(target) === hash(actual) &&
    desiredOwners.every((owner) => containsDeclaration(target, owner)) &&
    bindingChanges.every(
      (change) =>
        byId.get(change.node)?.definition.owner === "warehouse" || confirmsBinding(target, change),
    );
  const applicationBindings = bindingChanges.filter(
    ({ node }) => byId.get(node)?.definition.owner === "application",
  );
  const applicationTargetMatches =
    target &&
    desiredOwners.every(
      (owner) => owner.owner !== "application" || containsDeclaration(target, owner),
    ) &&
    managedOwners.every(({ owner }, index) => {
      if (owner !== "application") return true;
      const before = expected[index];
      const observed = actual[index];
      const reviewed = target[index];
      return (
        before &&
        observed &&
        reviewed &&
        before.state !== "unknown" &&
        reviewed.state !== "unknown" &&
        hash(reviewed) === hash(observed)
      );
    }) &&
    applicationBindings.every((change) => confirmsBinding(target, change));
  const externalBindingMissing = bindingChanges.some(({ node: id, kind }) => {
    const node = byId.get(id);
    return (
      kind !== "removed" &&
      node?.definition.owner === "external" &&
      relationFor(actual, node)?.state === "missing"
    );
  });
  const schemaState: ChangePlan["schemaState"] =
    drift.some((entry) => entry.state === "unknown") ||
    target?.some(({ state }) => state === "unknown")
      ? "unknown"
      : reviewedTargetMatches
        ? "matches-reviewed-target"
        : drift.length || (target && hash(target) !== hash(actual))
          ? "drift"
          : "matches-baseline";
  const destructiveChanges = changes.filter(({ kind }) => DESTRUCTIVE.has(kind));
  const semanticBackfills = changes.filter(
    ({ kind }) => BREAKING.has(kind) && !DESTRUCTIVE.has(kind),
  );
  const backfillNodes = new Set(semanticBackfills.map(({ node }) => node));
  const warehouseRebindings = bindingChanges.filter(({ node, kind }) => {
    const previous = previousById.get(node)?.definition;
    const next = byId.get(node)?.definition;
    return (
      kind === "physical-binding" &&
      !backfillNodes.has(node) &&
      previous?.owner === "warehouse" &&
      next?.owner === "warehouse" &&
      (different(previous.connection, next.connection) ||
        different(previous.schema, next.schema) ||
        different(previous.table, next.table))
    );
  });
  const backfillRequirements = [...semanticBackfills, ...warehouseRebindings];
  const nativeOperations: NativeOperation[] = [];
  for (const owner of ["application", "warehouse"] as const) {
    const retired = retiredBindings.filter(
      ({ node }) => previousById.get(node)?.definition.owner === owner,
    );
    if (retired.length) nativeOperations.push({ owner, disposition: "manual", changes: retired });
  }
  const artifactHashes = {
    ...Object.fromEntries(
      Object.entries(baseline.manifest.artifacts).map(([path, digest]) => [
        `baseline/${path}`,
        digest,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(desired.manifest.artifacts).map(([path, digest]) => [
        `desired/${path}`,
        digest,
      ]),
    ),
  };
  const toolchainRefs: Record<string, string> = {
    planner: "1",
    baselineCompiler: baseline.manifest.compilerVersion,
    baselineProvider: baseline.manifest.providerVersion,
    desiredCompiler: desired.manifest.compilerVersion,
    desiredProvider: desired.manifest.providerVersion,
  };
  const warehouseArtifacts = (artifacts: DataManifest["artifacts"]) =>
    Object.entries(artifacts).filter(([path]) => /^migrations\/[\w-]+\.sql$/.test(path));
  const warehouseMigrations = warehouseArtifacts(desired.manifest.artifacts);
  if (applicationMigration) {
    requirePlanInput(
      /^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.sql$/.test(applicationMigration.artifact) &&
        applicationMigration.artifact
          .split("/")
          .every((part) => part && part !== "." && part !== "..") &&
        /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(applicationMigration.drizzleKitVersion),
      "invalid-application-migration",
    );
    const digest = hashText(applicationMigration.sql);
    requirePlanInput(
      ![...warehouseArtifacts(baseline.manifest.artifacts), ...warehouseMigrations].some(
        ([, warehouseDigest]) => warehouseDigest === digest,
      ),
      "conflicting-migration-owners",
    );
    artifactHashes[`application/${applicationMigration.artifact}`] = digest;
    toolchainRefs.drizzleKit = applicationMigration.drizzleKitVersion;
  }
  if (applicationMigration) {
    nativeOperations.push({
      owner: "application",
      disposition: "external-migration",
      artifact: `application/${applicationMigration.artifact}`,
    });
  }
  const manualApplicationChanges = changes.filter((change) => {
    const { node, kind, field } = change;
    const source = byId.get(node);
    if (source?.definition.owner !== "application" || source.definition.connection !== connection)
      return false;
    if (
      kind === "removed" ||
      kind === "source-type-unverified" ||
      kind === "source-default-unverified"
    )
      return true;
    if (kind === "column-removed" || kind === "source-mapping") {
      const removal = unretainedSourceColumn(node, field);
      const evidence =
        target ??
        (kind === "source-mapping" && !applicationBindings.includes(change) ? actual : undefined);
      if (removal) {
        const observed = evidence && relationFor(evidence, removal.previous);
        if (
          observed?.state !== "present" ||
          !isApplicationTable(observed.attributes) ||
          !Object.hasOwn(observed.attributes, JSON.stringify(["columns", removal.column.name]))
        )
          return true;
      }
      if (kind === "column-removed") return false;
    }
    const column = sourceColumn(source, field);
    return (
      column &&
      !column.nullable &&
      applicationBindings.includes(change) &&
      previousById.has(node) &&
      !baselineColumns(source, column.name).length
    );
  });
  const unresolvedApplicationBindings =
    !applicationMigration && !applicationTargetMatches ? applicationBindings : [];
  if (manualApplicationChanges.length)
    nativeOperations.push({
      owner: "application",
      disposition: "manual",
      changes: changes.filter(
        (change) =>
          manualApplicationChanges.includes(change) ||
          unresolvedApplicationBindings.includes(change),
      ),
    });
  else if (unresolvedApplicationBindings.length)
    nativeOperations.push({ owner: "application", disposition: "manual" });
  if (bindingChanges.some(({ node }) => byId.get(node)?.definition.owner === "warehouse")) {
    const transitions = backfillRequirements.filter(({ node }) => {
      const definition = byId.get(node)?.definition;
      return (
        previousById.has(node) &&
        definition?.owner === "warehouse" &&
        definition.connection === connection
      );
    });
    if (
      destructiveChanges.some(({ node }) => {
        const definition = byId.get(node)?.definition;
        return definition?.owner === "warehouse" && definition.connection === connection;
      }) ||
      warehouseMigrations.length !== 1
    )
      nativeOperations.push({
        owner: "warehouse",
        disposition: "manual",
        ...(transitions.length ? { changes: transitions } : {}),
      });
    else {
      nativeOperations.push({
        owner: "warehouse",
        disposition: "review-generated-sql",
        artifact: `desired/${warehouseMigrations[0][0]}`,
      });
      if (transitions.length)
        nativeOperations.push({
          owner: "warehouse",
          disposition: "manual",
          changes: transitions,
        });
    }
  }
  const validationSteps = [
    ...(schemaState === "drift" || schemaState === "unknown" ? ["reconcile-managed-schema"] : []),
    ...(externalBindingMissing ? ["review-external-bindings"] : []),
    ...(impact.some(({ certainty }) => certainty === "unknown")
      ? ["review-opaque-dependencies"]
      : []),
    ...(changes.some(({ kind }) => kind === "partition-policy-unverified")
      ? ["review-partition-policy-evidence"]
      : []),
    ...(changes.some(({ kind }) => kind === "source-type-unverified")
      ? ["review-source-type-evidence"]
      : []),
    ...(changes.some(({ kind }) => kind === "source-default-unverified")
      ? ["review-source-default-evidence"]
      : []),
    ...(changes.some(({ kind }) => kind === "source-coverage")
      ? ["review-source-coverage-evidence"]
      : []),
    ...(backfillRequirements.length || destructiveChanges.length
      ? ["expand", "backfill", "validate", "cutover"]
      : []),
    ...(nativeOperations.length ? ["review-migration-ownership-and-artifacts"] : []),
  ];
  const compatibility: ChangePlan["compatibility"] = changes.some(({ kind }) => BREAKING.has(kind))
    ? "breaking"
    : validationSteps.length || changes.some(({ kind }) => kind === "partition-or-storage")
      ? "requires-review"
      : "compatible";
  const body = {
    formatVersion: 1 as const,
    connection,
    toolchainRefs,
    baselineFingerprints: { manifest: hash(baseline.manifest), schema: hash(expected) },
    desiredManifestHash: hash(desired.manifest),
    managedOwners,
    changes,
    drift,
    actualSchemaHash: hash(actual),
    ...(target ? { desiredSchemaHash: hash(target) } : {}),
    schemaState,
    nativeOperations,
    impact,
    impactEdges,
    backfillRequirements,
    validationSteps,
    compatibility,
    destructiveChanges,
    artifactHashes,
  };
  const content = structuredClone(body);
  return freezePlan({ id: hash(content), ...content });
}

function freezePlan<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const member of Object.values(value)) freezePlan(member);
    Object.freeze(value);
  }
  return value;
}

export function verifyDataChangePlan(plan: ChangePlan, input: DataChangePlanInput): ChangePlan {
  const current = createDataChangePlan(input);
  requirePlanInput(canonical(plan) === canonical(current), "change-plan-mismatch");
  return current;
}
