import { Problem, ProblemCategory } from "@croco/problems-core";
import { c, defineFact } from "@croco/warehouse-core";

import {
  PagePerformanceProblem,
  PAGE_PERFORMANCE_METRICS,
  WEB_VITAL_NAMES,
  WEB_VITAL_NAVIGATIONS,
  PAGE_PERFORMANCE_P75_METHOD,
  isPagePerformanceToken,
  isPagePerformanceMetricApplicable,
  parsePagePerformanceGroupBy,
} from "./PagePerformance";
import { hashPageExperience } from "./PageExperience";
import type {
  PagePerformanceCoverage,
  PagePerformanceDimension,
  PagePerformanceDistribution,
  PagePerformanceReport,
} from "./PagePerformance";
import type {
  MetricReadContext,
  MetricReadQuality,
  MetricWindow,
  RegisteredMetricDefinition,
  RegisteredMetricQuery,
} from "./read/MetricReadService";

class PagePerformanceSourceMismatchProblem extends Problem {
  readonly code = "metrics/page-performance/source-mismatch";
  readonly category = ProblemCategory.InternalServerError;

  constructor() {
    super(
      undefined,
      undefined,
      "Page performance data does not match the authorized source contract",
    );
  }
}

export const PAGE_PERFORMANCE_FACT = defineFact("page_performance", {
  version: 1,
  kind: "transaction",
  scope: "tenant",
  grain: {
    description: "One immutable browser metric revision",
    key: ["pageInstance", "metricId", "revision"],
  },
  columns: {
    pageInstance: c.id(),
    metricId: c.id(),
    name: c.string(),
    navigationType: c.string(),
    startedAt: c.instant({ precision: "millisecond" }),
    observedAt: c.instant({ precision: "millisecond" }),
    revision: c.int64({ min: "1", max: "2147483647" }),
    value: c.string({ description: "Canonical text of the validated finite JavaScript number" }),
    pageTemplate: c.string(),
    device: c.string(),
    deployRef: c.string(),
    libraryVersion: c.string(),
    samplingPolicy: c.string(),
    subjectRef: c.subjectId("browser-visit", { sensitivity: "sensitive" }),
  },
  time: { event: "startedAt" },
  write: { mode: "append", duplicate: "ignore-identical", conflict: "reject" },
});

export const PAGE_PERFORMANCE_QUERY_FIELDS = Object.freeze(
  Object.keys(PAGE_PERFORMANCE_FACT.columns).filter(
    (name) => name !== "subjectRef" && name !== "observedAt",
  ),
);

function distributionNavigation(
  group: PagePerformanceDistribution["group"],
  population: PagePerformanceDistribution["population"] | null,
): string {
  return group.navigationType ?? (population === "soft-navigation" ? "soft-navigation" : "unknown");
}

export function parsePagePerformanceDistributions(
  data: unknown,
): readonly PagePerformanceDistribution[] {
  if (!Array.isArray(data) || data.length > 1000) throw new PagePerformanceProblem();
  const keys = [
    "group",
    "population",
    "name",
    "unit",
    "samplingPolicy",
    "libraryVersion",
    "count",
    "min",
    "p50",
    "p75",
    "max",
    "method",
  ];
  return data.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new PagePerformanceProblem();
    const row = value as PagePerformanceDistribution;
    if (
      Object.keys(row).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(row, key)) ||
      !row.group ||
      typeof row.group !== "object" ||
      Array.isArray(row.group) ||
      !Object.values(row.group).every(isPagePerformanceToken) ||
      (row.population !== "document" && row.population !== "soft-navigation") ||
      (Object.hasOwn(row.group, "navigationType") &&
        (!WEB_VITAL_NAVIGATIONS.some((navigation) => navigation === row.group.navigationType) ||
          (row.population === "soft-navigation") !==
            (row.group.navigationType === "soft-navigation"))) ||
      !PAGE_PERFORMANCE_METRICS.includes(row.name) ||
      !isPagePerformanceMetricApplicable(
        row.name,
        distributionNavigation(row.group, row.population),
      ) ||
      row.unit !== (row.name === "CLS" ? "score" : "ms") ||
      !isPagePerformanceToken(row.samplingPolicy) ||
      !isPagePerformanceToken(row.libraryVersion) ||
      !Number.isSafeInteger(row.count) ||
      row.count < 1 ||
      ![row.min, row.p50, row.p75, row.max].every(Number.isFinite) ||
      row.min < 0 ||
      row.min > row.p50 ||
      row.p50 > row.p75 ||
      row.p75 > row.max ||
      row.method !== PAGE_PERFORMANCE_P75_METHOD
    )
      throw new PagePerformanceProblem();
    parsePagePerformanceGroupBy(Object.keys(row.group));
    return row;
  });
}

function missingMetrics(
  distributions: readonly PagePerformanceDistribution[],
): PagePerformanceReport["missing"] {
  const groups = new Map<
    string,
    {
      group: PagePerformanceDistribution["group"];
      population: PagePerformanceDistribution["population"] | null;
      samplingPolicy: string | null;
      libraryVersion: string | null;
      observed: Set<PagePerformanceDistribution["name"]>;
    }
  >();
  for (const { group, population, samplingPolicy, libraryVersion, name } of distributions) {
    const key = JSON.stringify([
      Object.entries(group).sort(),
      population,
      samplingPolicy,
      libraryVersion,
    ]);
    const current = groups.get(key);
    if (current) current.observed.add(name);
    else
      groups.set(key, {
        group,
        population,
        samplingPolicy,
        libraryVersion,
        observed: new Set([name]),
      });
  }
  if (!groups.size)
    groups.set("", {
      group: {},
      population: null,
      samplingPolicy: null,
      libraryVersion: null,
      observed: new Set(),
    });
  return [...groups.values()].flatMap(
    ({ group, population, samplingPolicy, libraryVersion, observed }) => {
      const navigationType = distributionNavigation(group, population);
      return PAGE_PERFORMANCE_METRICS.filter(
        (name) => isPagePerformanceMetricApplicable(name, navigationType) && !observed.has(name),
      ).map((name) => ({
        group,
        population,
        samplingPolicy,
        libraryVersion,
        name,
        count: 0,
        p75: null,
        reason: "no-observed-samples",
      }));
    },
  );
}

const UNKNOWN_COVERAGE: PagePerformanceCoverage = Object.freeze({
  source: "unknown",
  consentDenied: null,
  unsupported: null,
  dropped: null,
});

function parseCoverage(value: unknown): PagePerformanceCoverage {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new PagePerformanceProblem();
  const coverage = value as PagePerformanceCoverage;
  if (
    Object.keys(coverage).length !== 4 ||
    !["observed", "blocked", "unknown"].includes(coverage.source) ||
    ![coverage.consentDenied, coverage.dropped].every(
      (count) => count === null || (Number.isSafeInteger(count) && count >= 0),
    ) ||
    (coverage.unsupported !== null &&
      (!Array.isArray(coverage.unsupported) ||
        coverage.unsupported.length > WEB_VITAL_NAMES.length ||
        new Set(coverage.unsupported).size !== coverage.unsupported.length ||
        coverage.unsupported.some((name) => !WEB_VITAL_NAMES.includes(name))))
  )
    throw new PagePerformanceProblem();
  return {
    source: coverage.source,
    consentDenied: coverage.consentDenied,
    unsupported: coverage.unsupported,
    dropped: coverage.dropped,
  };
}

function parseReport(input: unknown): PagePerformanceReport {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 4
  )
    throw new PagePerformanceProblem();
  const {
    availability,
    coverage,
    distributions: raw,
    missing: claimed,
  } = input as PagePerformanceReport;
  if (availability !== "exact" && availability !== "exact-method-unavailable")
    throw new PagePerformanceProblem();
  const distributions = parsePagePerformanceDistributions(raw);
  if (availability === "exact-method-unavailable" && distributions.length)
    throw new PagePerformanceProblem();
  const missing = availability === "exact" ? missingMetrics(distributions) : [];
  if (
    !Array.isArray(claimed) ||
    claimed.length !== missing.length ||
    claimed.some((row, index) => {
      const expected = missing[index];
      return (
        !row ||
        Object.keys(row).length !== 8 ||
        row.population !== expected.population ||
        row.name !== expected.name ||
        row.count !== 0 ||
        row.p75 !== null ||
        row.reason !== expected.reason ||
        row.samplingPolicy !== expected.samplingPolicy ||
        row.libraryVersion !== expected.libraryVersion ||
        !row.group ||
        JSON.stringify(Object.entries(row.group).sort()) !==
          JSON.stringify(Object.entries(expected.group).sort())
      );
    })
  )
    throw new PagePerformanceProblem();
  return { availability, distributions, missing, coverage: parseCoverage(coverage) };
}

export async function registerPagePerformanceQuery(options: {
  sourceRef: string;
  limits: RegisteredMetricQuery["limits"];
  load(request: {
    context: MetricReadContext;
    snapshotId: string;
    window: MetricWindow;
    groupBy: readonly PagePerformanceDimension[];
    signal: AbortSignal;
  }): Promise<{
    data: readonly PagePerformanceDistribution[];
    snapshotId: string;
    sourceRevision: string;
    quality: MetricReadQuality;
    coverage?: PagePerformanceCoverage;
  }>;
}): Promise<{ definition: RegisteredMetricDefinition; query: RegisteredMetricQuery }> {
  const { sourceRef, load } = options;
  const limits = { ...options.limits };
  const definition: RegisteredMetricDefinition = {
    id: "page-performance",
    version: 1,
    hash: await hashPageExperience({ sourceRef, method: PAGE_PERFORMANCE_P75_METHOD }),
    description: "Exact distribution of the latest browser-observed revision per visit and metric.",
    unit: "browser-metric",
    population: "browser-observed",
    sourceRefs: [sourceRef],
    requiredFields: PAGE_PERFORMANCE_QUERY_FIELDS,
    requiresRaw: false,
  };
  const query: RegisteredMetricQuery = {
    id: definition.id,
    version: definition.version,
    definitionRefs: [definition.id],
    unit: definition.unit,
    population: definition.population,
    filter: "browser-observed-latest",
    requiredFields: definition.requiredFields,
    requiresRaw: false,
    partialDataPolicy: "authorized",
    limits,
    inputSchema: { parse: parsePagePerformanceGroupBy },
    inputKey: (input) => JSON.stringify(parsePagePerformanceGroupBy(input)),
    outputSchema: { parse: parseReport },
    async readExecutor({ input, window, context, signal }) {
      const [source] = context.sourceRevisions;
      const [snapshotId] = context.snapshotRefs;
      if (
        context.sourceRevisions.length !== 1 ||
        context.snapshotRefs.length !== 1 ||
        source?.sourceRef !== sourceRef ||
        !snapshotId
      )
        throw new PagePerformanceSourceMismatchProblem();
      const sourceRevision = source.revision;
      const groupBy = parsePagePerformanceGroupBy(input);
      const { signal: callerSignal, ...readContext } = context;
      const loaded = structuredClone(
        await load({
          context: {
            ...structuredClone(readContext),
            ...(callerSignal ? { signal: callerSignal } : {}),
          },
          snapshotId,
          window: { ...window },
          groupBy: [...groupBy],
          signal,
        }),
      );
      if (loaded.snapshotId !== snapshotId || loaded.sourceRevision !== sourceRevision)
        throw new PagePerformanceSourceMismatchProblem();
      const exact = loaded.quality.exactness === "exact";
      let data: PagePerformanceReport;
      try {
        const distributions = exact ? parsePagePerformanceDistributions(loaded.data) : [];
        if (
          distributions.some(
            (row) =>
              Object.keys(row.group).length !== groupBy.length ||
              groupBy.some((dimension) => !Object.hasOwn(row.group, dimension)),
          )
        )
          throw new PagePerformanceSourceMismatchProblem();
        data = {
          availability: exact ? "exact" : "exact-method-unavailable",
          distributions,
          missing: exact ? missingMetrics(distributions) : [],
          coverage: parseCoverage(loaded.coverage ?? UNKNOWN_COVERAGE),
        };
      } catch (error) {
        if (error instanceof PagePerformanceProblem)
          throw new PagePerformanceSourceMismatchProblem();
        throw error;
      }
      return {
        data,
        principal: context.principal,
        definition,
        unit: definition.unit,
        population: definition.population,
        filter: "browser-observed-latest",
        fieldRefs: definition.requiredFields,
        window,
        sourceRevisions: context.sourceRevisions,
        snapshotRefs: context.snapshotRefs,
        quality: { ...loaded.quality, populationCoverage: "partial" },
        diagnostics: ["browser-observed-population-only"],
        rows: data.distributions.length + data.missing.length,
        bytes: new TextEncoder().encode(JSON.stringify(data)).length,
        cost: data.distributions.length,
      };
    },
  };
  return { definition, query };
}
