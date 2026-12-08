import { describe, expect, it } from "vitest";
import { Problem } from "@croco/problems-core";
import type { PagePerformanceReport } from "../index";
import { summarizePagePerformance } from "../index";
import { MetricReadService } from "../libs/read/MetricReadService";
import {
  PAGE_PERFORMANCE_QUERY_FIELDS,
  registerPagePerformanceQuery,
} from "../libs/PagePerformanceSource";
import type { PagePerformanceSample } from "../index";

const startedAt = "2026-03-01T10:00:00.000Z";
const sample = (
  pageInstance: string,
  value: number,
  revision = 1,
  device = "mobile",
): PagePerformanceSample => ({
  pageInstance,
  value,
  revision,
  device,
  metricId: "lcp",
  name: "LCP",
  navigationType: "navigate",
  startedAt,
  observedAt: startedAt,
  pageTemplate: "landing",
  deployRef: "release-2",
  libraryVersion: "6.2.3",
  samplingPolicy: "consented",
});

describe("summarizePagePerformance", () => {
  it("uses the newest revision despite duplicates or out-of-order delivery", () => {
    const newest = sample("page", 10, 3);
    expect(
      summarizePagePerformance([newest, sample("page", 40, 1), sample("page", 2, 2), newest], []),
    ).toMatchObject([{ count: 1, min: 10, p75: 10, method: "linear-interpolation-v1" }]);
    expect(() => summarizePagePerformance([newest, sample("page", 9, 3)], [])).toThrow(
      "Invalid page performance observation or query",
    );
  });

  it("computes pooled p75 over the raw population and preserves observed zero", () => {
    const rows = [0, 4, 30, 40, 100, 120].map((value, index) =>
      sample(`page-${index}`, value, 1, index < 2 ? "mobile" : "desktop"),
    );
    expect(summarizePagePerformance(rows, [])).toMatchObject([
      { count: 6, min: 0, p50: 35, p75: 85, max: 120 },
    ]);
    expect(summarizePagePerformance(rows, ["device"])).toMatchObject([
      { group: { device: "mobile" }, count: 2, p75: 3 },
      { group: { device: "desktop" }, count: 4, p75: 105 },
    ]);
    expect(summarizePagePerformance([], [])).toEqual([]);
  });
});

it("returns partial browser coverage through the registered read service", async () => {
  const sourceRef = "browser-vitals";
  const limits = {
    maxWindowMs: 86_400_000,
    maxRows: 30,
    maxBytes: 10000,
    maxTimeMs: 3000,
    maxConcurrency: 1,
    maxCost: 10,
  };
  let exactness: "exact" | "approximate" = "exact";
  let invalidMetric = false;
  let snapshotId = "snapshot-1";
  let sourceRevision = "1";
  let mutateContext = false;
  let authorizedSnapshots = ["snapshot-1"];
  const registration = await registerPagePerformanceQuery({
    sourceRef,
    limits,
    async load({ context }) {
      const providerSource = context.sourceRevisions[0];
      if (mutateContext && providerSource)
        Object.assign(providerSource, { revision: "provider-mutated-context" });
      const distributions = summarizePagePerformance(
        [
          sample("a", 1000),
          { ...sample("b", 120, 1, "desktop"), name: "INP", metricId: "inp" },
          { ...sample("a:soft:1", 450), navigationType: "soft-navigation" },
        ],
        ["device"],
      );
      return {
        data: invalidMetric
          ? distributions.map((row) =>
              row.population === "soft-navigation" ? { ...row, name: "TTFB" } : row,
            )
          : distributions,
        coverage: { source: "blocked", consentDenied: 1, unsupported: ["CLS"], dropped: 2 },
        snapshotId,
        sourceRevision,
        quality: {
          temporalCompleteness: "complete",
          populationCoverage: "complete",
          freshness: "fresh",
          validity: "valid",
          exactness,
          reproducibility: "reproducible",
        },
      };
    },
  });
  const service = new MetricReadService([registration.definition], [registration.query], {
    currentContext: () => ({
      principal: { app: "shop", environment: "test", tenant: "tenant", subject: "operator" },
      allowedFields: PAGE_PERFORMANCE_QUERY_FIELDS,
      allowRaw: false,
      budget: limits,
      sourceRevisions: [{ sourceRef, revision: "1" }],
      snapshotRefs: authorizedSnapshots,
    }),
    authorize: async () => ({ permissionEpoch: "0", privacyEpoch: "0" }),
  });
  const read = () =>
    service.runRegisteredQuery(registration.query.id, ["device"], {
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-02T00:00:00.000Z",
    });
  const result = await read();
  expect(result).toMatchObject({
    status: "partial",
    result: {
      data: {
        availability: "exact",
        distributions: [
          { name: "LCP", p75: 1000 },
          { name: "INP", p75: 120 },
          { name: "LCP", p75: 450, population: "soft-navigation" },
        ],
        coverage: { source: "blocked", consentDenied: 1, unsupported: ["CLS"], dropped: 2 },
        missing: expect.arrayContaining([
          expect.objectContaining({
            name: "INP",
            group: { device: "mobile" },
            count: 0,
            p75: null,
            reason: "no-observed-samples",
          }),
        ]),
      },
      quality: { exactness: "exact", populationCoverage: "partial" },
      diagnostics: ["browser-observed-population-only"],
    },
  });
  const missing =
    result.status === "partial" ? (result.result?.data as PagePerformanceReport).missing : [];
  expect(
    missing.filter((row) => row.population === "soft-navigation").map((row) => row.name),
  ).toEqual(["CLS", "FCP", "INP"]);
  exactness = "approximate";
  expect(await read()).toMatchObject({
    status: "partial",
    result: {
      data: { availability: "exact-method-unavailable", distributions: [], missing: [] },
      quality: { exactness: "approximate" },
    },
  });
  exactness = "exact";
  invalidMetric = true;
  await expect(read()).rejects.toMatchObject({ code: "metrics/page-performance/source-mismatch" });

  invalidMetric = false;
  snapshotId = "provider-selected-snapshot";
  const mismatch: unknown = await read().catch((error: unknown) => error);
  const details = mismatch instanceof Problem ? mismatch.toJSON() : undefined;
  expect(details).toEqual({
    type: "about:blank",
    title: "Internal Server Error",
    status: 500,
    code: "metrics/page-performance/source-mismatch",
    detail: "Page performance data does not match the authorized source contract",
  });
  snapshotId = "snapshot-1";
  mutateContext = true;
  await expect(read()).resolves.toMatchObject({
    status: "partial",
    result: {
      sourceRevisions: [{ sourceRef, revision: "1" }],
      snapshotRefs: ["snapshot-1"],
    },
  });
  sourceRevision = "provider-selected-revision";
  await expect(read()).rejects.toMatchObject({ code: "metrics/page-performance/source-mismatch" });

  authorizedSnapshots = [];
  await expect(read()).rejects.toMatchObject({
    code: "metrics-core/invalid-read-context",
    status: 422,
  });
});
