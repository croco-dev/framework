# @croco/warehouse-tooling

Compile data declarations into a deterministic manifest, fact descriptors, TypeScript schema modules, and PostgreSQL migration SQL. The compiler records source locations, semantic/documentation/physical hashes, dependency edges, and a topological order. Validation and generation do not connect to databases, read source partitions, or execute pipelines.

This package is alpha/WIP. Successful compilation verifies declarations and generated artifacts; it does not certify a provider deployment or publish data.

## Declare and generate

[The executable example](./examples/data.config.ts) imports the existing application-owned Drizzle `orders` table from [orders.ts](./examples/orders.ts), declares a distinct `paid_orders` fact, and passes an actual `definePipeline()` result to the compiler. Replace the example snapshot path and placeholder revision with an immutable source snapshot and its SHA-256 revision before executing a pipeline.

Run from the repository root after building the CLI and its workspace dependencies:

```sh
pnpm --filter @croco/warehouse-tooling example:build

node packages/cli/dist/bin/croco.js data validate \
  --config packages/warehouse-tooling/.turbo/data-example/data.config.js \
  --cwd .

node packages/cli/dist/bin/croco.js data generate \
  --config packages/warehouse-tooling/.turbo/data-example/data.config.js \
  --cwd . \
  --environment production \
  --output /tmp/croco-data-example \
  --migration-id 001_paid_orders
```

For an installed CLI, use `croco data validate` or `croco data generate` with the same arguments. In an application config, import facts from `@croco/warehouse-core` and pipeline declarations from `@croco/etl-core/pipeline`. The repository example build bundles workspace dependencies because their development exports select source files. Its local `.turbo/data-example` output is not committed. Config modules export a default `defineDataConfig()` value. The CLI uses the `@croco/warehouse-tooling/offline` entrypoint for its built compiler under Node's TypeScript stripping mode; local TypeScript imports need explicit extensions.

`connectionRef("primary", { env: "DATABASE_URL" })` records the environment variable name, never a resolved credential. An environment overlay can replace connection environment references and set positive integer budgets. Budgets are manifest declarations; compilation does not enforce execution limits. Model semantic and physical hashes exclude descriptions. Pipeline transform hashes retain the upstream projection artifact identity, which can change when projected descriptor documentation changes. Overlays cannot replace models, source tables, pipeline definitions, or backend choices.

The example supplies explicit project-relative file, line, and column locations. These are declaration metadata provided by the caller, rather than positions inferred by a TypeScript source scanner. Keep them aligned when declarations move.

## Supported scope

| Surface           | Current behavior                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OLTP sources      | References an existing Drizzle PostgreSQL table and maps logical fields to declared table columns. The application's migration owner retains that table.          |
| PostgreSQL models | One owned database connection per config; `public` schema; provider-derived `wh_fact_<hash>` tables and stable `c_<index>` columns. No physical naming overrides. |
| External models   | Records explicit schema/table references and descriptors. Generates no native DDL for those models.                                                               |
| Pipelines         | Validates actual `PipelineDefinition` source partitions, projections, target facts, and declared dependencies. Does not open partitions or execute transforms.    |
| Dependencies      | Rejects missing references, duplicate identifiers, ownership conflicts, and cycles before writing artifacts.                                                      |
| Backend support   | Native DDL and reviewed apply operations use the PostgreSQL fact provider. See [Apply reviewed warehouse operations](#apply-reviewed-warehouse-operations).       |

## Artifacts and migration ownership

Generation writes:

- `manifest.json`: declaration graph, hashes, connection environment references, budgets, and artifact digests.
- `descriptors/<model>.json`: canonical fact descriptors, including external models.
- `schema/<model>.ts` and `schema/index.ts`: owned PostgreSQL descriptor modules that call `generatePostgresFactSchema()`. The exported `schema` value is a promise for native SQL and the column mapping; it does not connect to a database.
- `migrations/<migration-id>.sql`: PostgreSQL metadata and owned fact-table DDL, sharing the runtime installer's physical lowering.
- `.croco-data-ownership.json`: digests identifying files owned by this generator.

Review and apply the saved SQL through your existing PostgreSQL migration owner, inside its explicitly owned migration transaction. Runtime constructors do not install schemas. Generated SQL explicitly targets `public`, independent of the migration connection's `search_path`, and checks model metadata bindings to reject conflicting descriptors. It installs warehouse-owned fact tables and metadata. Changing a fact's semantic hash selects a new physical table. Data migration, cutover, retention, and publication remain explicit runtime/provider responsibilities.

Regeneration retains unowned files and historical migrations, removes obsolete owned non-migration files, and rejects edits to owned files or collisions with unowned paths. Reusing a migration ID with different SQL fails; choose a new reviewed migration ID for changed SQL. The writer stages a complete directory and swaps it into place under a generation lock. Keep the ownership file with generated artifacts and use a dedicated output directory.

## Compare reviewed declarations and PostgreSQL schema

Keep the previous reviewed artifact directory and generate the desired artifacts into a separate directory. Both directories must contain the manifest and the files referenced by its artifact digests. Use artifact directories you control and keep them isolated from concurrent writers during the read. Increment the version of a source, fact, or pipeline when its meaning changes. Existing OLTP sources default to version 1.

Planning from a legacy manifest without a partition policy fingerprint requires a pipeline version increase and explicit policy review. The plan records that the baseline policy could not be verified. If the reviewed baseline source is available, regenerate and review those same declarations with the current compiler to establish the baseline fingerprint before comparing revisions.

Legacy source manifests that lack enum or database-default evidence can require type or default review. Regenerate and review the baseline artifacts to establish that evidence.

Changed or unavailable source coverage evidence requires review because it affects whether the pipeline can publish. Coverage describes the input snapshot and can change without a pipeline version increase.

Use the same two artifact directories and logical connection ID for every schema snapshot in a plan. The inspected scope is the union of their declared relations. Capture the baseline from a database with the reviewed baseline schema, then capture the actual target. Use a PostgreSQL login with read-only credentials and schema usage. Select the connection URL with an explicit environment variable name. The URL names the host or Unix socket, database, and user. The port defaults to 5432. Supply a password in the selected URL when the server requires one. For TLS, use explicit URL options such as `sslmode=verify-full` and point credential options to regular files. The manifest supplies the logical ID and relation scope.

```sh
CROCO_DB_URL="$READONLY_BASELINE_URL" croco data inspect \
  --baseline ./reviewed/baseline --desired ./reviewed/desired \
  --connection primary --connection-env CROCO_DB_URL > baseline-schema.json

CROCO_DB_URL="$READONLY_TARGET_URL" croco data inspect \
  --baseline ./reviewed/baseline --desired ./reviewed/desired \
  --connection primary --connection-env CROCO_DB_URL > actual-schema.json

croco data plan --baseline ./reviewed/baseline --desired ./reviewed/desired \
  --connection primary --baseline-snapshot baseline-schema.json \
  --actual-snapshot actual-schema.json > change-plan.json
```

Inspection reads PostgreSQL catalog metadata in a read-only transaction. It fingerprints columns, constraints, indexes, owners, view definitions and partition bounds without saving raw definitions or customer rows. Inspection reports unknown when the login lacks schema usage or read access for a declared relation. For application sources, column fingerprints cover the declared mapping. Relation-level metadata can still signal a change that needs the application owner's review.

The plan distinguishes changes to declarations from changes observed in the target database and includes source locations for affected models and pipelines. Custom processors and legacy pipelines whose processor evidence is missing can leave an impact unknown. Column removals and ambiguous replacements require a manual plan. Grain changes and nullable-to-required changes record backfill and validation prerequisites. When an existing warehouse fact gets a new table, the plan also records a manual data move and cutover, including when the declaration only adds a nullable column.

Add `--desired-snapshot` to compare against a reviewed snapshot from a database that already has the expected target schema. A match covers the catalog scope and can confirm declared application column changes. SQL review, data backfill and cutover each need their own evidence. Warehouse installation stays in review because its SQL also establishes descriptor bindings in warehouse metadata. A new external binding that is missing from the observed database requires review by its owner. `--format markdown` produces a review summary. Save the JSON artifact for verification with `--reviewed-plan change-plan.json` and the same inputs. A changed snapshot, manifest, toolchain version, or referenced SQL invalidates the saved plan.

For application-owned SQL, use the existing [Drizzle Kit generate](https://orm.drizzle.team/docs/drizzle-kit-generate) workflow and pass the reviewed SQL path with `--application-sql` and its version with `--drizzle-kit-version`. The plan lists the external migration before any referenced warehouse SQL, including when the catalog already matches the reviewed target. The application owner reviews and applies that file through its original migration mechanism. Arbitrary database defaults, generated expressions and identity options require review when involved in a source change. Changes requiring a rename, rewrite, or unavailable native SQL remain manual.

## Apply reviewed warehouse operations

Use `croco data apply` for PostgreSQL warehouse tables whose migration history starts with this command. A database with warehouse tables installed by Drizzle, handwritten scripts, or older tooling keeps its original migration owner. A schema match alone cannot establish the provenance of an old migration. Application migrations, backfills, cutovers, destructive changes, and missing review evidence stop an apply plan before any SQL runs.

Review a change plan with both the baseline and desired catalog snapshots. Capture those snapshots against the same declared relation scope, with PostgreSQL roles that give matching object-owner names. For each operation, rehearse its exact SQL against an isolated database and capture the resulting catalog snapshot. The initial and final conditions use `baselineFingerprints.schema` and `desiredSchemaHash` from the change plan. For an intermediate condition, run `croco data plan` with the corresponding `--desired-snapshot` and take its `desiredSchemaHash`.

Capture the target database identity through the same endpoint the migration role will use. The inspection login can remain read-only. Specify the intended apply login when capturing the identity:

```sh
croco data inspect --baseline reviewed/baseline --desired reviewed/desired \
  --connection primary --connection-env READ_ONLY_WAREHOUSE_URL \
  --format apply-target --apply-role warehouse_migrator > reviewed/target.json
```

Save an execution plan alongside the unchanged change plan and generated artifact directories. Copy the object from `target.json` into the plan's `target` field. Use a staging workspace that other users and jobs cannot write to. Keep the files and directories unchanged while apply reads them. File paths are relative to that root. The `changePlanId` is the `id` from the reviewed change plan. An initial warehouse installation with one generated artifact has this shape:

```json
{
  "formatVersion": 1,
  "changePlan": "reviewed/change-plan.json",
  "changePlanId": "<reviewed change-plan id>",
  "baseline": "reviewed/baseline",
  "desired": "reviewed/desired",
  "target": {
    "endpoint": "<captured endpoint fingerprint>",
    "database": "<captured PostgreSQL database fingerprint>",
    "owner": "<captured migration role fingerprint>"
  },
  "history": [],
  "operations": [
    {
      "id": "install",
      "artifact": "desired/migrations/install.sql",
      "artifactHash": "<SHA-256 of the exact SQL file>",
      "target": "primary",
      "owner": "warehouse",
      "dependencies": [],
      "mode": "transactional",
      "preconditions": "<baseline schema hash>",
      "postconditions": "<desired schema hash>",
      "recovery": "rollback"
    }
  ]
}
```

- A transactional operation consumes warehouse SQL listed by the change plan. Set its ID to the migration file stem. PostgreSQL commits the SQL and verified receipt together.
- A nontransactional operation uses `mode: "nonTransactional"`, `recovery: "manual-reconcile"`, and `operations/<id>.sql`. The file may contain one schema-qualified `CREATE [UNIQUE] INDEX CONCURRENTLY` on a declared warehouse table with ordinary unquoted columns. The expected snapshot must include the resulting index. List operations in execution order, link dependencies by ID, and carry each postcondition into the next precondition.
- For a subsequent plan, `history` lists the earlier terminal receipts as `{ "planId", "operationId", "expectedHash", "artifact", "state" }`. Use the workspace-relative path of each original SQL file. Keep those files and their digests available for history reconciliation. A corrected approval can carry a previous `failed` receipt from a confirmed rollback and reuse its operation and SQL. A `submitted` receipt still requires reconciliation under its original approval.

Approve the SHA-256 of the **execution plan file** as part of review. Pass that approved digest from the review record when applying. The command resolves the PostgreSQL URL through the logical connection's environment variable in the manifests. Use the reviewed warehouse migration role and a direct, session-affine PostgreSQL connection. Use `sslmode=verify-full` for remote TCP endpoints. Unix sockets and loopback addresses can use local transport. Configure private CA certificates through Node's trusted certificates, for example `NODE_EXTRA_CA_CERTS`. This lets operators rotate CAs while retaining the same approved target and its pending receipts.

The inspection and apply roles need permission to read `pg_control_system()` to identify the database. The apply role must own the warehouse relations and be able to create the receipt table. The ledger uses owner-only access and row-level security with no policies. The migration owner, superusers, and roles with both ledger access and `BYPASSRLS` are trusted to preserve its records. Apply sessions have a 60-second server statement deadline.

```sh
croco data apply --plan reviewed/execution.json --approved-sha256 "$APPROVED_PLAN_SHA256"
```

The command serializes operations with a PostgreSQL session lock and reports receipts for the attempted operations. After an interrupted session, run the same approved plan to reconcile. A transactional retry requires the same baseline. A submitted concurrent index verifies only when the catalog matches the reviewed shape and PostgreSQL reports the index valid. If the result is `indeterminate`, inspect the target and let the existing migration owner review and perform any required repair after the previous session exits. A repaired target is reconciled by running the same approval. Inspect and plan continue to use the read-only connection.

## Offline execution boundary

The CLI evaluates trusted repository config code in a child Node process with an empty environment, filesystem read permissions, and guards for common Node network APIs. It limits execution time and returned output. These controls prevent accidental online work; they are not a hostile-JavaScript sandbox. Config modules should only import declarations and define metadata, without application bootstrap or database initialization.

The library-level `compileDataConfig()` function is a pure declaration compiler; the child-process evaluation boundary belongs to the CLI. Generated artifacts contain environment references rather than secrets. Raw credentials are not accepted as connection declarations.

Generation failures before the directory commit preserve the prior outputs. A failure removing the old backup after a successful commit is reported separately as `committed-cleanup-failed` with the committed manifest and a nonzero CLI exit. The current generated directory and its manual files remain intact. Cleanup still attempts to release the lock; when cleanup fails, the first cleanup failure determines the library error; its non-enumerable `cause` is an `AggregateError` containing the original generation error, if any, followed by every cleanup failure. Retained backups are available for local inspection and cleanup.

The generation lock records the process, host, generation token, and exact staging/backup paths. If installing the staged directory and restoring the prior directory both fail, `generation-recovery-required` retains both errors in its aggregate cause and keeps the lock, backup, and staging directory for recovery. If the same host proves that process has exited, the output is absent, and the matching backup passes ownership and file checks, the next invocation restores that backup and stops with `interrupted-generation-restored`. It preserves the interrupted staging directory and reports its path; inspect it before removing it and run generation again explicitly. Active processes are reported as `generation-in-progress`. Missing or inconsistent lock metadata, another host, an existing output, or an unverifiable backup require manual inspection: `generation-recovery-required` reports the lock or matching backup path and does not choose an unrelated backup or delete evidence.

Recovery paths in the library error's `file` are absolute; the CLI reports them relative to its working directory (`--cwd` when specified) and does not serialize the aggregate cause.
