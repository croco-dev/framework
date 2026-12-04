import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIPv4, Socket } from "node:net";
import { checkServerIdentity } from "node:tls";
import { parseIntoClientConfig } from "pg-connection-string";
import { hash } from "./artifactHash";
import { DataConfigProblem } from "./DataConfigProblem";
import { requirePlanInput } from "./planArtifacts";
import type { Client } from "pg";
import type { PeerCertificate } from "node:tls";
import type { DataManifest } from "./types";

const loadDependency = createRequire(import.meta.url);

export type ManagedPostgresObject = {
  readonly schema: string;
  readonly table: string;
  readonly owner: "warehouse" | "application" | "external";
  readonly columns: readonly string[] | null;
};

export type PostgresSchemaSnapshot = {
  readonly formatVersion: 1;
  readonly connection: string;
  readonly scopeHash: string;
  readonly objects: readonly {
    readonly schema: string;
    readonly table: string;
    readonly state: "present" | "missing" | "unknown";
    readonly attributes: Readonly<Record<string, string>>;
  }[];
};

export type PostgresApplyTarget = {
  readonly endpoint: string;
  readonly database: string;
  readonly owner: string;
};

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value) <= 63 &&
    !Array.from(value).some(
      (character) => character < " " || (character >= "\u007f" && character <= "\u009f"),
    )
  );
}

export function managedPostgresObjects(
  manifests: readonly DataManifest[],
  connection: string,
): ManagedPostgresObject[] {
  const result = new Map<string, ManagedPostgresObject>();
  for (const manifest of manifests) {
    for (const node of manifest.nodes) {
      if (node.kind === "pipeline" || node.definition.connection !== connection) continue;
      const { schema, table, tables, owner: recordedOwner } = node.definition;
      const owner =
        node.kind === "source"
          ? "application"
          : node.definition.backend === "external" && node.kind === "model"
            ? "external"
            : node.definition.backend === "postgres"
              ? "warehouse"
              : undefined;
      requirePlanInput(
        isIdentifier(schema) &&
          owner !== undefined &&
          recordedOwner === owner &&
          node.physicalHash === hash(node.definition),
        "invalid-plan-owner",
      );
      const names = node.kind === "metadata" && Array.isArray(tables) ? tables : [table];
      for (const name of names) {
        requirePlanInput(isIdentifier(name), "invalid-plan-object");
        const key = JSON.stringify([schema, name]);
        const previous = result.get(key);
        requirePlanInput(
          !previous ||
            previous.owner === owner ||
            previous.owner === "external" ||
            owner === "external",
          "conflicting-plan-owners",
        );
        const physicalOwner = previous && previous.owner !== "external" ? previous.owner : owner;
        let columns = previous?.columns ?? null;
        if (owner === "application") {
          requirePlanInput(
            node.definition.columns &&
              typeof node.definition.columns === "object" &&
              !Array.isArray(node.definition.columns),
            "invalid-plan-object",
          );
          const mapped = Object.values(
            node.definition.columns as Record<string, { name: string } | null>,
          ).map((column) => column?.name);
          requirePlanInput(mapped.length > 0 && mapped.every(isIdentifier), "invalid-plan-object");
          columns = [...new Set([...(previous?.columns ?? []), ...mapped])].sort();
        }
        result.set(key, { schema, table: name, owner: physicalOwner, columns });
      }
    }
  }
  return [...result.keys()].sort().map((key) => result.get(key) as ManagedPostgresObject);
}

// Keep metadata lookup restricted to declared relations. Raw definitions are hashed
// before leaving this adapter because defaults and views can contain literal values.
const INSPECT_OBJECTS = `
SELECT requested.schema, requested."table", current_setting('transaction_read_only') = 'on' AS read_only,
  CASE WHEN n.oid IS NOT NULL AND NOT has_schema_privilege(n.oid, 'USAGE') THEN 'unknown'
       WHEN r.oid IS NULL THEN 'missing'
       WHEN access.readable THEN 'present' ELSE 'unknown' END AS state,
  CASE WHEN access.readable THEN jsonb_build_object(
    'kind', r.relkind,
    'owner', pg_get_userbyid(r.relowner),
    'columns', (
      SELECT coalesce(jsonb_object_agg(a.attname, jsonb_build_array(
        format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
        pg_get_expr(d.adbin, d.adrelid), collation_namespace.nspname, coll.collname,
        CASE WHEN typ.typtype = 'e' OR element_enum.oid IS NOT NULL THEN jsonb_build_array(
          type_namespace.nspname, coalesce(element_enum.typname, typ.typname),
          (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)
            FROM pg_enum e WHERE e.enumtypid = coalesce(element_enum.oid, typ.oid)),
          element_enum.oid IS NOT NULL) END,
        coalesce(a.attidentity = '' AND owned_sequence.name IS NOT NULL AND pg_get_expr(d.adbin, d.adrelid) =
          format('nextval(%L::regclass)', owned_sequence.name::regclass::text), false),
        CASE WHEN seq.seqrelid IS NOT NULL THEN jsonb_build_array(
          seq.seqtypid::regtype::text, seq.seqstart::text, seq.seqincrement::text,
          seq.seqmax::text, seq.seqmin::text, seq.seqcache::text, seq.seqcycle) END
      )), '{}')
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_collation coll ON coll.oid = a.attcollation
      LEFT JOIN pg_namespace collation_namespace ON collation_namespace.oid = coll.collnamespace
      JOIN pg_type typ ON typ.oid = a.atttypid
      LEFT JOIN pg_type element_enum ON element_enum.oid = typ.typelem AND element_enum.typtype = 'e'
      JOIN pg_namespace type_namespace ON type_namespace.oid = coalesce(element_enum.typnamespace, typ.typnamespace)
      LEFT JOIN LATERAL (SELECT pg_get_serial_sequence(format('%I.%I', n.nspname, r.relname), a.attname) AS name
        WHERE a.attidentity <> '' OR (d.oid IS NOT NULL
          AND a.atttypid IN ('smallint'::regtype, 'integer'::regtype, 'bigint'::regtype))) owned_sequence ON true
      LEFT JOIN pg_sequence seq ON seq.seqrelid = owned_sequence.name::regclass
      WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND (requested.columns IS NULL OR a.attname::text = ANY(requested.columns))
    ),
    'constraints', (
      SELECT coalesce(jsonb_object_agg(c.conname, jsonb_build_array(pg_get_constraintdef(c.oid), c.convalidated)), '{}')
      FROM pg_constraint c WHERE c.conrelid = r.oid
    ),
    'indexes', (
      SELECT coalesce(jsonb_object_agg(i.relname, jsonb_build_array(pg_get_indexdef(i.oid), x.indisvalid)), '{}')
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE x.indrelid = r.oid
    ),
    'view', CASE WHEN r.relkind IN ('m', 'v') THEN pg_get_viewdef(r.oid) END,
    'partitioning', CASE WHEN r.relkind = 'p' THEN jsonb_build_array(pg_get_partkeydef(r.oid), (
      SELECT jsonb_agg(jsonb_build_array(
          ns.nspname, part.relname, parent_ns.nspname, parent.relname,
          pg_get_expr(part.relpartbound, part.oid),
          CASE WHEN part.relkind = 'p' THEN pg_get_partkeydef(part.oid) END)
        ORDER BY ns.nspname COLLATE "C", part.relname COLLATE "C")
      FROM pg_partition_tree(r.oid::regclass) tree JOIN pg_class part ON part.oid = tree.relid
      JOIN pg_namespace ns ON ns.oid = part.relnamespace
      JOIN pg_class parent ON parent.oid = tree.parentrelid
      JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace WHERE tree.level > 0
    )) END
  ) END AS definition
FROM jsonb_to_recordset($1::jsonb) AS requested(schema text, "table" text, columns text[])
LEFT JOIN pg_namespace n ON n.nspname = requested.schema
LEFT JOIN pg_class r ON r.relnamespace = n.oid AND r.relname = requested."table"
CROSS JOIN LATERAL (SELECT CASE WHEN r.relkind IN ('r', 'p', 'v', 'm', 'f')
  THEN has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(r.oid, 'SELECT')
  ELSE false END AS readable) access
ORDER BY requested.schema COLLATE "C", requested."table" COLLATE "C"`;

type CatalogObject = {
  schema: string;
  table: string;
  state: PostgresSchemaSnapshot["objects"][number]["state"];
  definition: Record<string, unknown> | null;
  read_only: boolean;
};

const RELATION_ATTRIBUTES = ["kind", "owner", "view", "partitioning"];
const NAMED_ATTRIBUTES = ["columns", "constraints", "indexes"];
const COLUMN_SHAPE_ATTRIBUTES = [
  "column-type",
  "column-nullable",
  "column-enum",
  "column-serial",
  "column-without-default",
];

export function postgresColumnTypeHash(type: string): string {
  // Normalize built-in spellings used by the compiler and by PostgreSQL's format_type.
  const temporal =
    /^(timestamp|timestamptz|time|timetz)(?: *\( *([0-6]) *\))?(?: +(with(?:out)? time zone))?$/i.exec(
      type,
    );
  if (temporal) {
    const [, kind, precision, zone] = temporal;
    const normalized = kind.toLowerCase();
    const zoned = normalized === "timestamptz" || normalized === "timetz";
    const base = normalized.startsWith("timestamp") ? "timestamp" : "time";
    return hash([
      base,
      precision ?? "6",
      zone?.toLowerCase() ?? (zoned ? "with time zone" : "without time zone"),
    ]);
  }
  const numeric = /^numeric *\( *(\d+)(?: *, *(-?\d+))? *\)$/i.exec(type);
  if (numeric) return hash(`numeric(${numeric[1]},${numeric[2] ?? "0"})`);
  if (/^numeric$/i.test(type)) return hash("numeric");
  const character = /^(?:char|character)(?: *\( *(\d+) *\))?$/i.exec(type);
  if (character) return hash(`character(${character[1] ?? "1"})`);
  if (/^serial$/i.test(type)) return hash("integer");
  if (/^bigserial$/i.test(type)) return hash("bigint");
  if (/^smallserial$/i.test(type)) return hash("smallint");
  if (/^(?:varchar|character varying)(?: *\( *\d+ *\))?$/i.test(type))
    return hash(
      type
        .toLowerCase()
        .replace(/^varchar/, "character varying")
        .replace(/ *\( *(\d+) *\)$/, "($1)"),
    );
  if (/^(?:text|bigint|boolean|date|integer|smallint|real|double precision)$/i.test(type))
    return hash(type.toLowerCase());
  return hash(type);
}

export function validCatalogAttributes(value: unknown, present: boolean): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const attributes = value as Record<string, unknown>;
  if (!present) return Object.keys(attributes).length === 0;
  if (!RELATION_ATTRIBUTES.every((kind) => Object.hasOwn(attributes, JSON.stringify([kind]))))
    return false;
  return Object.entries(attributes).every(([key, digest]) => {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return false;
    try {
      const path: unknown = JSON.parse(key);
      return (
        Array.isArray(path) &&
        JSON.stringify(path) === key &&
        ((path.length === 1 && RELATION_ATTRIBUTES.includes(path[0])) ||
          (path.length === 2 &&
            [...NAMED_ATTRIBUTES, ...COLUMN_SHAPE_ATTRIBUTES].includes(path[0]) &&
            isIdentifier(path[1])))
      );
    } catch {
      return false;
    }
  });
}

function attributeHashes(definition: CatalogObject["definition"]): Record<string, string> {
  const entries: [string, string][] = [];
  for (const [kind, value] of Object.entries(definition ?? {})) {
    if (NAMED_ATTRIBUTES.includes(kind)) {
      for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
        entries.push([JSON.stringify([kind, name]), hash(entry)]);
        if (
          kind === "columns" &&
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          typeof entry[1] === "boolean"
        ) {
          entries.push([JSON.stringify(["column-type", name]), postgresColumnTypeHash(entry[0])]);
          entries.push([JSON.stringify(["column-nullable", name]), hash(!entry[1])]);
          if (Array.isArray(entry[7]))
            entries.push([
              JSON.stringify(["column-enum", name]),
              hash([
                entry[7][0],
                entry[7][1],
                hash(entry[7][2]),
                ...(entry[7][3] ? ["array"] : []),
              ]),
            ]);
          if (entry[8] === true)
            entries.push([JSON.stringify(["column-serial", name]), hash(true)]);
          entries.push([
            JSON.stringify(["column-without-default", name]),
            hash(entry[2] === "" && entry[3] === "" && entry[4] === null),
          ]);
        }
      }
    } else {
      entries.push([JSON.stringify([kind]), hash(value)]);
    }
  }
  return Object.fromEntries(entries);
}

export async function inspectPostgresDataSchema(
  manifests: readonly DataManifest[],
  connection: string,
  connectionString: string,
): Promise<PostgresSchemaSnapshot> {
  requirePlanInput(
    manifests.some((manifest) => manifest.connections.some((ref) => ref.id === connection)),
    "invalid-plan-connection",
  );
  const objects = managedPostgresObjects(manifests, connection);
  requirePlanInput(objects.length > 0, "empty-inspection-scope");
  return withPostgresPlanClient(connectionString, "inspect", async (client) => {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL ROLE NONE");
    const snapshot = await readPostgresPlanSnapshot(client, objects, connection, true);
    await client.query("COMMIT");
    return snapshot;
  });
}

async function databaseFingerprint(client: Client): Promise<string> {
  const { rows } = await client.query<{ system: string; database: string }>(
    `SELECT control.system_identifier::text AS system, db.oid::text AS database
     FROM pg_control_system() control CROSS JOIN pg_database db
     WHERE db.datname = current_database()`,
  );
  requirePlanInput(rows[0], "postgres-target-identity-unavailable");
  return hash(rows[0]);
}

export async function inspectPostgresApplyTarget(
  connectionString: string,
  owner: string,
): Promise<PostgresApplyTarget> {
  requirePlanInput(isIdentifier(owner), "invalid-apply-owner");
  return withPostgresPlanClient(connectionString, "target", async (client, endpoint) => {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL ROLE NONE");
    const database = await databaseFingerprint(client);
    await client.query("COMMIT");
    return { endpoint, database, owner: hash(owner) };
  });
}

export async function readPostgresPlanSnapshot(
  client: Client,
  objects: readonly ManagedPostgresObject[],
  connection: string,
  readOnly: boolean,
): Promise<PostgresSchemaSnapshot> {
  const { rows } = await client.query<CatalogObject>(INSPECT_OBJECTS, [JSON.stringify(objects)]);
  requirePlanInput(
    rows.length === objects.length && rows.every((row) => row.read_only === readOnly),
    readOnly ? "inspection-read-only-unverified" : "apply-writable-session-unverified",
  );
  return {
    formatVersion: 1,
    connection,
    scopeHash: hash(objects),
    objects: rows.map(({ schema, table, state, definition }) => ({
      schema,
      table,
      state,
      attributes: attributeHashes(definition),
    })),
  };
}

export async function withPostgresPlanClient<T>(
  connectionString: string,
  access:
    | "inspect"
    | "target"
    | { readonly target: PostgresApplyTarget; readonly signal?: AbortSignal },
  run: (client: Client, endpoint: string) => Promise<T>,
): Promise<T> {
  const readOnly = typeof access === "string";
  const target = readOnly ? undefined : access.target;
  const signal = readOnly ? undefined : access.signal;
  requirePlanInput(/^postgres(?:ql)?:\/\//.test(connectionString), "invalid-inspection-connection");
  const socket = new Socket();
  const abort = () => socket.destroy();
  let client: Client | undefined;
  let transportError: Error | undefined;
  let connected = false;
  try {
    requirePlanInput(!signal?.aborted, "apply-cancelled");
    signal?.addEventListener("abort", abort, { once: true });
    const url = new URL(connectionString);
    const params = url.searchParams;
    requirePlanInput(
      (params.getAll("host").at(-1) || url.hostname) &&
        (params.getAll("user").at(-1) || url.username) &&
        url.pathname.length > 1,
      "invalid-inspection-connection",
    );
    const port = params.getAll("port").at(-1) || url.port || "5432";
    requirePlanInput(
      /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535,
      "invalid-inspection-connection",
    );
    requirePlanInput(
      params.getAll("uselibpqcompat").at(-1) !== "true",
      "invalid-inspection-connection",
    );
    const tlsPaths: Partial<Record<"key" | "cert" | "ca", string>> = {};
    for (const [name, field] of [
      ["sslkey", "key"],
      ["sslcert", "cert"],
      ["sslrootcert", "ca"],
    ] as const) {
      const path = params.getAll(name).at(-1);
      if (path) tlsPaths[field] = path;
      params.delete(name);
    }
    const connectionConfig = parseIntoClientConfig(url.href);
    requirePlanInput(
      connectionConfig.user && connectionConfig.host && connectionConfig.database,
      "invalid-inspection-connection",
    );
    const host = connectionConfig.host.replace(/^\[(.+)\]$/, "$1");
    const useTls =
      connectionConfig.ssl !== false &&
      (connectionConfig.ssl !== undefined || Object.keys(tlsPaths).length > 0);
    const socketHost = access !== "inspect" && !useTls && host === "localhost" ? "127.0.0.1" : host;
    if (access !== "inspect") {
      requirePlanInput(!tlsPaths.ca, "apply-ca-must-use-node-trust");
      const local =
        socketHost.startsWith("/") ||
        socketHost === "::1" ||
        (isIPv4(socketHost) && socketHost.startsWith("127."));
      requirePlanInput(
        (local && !useTls) || (useTls && params.getAll("sslmode").at(-1) === "verify-full"),
        "unverified-apply-tls",
      );
    }
    if (target)
      requirePlanInput(target.owner === hash(connectionConfig.user), "postgres-target-mismatch");
    const tlsFiles: Partial<Record<"key" | "cert" | "ca", Buffer>> = {};
    for (const field of ["key", "cert", "ca"] as const) {
      const path = tlsPaths[field];
      if (!path) continue;
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        requirePlanInput((await file.stat()).isFile(), "inspection-connection-failed");
        tlsFiles[field] = await file.readFile();
      } finally {
        await file.close();
      }
    }
    const endpoint = hash([socketHost, Number(port), connectionConfig.database, useTls]);
    if (target) requirePlanInput(target.endpoint === endpoint, "postgres-target-mismatch");
    // Passing a callback without a URL password prevents pg's ambient password lookup.
    const options = {
      user: connectionConfig.user,
      host: socketHost,
      database: connectionConfig.database,
      port: Number(port),
      password:
        connectionConfig.password ||
        (() => {
          throw new DataConfigProblem(
            "inspection-authentication-failed",
            "PostgreSQL schema inspection did not complete.",
          );
        }),
      ssl: useTls
        ? {
            ...(typeof connectionConfig.ssl === "object" ? connectionConfig.ssl : {}),
            rejectUnauthorized:
              access !== "inspect" ||
              typeof connectionConfig.ssl !== "object" ||
              connectionConfig.ssl.rejectUnauthorized !== false,
            checkServerIdentity: (_hostname: string, certificate: PeerCertificate) =>
              checkServerIdentity(host, certificate),
            ...tlsFiles,
          }
        : false,
      sslnegotiation: params.getAll("sslnegotiation").at(-1) || "postgres",
      replication: "false",
      client_encoding: "UTF8",
      application_name: readOnly ? "croco-data-inspect" : "croco-data-apply",
      connectionTimeoutMillis: 5000,
      query_timeout: readOnly ? 10000 : 61000,
      options: [
        `-c default_transaction_read_only=${readOnly ? "on" : "off"}`,
        "-c search_path=pg_catalog -c DateStyle=ISO,YMD -c TimeZone=UTC -c IntervalStyle=postgres",
        `-c statement_timeout=${readOnly ? "8s" : "60s"}`,
      ].join(" "),
      stream: () => socket,
    };
    // The JavaScript driver enforces the supplied Node TLS options.
    const PgClient = loadDependency("pg/lib/client.js") as typeof Client;
    client = new PgClient(options);
    // The driver also emits transport failures outside the query promise.
    client.on("error", (error: Error) => {
      transportError = error;
    });
    requirePlanInput(!signal?.aborted, "apply-cancelled");
    await client.connect();
    connected = true;
    if (target) {
      await client.query("SET SESSION ROLE NONE");
      const { rows } = await client.query<{ owner: string }>("SELECT current_user AS owner");
      requirePlanInput(
        rows[0] &&
          target.owner === hash(rows[0].owner) &&
          target.database === (await databaseFingerprint(client)),
        "postgres-target-mismatch",
      );
    }
    const result = await run(client, endpoint);
    if (transportError) throw transportError;
    return result;
  } catch (error) {
    if (error instanceof DataConfigProblem) throw error;
    if (!readOnly)
      throw new DataConfigProblem(
        connected ? "apply-session-interrupted" : "apply-connection-failed",
        connected
          ? "The PostgreSQL session ended without a confirmed result. Reconcile the reviewed plan before retrying."
          : "PostgreSQL could not open the selected apply connection.",
      );
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    let reason = connected ? "inspection-query-failed" : "inspection-connection-failed";
    if (code === "28P01" || code === "28000") reason = "inspection-authentication-failed";
    else if (
      code === "57014" ||
      code === "ETIMEDOUT" ||
      (error instanceof Error && ["Query read timeout", "timeout expired"].includes(error.message))
    )
      reason = "inspection-timed-out";
    throw new DataConfigProblem(reason, "PostgreSQL schema inspection did not complete.");
  } finally {
    let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      if (client) {
        await Promise.race([
          client.end().catch(() => undefined),
          new Promise<void>((resolve) => {
            cleanupDeadline = setTimeout(resolve, 1000);
          }),
        ]);
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(cleanupDeadline);
      socket.destroy();
    }
  }
}
