import { PAGE_PERFORMANCE_P75_METHOD, parsePagePerformanceGroupBy } from "@croco/metrics-core";
import { PAGE_PERFORMANCE_QUERY_FIELDS } from "@croco/metrics-core/runtime";
import { WarehouseContractError } from "@croco/warehouse-core";
import type {
  MetricWindow,
  PagePerformanceDimension,
  PagePerformanceDistribution,
} from "@croco/metrics-core";
import type { FactDescriptor } from "@croco/warehouse-core";
import { factColumnName, factTableName, quoteIdentifier } from "./schema";

export function compilePostgresPagePerformance(
  descriptor: FactDescriptor,
  groupBy: readonly PagePerformanceDimension[],
  window: MetricWindow,
  scope: string,
  revision: number,
  maxRows: number,
  maxBytes: number,
) {
  const dimensions = parsePagePerformanceGroupBy(groupBy);
  const calendar = /^\d{4}-\d{2}-\d{2}$/.test(window.from) && /^\d{4}-\d{2}-\d{2}$/.test(window.to);
  const instant = (value: string) => {
    const time = Date.parse(value);
    if (!Number.isFinite(time) || value.startsWith("0000-"))
      throw new WarehouseContractError("WAREHOUSE_PAGE_PERFORMANCE_WINDOW");
    const canonical = new Date(time).toISOString();
    if ((calendar ? canonical.slice(0, 10) : canonical) !== value)
      throw new WarehouseContractError("WAREHOUSE_PAGE_PERFORMANCE_WINDOW");
    return canonical;
  };
  const from = instant(window.from);
  const to = instant(window.to);
  if (Date.parse(from) >= Date.parse(to))
    throw new WarehouseContractError("WAREHOUSE_PAGE_PERFORMANCE_WINDOW");

  const column = (name: string) => quoteIdentifier(factColumnName(descriptor, name));
  const [pageInstance, metricId, metricRevision] = ["pageInstance", "metricId", "revision"].map(
    column,
  );
  const [name, policy, library, value, started] = [
    "name",
    "samplingPolicy",
    "libraryVersion",
    "value",
    "startedAt",
  ].map(column);
  const navigation = column("navigationType");
  const population =
    "CASE WHEN " + navigation + " = 'soft-navigation' THEN 'soft-navigation' ELSE 'document' END";
  const groupedColumns = [name, policy, library, ...dimensions.map(column)];
  const latestColumns = [...new Set([...groupedColumns, navigation, value, started])];
  const groupJson = dimensions.map((key) => `'${key}', ${column(key)}`).join(", ");
  return {
    sql: `WITH latest AS (
      SELECT DISTINCT ON (${pageInstance}, ${metricId}) ${latestColumns.join(", ")}
      FROM ${quoteIdentifier(factTableName(descriptor))} f
      WHERE _scope = $1
      AND _visible_from <= $2 AND (_visible_to IS NULL OR _visible_to > $2)
      AND NOT EXISTS (
        SELECT 1 FROM warehouse_suppressions s
        WHERE s.scope_key = $1 AND s.model_version = $3 AND s.identity = f._identity
      )
      ORDER BY ${pageInstance}, ${metricId}, ${metricRevision} DESC
    ), bounded AS MATERIALIZED (
      SELECT jsonb_build_object(
        'group', jsonb_build_object(${groupJson}),
        'population', ${population},
        'name', ${name}, 'samplingPolicy', ${policy}, 'libraryVersion', ${library},
        'count', count(*), 'min', min(${value}::double precision), 'max', max(${value}::double precision),
        'p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY ${value}::double precision),
        'p75', percentile_cont(0.75) WITHIN GROUP (ORDER BY ${value}::double precision)
      ) AS distribution
      FROM latest
      WHERE ${started} >= $4::timestamptz AND ${started} < $5::timestamptz
      GROUP BY ${groupedColumns.join(", ")}, ${population}
      LIMIT ($6::integer + 1)
    ), bounds AS (
      SELECT count(*) > $6 OR COALESCE(sum(octet_length(distribution::text) + 2), 0) + 2 > $7 AS exceeded
      FROM bounded
    ) SELECT exceeded,
      CASE WHEN exceeded THEN NULL
        ELSE (SELECT COALESCE(jsonb_agg(distribution ORDER BY distribution), '[]'::jsonb) FROM bounded)
      END AS data FROM bounds`,
    params: [scope, revision, descriptor.semanticHash, from, to, maxRows, maxBytes],
    requiredColumns: PAGE_PERFORMANCE_QUERY_FIELDS,
  };
}

export function decodePostgresPagePerformance(
  row:
    | Readonly<{
        exceeded: boolean;
        data: readonly Omit<PagePerformanceDistribution, "unit" | "method">[];
      }>
    | undefined,
): readonly PagePerformanceDistribution[] {
  if (!row || row.exceeded !== false || !Array.isArray(row.data))
    throw new WarehouseContractError("WAREHOUSE_READ_LIMIT");
  return row.data.map((distribution) => ({
    ...distribution,
    unit: distribution.name === "CLS" ? "score" : "ms",
    method: PAGE_PERFORMANCE_P75_METHOD,
  }));
}
