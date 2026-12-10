import { PAGE_PERFORMANCE_P75_METHOD } from "@croco/metrics-core";
import { MetricReadService, registerPagePerformanceQuery } from "@croco/metrics-core/runtime";
import { WarehouseContractError } from "@croco/warehouse-core";
import { expect, it } from "vitest";
import { performanceRequestFailure } from "../performanceRequestFailure";

it.each(["WAREHOUSE_READ_LIMIT", "WAREHOUSE_READ_BYTES"])(
  "maps the %s budget failure to HTTP 413 for reports",
  (code) => {
    const error = new WarehouseContractError(code, "private path");
    expect(performanceRequestFailure("report", error)).toEqual({ code, status: 413 });
    expect(performanceRequestFailure("ingest", error)).toEqual({ code, status: 503 });
  },
);

it("maps the metric service's budget error when missing metrics exceed the row limit", async () => {
  const sourceRef = "browser-vitals";
  const limits = {
    maxWindowMs: 60_000,
    maxRows: 1,
    maxBytes: 16_384,
    maxCost: 50,
    maxTimeMs: 1_000,
    maxConcurrency: 1,
  };
  const { definition, query } = await registerPagePerformanceQuery({
    sourceRef,
    limits,
    async load({ snapshotId }) {
      return {
        snapshotId,
        sourceRevision: "1",
        quality: {
          temporalCompleteness: "complete",
          freshness: "fresh",
          populationCoverage: "partial",
          validity: "valid",
          exactness: "exact",
          reproducibility: "reproducible",
        },
        data: [
          {
            group: {},
            population: "document",
            name: "LCP",
            unit: "ms",
            samplingPolicy: "consented",
            libraryVersion: "6.2.3",
            count: 1,
            min: 100,
            p50: 100,
            p75: 100,
            max: 100,
            method: PAGE_PERFORMANCE_P75_METHOD,
          },
        ],
      };
    },
  });
  const service = new MetricReadService([definition], [query], {
    currentContext: () => ({
      principal: { app: "fixture", environment: "local", tenant: "example", subject: "operator" },
      allowedFields: definition.requiredFields,
      allowRaw: false,
      budget: limits,
      sourceRevisions: [{ sourceRef, revision: "1" }],
      snapshotRefs: ["snapshot-1"],
    }),
    authorize: async () => ({ permissionEpoch: "1", privacyEpoch: "1" }),
  });
  const result = service.runRegisteredQuery(query.id, [], {
    from: "2026-03-01T01:00:00.000Z",
    to: "2026-03-01T01:01:00.000Z",
  });
  const code = "metrics-core/result-budget-exceeded";
  await expect(result).rejects.toMatchObject({ code });
  await expect(
    result.catch((error: unknown) => performanceRequestFailure("report", error)),
  ).resolves.toEqual({ code, status: 413 });
});

it("maps connection failures to HTTP 503 and omits private messages", () => {
  const code = "ECONNREFUSED";
  const error = Object.assign(new Error("private connection string"), { code });
  expect(performanceRequestFailure("report", error)).toEqual({ code, status: 503 });
  expect(performanceRequestFailure("report", new Error("private query body"))).toEqual({
    code: "unexpected",
    status: 503,
  });
});
