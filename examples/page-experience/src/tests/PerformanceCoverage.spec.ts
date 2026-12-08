import { expect, it } from "vitest";
import { createPerformanceCoverage } from "../performanceCoverage";

const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
const reference = Date.parse("2026-03-01T01:00:00.000Z");
const window = (from: number, to: number) => ({
  from: new Date(reference + from * minute).toISOString(),
  to: new Date(reference + to * minute).toISOString(),
});

it("counts newly reported loss by receipt instead of document start or cumulative retries", () => {
  let now = reference - 20 * minute;
  const coverage = createPerformanceCoverage(hour, () => now);
  const original = coverage.record({ dropped: 3, unsupported: ["INP"] }, 0);
  now = reference - 15 * minute;
  const later = coverage.record({ dropped: 5, unsupported: ["INP"] }, original);
  now = reference - minute;
  const delayedRetry = coverage.record({ dropped: 3, unsupported: null }, later);
  now = reference;
  coverage.record({ dropped: 4, unsupported: [] }, delayedRetry);

  expect(coverage.summarize(window(-15, 0), 1)).toEqual({
    source: "observed",
    consentDenied: 1,
    unsupported: ["INP"],
    dropped: 2,
  });
  expect(coverage.summarize(window(-60, 0), 1).dropped).toBe(5);
  expect(coverage.summarize(window(0, 1), 0)).toMatchObject({ dropped: 0, unsupported: [] });
  expect(coverage.summarize(window(1, 15), 0)).toEqual({
    source: "unknown",
    consentDenied: 0,
    unsupported: null,
    dropped: null,
  });
});

it("retains a receipt until the rolling archive period expires", () => {
  let now = reference - 10 * minute;
  const coverage = createPerformanceCoverage(hour, () => now);
  coverage.record({ dropped: 1, unsupported: null }, 0);
  now = reference + 20 * minute;
  coverage.record({ dropped: 0, unsupported: [] }, 0);
  expect(coverage.summarize(window(-40, 20), 0)).toMatchObject({ dropped: 1, unsupported: null });

  now = reference + 51 * minute;
  expect(coverage.summarize(window(-15, 0), 0)).toMatchObject({ dropped: null, unsupported: null });
});
