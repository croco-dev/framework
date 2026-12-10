import { Problem, ProblemCategory } from "@croco/problems-core";

export const WEB_VITAL_NAMES = Object.freeze(["CLS", "FCP", "INP", "LCP", "TTFB"] as const);
export const PAGE_PERFORMANCE_METRICS = Object.freeze([
  ...WEB_VITAL_NAMES,
  "Navigation load",
  "Resource max",
] as const);
export const WEB_VITAL_NAVIGATIONS = Object.freeze([
  "navigate",
  "reload",
  "back-forward",
  "back-forward-cache",
  "soft-navigation",
  "prerender",
  "restore",
  "unknown",
] as const);
export const PAGE_PERFORMANCE_DIMENSIONS = Object.freeze([
  "pageTemplate",
  "device",
  "navigationType",
  "deployRef",
] as const);
export const PAGE_PERFORMANCE_P75_METHOD = "linear-interpolation-v1";

export type WebVitalName = (typeof WEB_VITAL_NAMES)[number];
export type PagePerformanceMetric = (typeof PAGE_PERFORMANCE_METRICS)[number];
export type WebVitalNavigation = (typeof WEB_VITAL_NAVIGATIONS)[number];
export type PagePerformanceDimension = (typeof PAGE_PERFORMANCE_DIMENSIONS)[number];

export type PagePerformanceObservation = Readonly<{
  pageInstance: string;
  metricId: string;
  name: PagePerformanceMetric;
  navigationType: WebVitalNavigation;
  pageTemplateHint?: string;
  startedAt: string;
  observedAt: string;
  revision: number;
  value: number;
}>;

export type PagePerformanceSample = Omit<PagePerformanceObservation, "pageTemplateHint"> &
  Readonly<{
    pageTemplate: string;
    device: string;
    deployRef: string;
    libraryVersion: string;
    samplingPolicy: string;
  }>;

export type PagePerformanceDistribution = Readonly<{
  group: Partial<Record<PagePerformanceDimension, string>>;
  population: "document" | "soft-navigation";
  name: PagePerformanceMetric;
  unit: "ms" | "score";
  samplingPolicy: string;
  libraryVersion: string;
  count: number;
  min: number;
  p50: number;
  p75: number;
  max: number;
  method: typeof PAGE_PERFORMANCE_P75_METHOD;
}>;

export const PAGE_PERFORMANCE_MAX_DROPPED = 2_147_483_647;
export const PAGE_PERFORMANCE_MAX_DERIVED_VISITS = 128;

export type PagePerformanceBrowserCoverage = Readonly<{
  unsupported: readonly WebVitalName[] | null;
  dropped: number;
}>;

export type PagePerformanceCoverage = Readonly<{
  source: "observed" | "blocked" | "unknown";
  consentDenied: number | null;
  unsupported: readonly WebVitalName[] | null;
  dropped: number | null;
}>;

export type PagePerformanceReport = Readonly<{
  availability: "exact" | "exact-method-unavailable";
  distributions: readonly PagePerformanceDistribution[];
  coverage: PagePerformanceCoverage;
  missing: readonly Readonly<{
    group: PagePerformanceDistribution["group"];
    population: PagePerformanceDistribution["population"] | null;
    samplingPolicy: string | null;
    libraryVersion: string | null;
    name: PagePerformanceMetric;
    count: 0;
    p75: null;
    reason: "no-observed-samples";
  }>[];
}>;

export function isPagePerformanceDocumentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,69}$/.test(value);
}

export function pagePerformanceMetricId(name: PagePerformanceMetric): string {
  return name.toLowerCase().replace(" ", "-");
}

export function pagePerformanceVisitId(documentId: string, restore = 0): string {
  if (
    !isPagePerformanceDocumentId(documentId) ||
    !Number.isSafeInteger(restore) ||
    restore < 0 ||
    restore > PAGE_PERFORMANCE_MAX_DERIVED_VISITS
  )
    throw new PagePerformanceProblem();
  return restore ? `${documentId}:restore:${restore}` : documentId;
}

export function pagePerformanceSoftVisitId(documentId: string, navigationId: number): string {
  if (
    !isPagePerformanceDocumentId(documentId) ||
    !Number.isSafeInteger(navigationId) ||
    navigationId < 1 ||
    navigationId > PAGE_PERFORMANCE_MAX_DERIVED_VISITS
  )
    throw new PagePerformanceProblem();
  return documentId + ":soft:" + navigationId;
}

export function parsePagePerformanceBrowserCoverage(
  value: unknown,
): PagePerformanceBrowserCoverage {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "unsupported") ||
    !Object.hasOwn(value, "dropped")
  )
    throw new PagePerformanceProblem();
  const coverage = value as PagePerformanceBrowserCoverage;
  if (
    !Number.isSafeInteger(coverage.dropped) ||
    coverage.dropped < 0 ||
    coverage.dropped > PAGE_PERFORMANCE_MAX_DROPPED ||
    (coverage.unsupported !== null &&
      (!Array.isArray(coverage.unsupported) ||
        coverage.unsupported.length > WEB_VITAL_NAMES.length ||
        new Set(coverage.unsupported).size !== coverage.unsupported.length ||
        coverage.unsupported.some((name) => !WEB_VITAL_NAMES.includes(name))))
  )
    throw new PagePerformanceProblem();
  return coverage;
}

export class PagePerformanceProblem extends Problem {
  readonly code = "metrics/page-performance/invalid";
  readonly category = ProblemCategory.ValidationError;
  constructor() {
    super(undefined, undefined, "Invalid page performance observation or query");
  }
}

export function isPagePerformanceToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function isPagePerformanceMetricApplicable(
  name: PagePerformanceMetric,
  navigationType: string,
): boolean {
  if (navigationType === "soft-navigation" && name === "TTFB") return false;
  const loadTiming = name === "Resource max" || name === "Navigation load";
  return (
    !loadTiming || (navigationType !== "soft-navigation" && navigationType !== "back-forward-cache")
  );
}

export function parsePagePerformanceObservation(value: unknown): PagePerformanceObservation {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new PagePerformanceProblem();
  const row = value as PagePerformanceObservation;
  const keys = [
    "pageInstance",
    "metricId",
    "name",
    "navigationType",
    "startedAt",
    "observedAt",
    "revision",
    "value",
  ];
  const hasTemplateHint = Object.hasOwn(row, "pageTemplateHint");
  if (
    Object.keys(row).length !== keys.length + Number(hasTemplateHint) ||
    !keys.every((key) => Object.hasOwn(row, key)) ||
    (hasTemplateHint &&
      ((row.navigationType !== "soft-navigation" && row.navigationType !== "back-forward-cache") ||
        !isPagePerformanceToken(row.pageTemplateHint))) ||
    !isPagePerformanceMetricApplicable(row.name, row.navigationType) ||
    !isPagePerformanceToken(row.pageInstance) ||
    !PAGE_PERFORMANCE_METRICS.includes(row.name) ||
    row.metricId !== pagePerformanceMetricId(row.name) ||
    !WEB_VITAL_NAVIGATIONS.includes(row.navigationType) ||
    !isTimestamp(row.startedAt) ||
    !isTimestamp(row.observedAt) ||
    row.startedAt > row.observedAt ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    row.revision > 2147483647 ||
    !Number.isFinite(row.value) ||
    row.value < 0 ||
    row.value >= 1e9
  )
    throw new PagePerformanceProblem();
  return row;
}

export function parsePagePerformanceGroupBy(value: unknown): readonly PagePerformanceDimension[] {
  if (
    !Array.isArray(value) ||
    value.length > PAGE_PERFORMANCE_DIMENSIONS.length ||
    new Set(value).size !== value.length ||
    value.some(
      (dimension: PagePerformanceDimension) => !PAGE_PERFORMANCE_DIMENSIONS.includes(dimension),
    )
  )
    throw new PagePerformanceProblem();
  return PAGE_PERFORMANCE_DIMENSIONS.filter((dimension) => value.includes(dimension));
}

/** A standalone oracle for validated observations from a single trusted scope. */
export function summarizePagePerformance(
  rows: readonly PagePerformanceSample[],
  groupBy: readonly PagePerformanceDimension[],
): readonly PagePerformanceDistribution[] {
  const dimensions = parsePagePerformanceGroupBy(groupBy);
  const latest = new Map<string, PagePerformanceSample>();
  const revisions = new Map<string, string>();
  for (const row of rows) {
    const { pageInstance, metricId, name, navigationType, startedAt, observedAt, revision, value } =
      row;
    parsePagePerformanceObservation({
      pageInstance,
      metricId,
      name,
      navigationType,
      startedAt,
      observedAt,
      revision,
      value,
    });
    const identity = JSON.stringify([pageInstance, metricId]);
    const revisionIdentity = JSON.stringify([identity, revision]);
    const fingerprint = JSON.stringify([
      name,
      navigationType,
      startedAt,
      observedAt,
      value,
      row.pageTemplate,
      row.device,
      row.deployRef,
      row.libraryVersion,
      row.samplingPolicy,
    ]);
    const previousRevision = revisions.get(revisionIdentity);
    if (previousRevision !== undefined && previousRevision !== fingerprint)
      throw new PagePerformanceProblem();
    revisions.set(revisionIdentity, fingerprint);
    if ((latest.get(identity)?.revision ?? 0) < revision) latest.set(identity, row);
  }

  const groups = new Map<string, { sample: PagePerformanceSample; values: number[] }>();
  for (const sample of latest.values()) {
    const key = JSON.stringify([
      sample.name,
      sample.navigationType === "soft-navigation",
      sample.libraryVersion,
      sample.samplingPolicy,
      ...dimensions.map((dimension) => sample[dimension]),
    ]);
    const current = groups.get(key);
    if (current) current.values.push(sample.value);
    else groups.set(key, { sample, values: [sample.value] });
  }
  return [...groups.values()].map(({ sample, values }) => {
    values.sort((a, b) => a - b);
    const percentile = (p: number): number => {
      const index = (values.length - 1) * p;
      const lower = values[Math.floor(index)];
      return lower + (values[Math.ceil(index)] - lower) * (index - Math.floor(index));
    };
    return {
      group: Object.fromEntries(dimensions.map((dimension) => [dimension, sample[dimension]])),
      population: sample.navigationType === "soft-navigation" ? "soft-navigation" : "document",
      name: sample.name,
      unit: sample.name === "CLS" ? "score" : "ms",
      samplingPolicy: sample.samplingPolicy,
      libraryVersion: sample.libraryVersion,
      count: values.length,
      min: values[0],
      p50: percentile(0.5),
      p75: percentile(0.75),
      max: values[values.length - 1],
      method: PAGE_PERFORMANCE_P75_METHOD,
    };
  });
}
