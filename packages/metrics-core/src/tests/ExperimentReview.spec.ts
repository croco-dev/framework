import { describe, expect, it } from "vitest";

import {
  checkSampleRatioMismatch,
  chiSquarePValue,
  ExperimentInputProblem,
  standardizedMeanDifference,
  summarizeExperiment,
} from "../libs/experiment/ExperimentReview";
import type {
  ExperimentDatasetInput,
  ExperimentReviewInput,
} from "../libs/experiment/ExperimentReview";

function makeDataset(overrides: Partial<ExperimentDatasetInput> = {}): ExperimentDatasetInput {
  const assignments = [];
  for (let i = 0; i < 100; i += 1) {
    assignments.push({
      unitId: `control-${i}`,
      variantId: "control",
      attributes: { tier: "free" },
    });
  }
  for (let i = 0; i < 100; i += 1) {
    assignments.push({
      unitId: `treatment-${i}`,
      variantId: "treatment",
      attributes: { tier: "free" },
    });
  }
  const exposures = [
    ...assignments.slice(0, 80).map((row) => ({
      unitId: row.unitId,
      exposed: true,
      actionObserved: true,
      outcomeObserved: true,
    })),
    ...assignments.slice(100, 160).map((row) => ({
      unitId: row.unitId,
      exposed: true,
      actionObserved: true,
      outcomeObserved: true,
    })),
  ];
  const outcomes = [
    ...assignments.slice(0, 80).map((row, index) => ({
      unitId: row.unitId,
      value: index % 4 === 0 ? 1 : 0,
      complete: true,
    })),
    ...assignments.slice(100, 160).map((row, index) => ({
      unitId: row.unitId,
      value: index % 2 === 0 ? 1 : 0,
      complete: true,
    })),
  ];
  return {
    plan: {
      experimentId: "exp-1",
      revision: "r1",
      primaryMetricId: "signup",
      randomizationUnit: "unit",
      outcomeKind: "binary",
      observedWindow: { from: "2026-09-01T00:00:00.000Z", to: "2026-09-08T00:00:00.000Z" },
      variants: [
        { id: "control", plannedShare: 0.5 },
        { id: "treatment", plannedShare: 0.5 },
      ],
      srmWarningThreshold: 0.001,
      preTreatmentAttributes: ["tier"],
    },
    assignments,
    exposures,
    preTreatmentFacts: {},
    outcomes,
    completeThrough: "2026-09-08T00:00:00.000Z",
    ...overrides,
  };
}

describe("ExperimentReview", () => {
  it.each(["unit", "cluster"] as const)(
    "reports an undefined %s mean without usable outcomes",
    (randomizationUnit) => {
      const dataset = makeDataset();
      const assignments = dataset.assignments
        .filter(({ unitId }) => ["control-0", "control-1", "treatment-0"].includes(unitId))
        .map((row) => ({ ...row, clusterId: row.variantId }));
      const review = summarizeExperiment({
        ...dataset,
        plan: { ...dataset.plan, outcomeKind: "mean", randomizationUnit },
        assignments,
        exposures: assignments.map(({ unitId }) => ({ unitId, exposed: true })),
        outcomes: [
          { unitId: "control-0", value: null, complete: true },
          { unitId: "control-1", value: 4, complete: false },
          { unitId: "treatment-0", value: 0, complete: true },
        ],
        sliceAttribute: "tier",
      });

      expect(review.primary.control).toMatchObject({
        estimate: null,
        availability: "complete",
        funnel: { outcomeObserved: 0 },
      });
      expect(review.conditional.control?.estimate).toBeNull();
      expect(review.slices?.cells["control::free"]?.estimate).toBeNull();
      expect(review.primary.treatment?.estimate).toBe(0);
      expect(review.conditional.treatment?.estimate).toBe(0);
      expect(review.slices?.cells["treatment::free"]?.estimate).toBe(0);
      expect(review.quality.find(({ kind }) => kind === "coverage")?.result).toBe("warning");
    },
  );

  it("keeps primary mean coverage complete when an exposed subgroup and slice have no usable outcomes", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      plan: { ...dataset.plan, outcomeKind: "mean" },
      assignments: [
        { unitId: "control-0", variantId: "control", attributes: { tier: "free" } },
        { unitId: "control-1", variantId: "control", attributes: { tier: "paid" } },
        { unitId: "treatment-0", variantId: "treatment", attributes: { tier: "paid" } },
      ],
      exposures: [{ unitId: "control-1", exposed: true }],
      outcomes: [
        { unitId: "control-0", value: 0, complete: true },
        { unitId: "control-1", value: null, complete: true },
        { unitId: "treatment-0", value: 3, complete: true },
      ],
      sliceAttribute: "tier",
    });

    expect(review.primary.control?.estimate).toBe(0);
    expect(review.conditional.control?.estimate).toBeNull();
    expect(review.slices?.cells["control::free"]?.estimate).toBe(0);
    expect(review.slices?.cells["control::paid"]?.estimate).toBeNull();
    expect(review.quality.find(({ kind }) => kind === "coverage")?.result).toBe("pass_signal");
  });

  it("keeps the randomized denominator while exposure is partial", () => {
    const review = summarizeExperiment(makeDataset());
    expect(review.primary.control?.n).toBe(100);
    expect(review.primary.treatment?.n).toBe(100);
    expect(review.funnel.control).toMatchObject({ assigned: 100, exposed: 80 });
    expect(review.funnel.treatment).toMatchObject({ assigned: 100, exposed: 60 });
    expect(review.quality.some((check) => check.kind === "denominator")).toBe(true);
  });

  it("warns on a skewed 90:10 split and skips SRM below expected counts", () => {
    const skewed = checkSampleRatioMismatch(makeDataset().plan, { control: 180, treatment: 20 });
    expect(skewed.status).toBe("warning");
    expect(skewed.detail?.degreesOfFreedom).toBe(1);
    expect(skewed.detail?.pValue).toBeLessThan(0.001);

    const small = checkSampleRatioMismatch(makeDataset().plan, { control: 7, treatment: 1 });
    expect(small.status).toBe("not_assessed");
    expect(small.detail).toBeUndefined();
  });

  it("matches the chi-square golden fixture", () => {
    // Textbook boundaries: chi2 = 3.841 (df=1) -> p = 0.05; chi2 = 6.635 (df=1) -> p = 0.01.
    expect(chiSquarePValue(3.841458820694124, 1)).toBeCloseTo(0.05, 4);
    expect(chiSquarePValue(6.634896601725987, 1)).toBeCloseTo(0.01, 4);
    // 90:10 against 50:50 over n=200 (chi2 = 128) underflows double precision: report as ~0.
    expect(chiSquarePValue(128, 1)).toBeLessThan(1e-12);
    // Balanced 100:100 against 50:50: chi2 = 0, p = 1.
    expect(chiSquarePValue(0, 1)).toBe(1);
  });

  it.each([1000, 0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects an unplanned assignment count of %s",
    (unplanned) => {
      expect(() =>
        checkSampleRatioMismatch(makeDataset().plan, { control: 100, treatment: 100, unplanned }),
      ).toThrow(ExperimentInputProblem);
    },
  );

  it("requires an own count for every planned variant", () => {
    const plan = makeDataset().plan;
    expect(() => checkSampleRatioMismatch(plan, { control: 100 })).toThrow(ExperimentInputProblem);
    const inheritedCounts: Record<string, number> = { control: 100 };
    Object.setPrototypeOf(inheritedCounts, { treatment: 100 });
    expect(() => checkSampleRatioMismatch(plan, inheritedCounts)).toThrow(ExperimentInputProblem);
    expect(() => checkSampleRatioMismatch(plan, { control: 100, replacement: 100 })).toThrow(
      ExperimentInputProblem,
    );
  });

  it.each(["unplanned", Symbol("unplanned")])(
    "rejects an extra non-enumerable own key %s",
    (key) => {
      const counts = { control: 100, treatment: 100 };
      Object.defineProperty(counts, key, { value: 1000 });
      expect(() => checkSampleRatioMismatch(makeDataset().plan, counts)).toThrow(
        ExperimentInputProblem,
      );
    },
  );

  it("rejects an unplanned key that replaces a non-enumerable planned key in enumeration", () => {
    const counts = { control: 100, unplanned: 1000 };
    Object.defineProperty(counts, "treatment", { value: 100 });
    expect(() => checkSampleRatioMismatch(makeDataset().plan, counts)).toThrow(
      ExperimentInputProblem,
    );
  });

  it("preserves non-enumerable planned own counts in the SRM result", () => {
    const counts = { control: 100 };
    Object.defineProperty(counts, "treatment", { value: 100 });
    expect(checkSampleRatioMismatch(makeDataset().plan, counts)).toMatchObject({
      status: "pass_signal",
      detail: {
        actualCounts: { control: 100, treatment: 100 },
        expectedCounts: { control: 100, treatment: 100 },
        chiSquare: 0,
        pValue: 1,
      },
    });
  });

  it("preserves balanced allocations for equal and unequal planned shares", () => {
    const plan = makeDataset().plan;
    const balanced = checkSampleRatioMismatch(plan, { control: 100, treatment: 100 });
    expect(balanced).toMatchObject({
      status: "pass_signal",
      detail: { expectedCounts: { control: 100, treatment: 100 }, chiSquare: 0, pValue: 1 },
    });
    const unequal = checkSampleRatioMismatch(
      {
        ...plan,
        variants: [
          { id: "control", plannedShare: 0.9 },
          { id: "treatment", plannedShare: 0.1 },
        ],
      },
      { treatment: 20, control: 180 },
    );
    expect(unequal).toMatchObject({
      status: "pass_signal",
      detail: { expectedCounts: { control: 180, treatment: 20 }, chiSquare: 0, pValue: 1 },
    });
  });

  it("rejects binary outcomes outside {0, 1, null}", () => {
    const dataset = makeDataset();
    expect(() =>
      summarizeExperiment({
        ...dataset,
        outcomes: [{ unitId: "control-0", value: 0.5, complete: true }],
      }),
    ).toThrow("Binary outcomes must be 0, 1, or null");
  });

  it("counts clusters, not members, under cluster randomization", () => {
    const input = makeDataset({
      plan: {
        ...makeDataset().plan,
        randomizationUnit: "cluster",
      },
      assignments: [
        { unitId: "c0-u0", variantId: "control", clusterId: "c0", attributes: { tier: "free" } },
        { unitId: "c0-u1", variantId: "control", clusterId: "c0", attributes: { tier: "free" } },
        { unitId: "c1-u0", variantId: "control", clusterId: "c1", attributes: { tier: "free" } },
        { unitId: "t0-u0", variantId: "treatment", clusterId: "t0", attributes: { tier: "free" } },
        { unitId: "t0-u1", variantId: "treatment", clusterId: "t0", attributes: { tier: "free" } },
        { unitId: "t1-u0", variantId: "treatment", clusterId: "t1", attributes: { tier: "free" } },
      ],
      exposures: [],
      outcomes: [
        { unitId: "c0-u0", value: 1, complete: true },
        { unitId: "c0-u1", value: 1, complete: true },
        { unitId: "c1-u0", value: 0, complete: true },
        { unitId: "t0-u0", value: 1, complete: true },
        { unitId: "t0-u1", value: 0, complete: true },
        { unitId: "t1-u0", value: 0, complete: true },
      ],
    });
    const review = summarizeExperiment({ ...input, sliceAttribute: "tier" });
    expect(review.primary.control?.n).toBe(2);
    expect(review.primary.treatment?.n).toBe(2);
    // Control cluster means: [1, 0] -> 0.5; treatment means: [0.5, 0] -> 0.25.
    expect(review.primary.control?.estimate).toBeCloseTo(0.5, 10);
    expect(review.primary.treatment?.estimate).toBeCloseTo(0.25, 10);
    expect(review.primary.control?.funnel.assigned).toBe(3);
    expect(review.slices?.cells["control::free"]).toMatchObject({
      assigned: 3,
      n: 2,
      estimate: 0.5,
    });
    expect(review.slices?.cells["treatment::free"]).toMatchObject({
      assigned: 3,
      n: 2,
      estimate: 0.25,
    });
    expect(review.srm.status).toBe("not_assessed");
  });

  it("uses only matching members of each cluster in a slice, including the missing bucket", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      plan: { ...dataset.plan, randomizationUnit: "cluster", outcomeKind: "mean" },
      assignments: [
        { unitId: "c0-free", variantId: "control", clusterId: "c0", attributes: { tier: "free" } },
        { unitId: "c0-missing", variantId: "control", clusterId: "c0", attributes: {} },
        { unitId: "c0-null", variantId: "control", clusterId: "c0", attributes: { tier: null } },
        { unitId: "c1-empty", variantId: "control", clusterId: "c1", attributes: { tier: "" } },
        { unitId: "c2-missing", variantId: "control", clusterId: "c2", attributes: {} },
      ],
      exposures: [],
      outcomes: [
        { unitId: "c0-free", value: 20, complete: true },
        { unitId: "c0-missing", value: 2, complete: true },
        { unitId: "c0-null", value: 6, complete: true },
        { unitId: "c1-empty", value: 12, complete: true },
        { unitId: "c2-missing", value: null, complete: true },
      ],
      sliceAttribute: "tier",
    });

    expect(review.slices?.cells["control::free"]).toMatchObject({
      assigned: 1,
      n: 1,
      estimate: 20,
    });
    expect(review.slices?.cells["control::__missing__"]).toMatchObject({
      assigned: 4,
      n: 3,
      estimate: 8,
    });
  });

  it.each([false, true])("rejects cross-variant clusters with reversed order %s", (reverse) => {
    const dataset = makeDataset();
    const assignments = dataset.assignments.map((row, index) => ({
      ...row,
      clusterId: `cluster-${index % 10}`,
    }));
    if (reverse) assignments.reverse();

    expect(() =>
      summarizeExperiment({
        ...dataset,
        plan: { ...dataset.plan, randomizationUnit: "cluster" },
        assignments,
      }),
    ).toThrow(ExperimentInputProblem);
  });

  it("preserves balanced SRM and estimates for valid repeated cluster members", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      plan: { ...dataset.plan, randomizationUnit: "cluster" },
      assignments: dataset.assignments.map((row, index) => ({
        ...row,
        clusterId: `${row.variantId}-${Math.floor((index % 100) / 10)}`,
      })),
    });

    expect(review.primary.control?.n).toBe(10);
    expect(review.primary.treatment?.n).toBe(10);
    expect(review.primary.control?.estimate).toBeCloseTo(0.2, 10);
    expect(review.primary.treatment?.estimate).toBeCloseTo(0.3, 10);
    expect(review.srm.status).toBe("pass_signal");
    expect(review.srm.detail?.actualCounts).toEqual({ control: 10, treatment: 10 });
    expect(review.srm.detail?.pValue).toBe(1);
  });

  it("does not constrain shared cluster metadata under unit randomization", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      assignments: dataset.assignments.map((row) => ({ ...row, clusterId: "shared" })),
    });

    expect(review.primary.control?.n).toBe(100);
    expect(review.primary.treatment?.n).toBe(100);
    expect(review.primary.control?.estimate).toBeCloseTo(0.2, 10);
    expect(review.primary.treatment?.estimate).toBeCloseTo(0.3, 10);
    expect(review.srm.status).toBe("pass_signal");
  });

  it("reports exposed-only conditional aggregates apart from the randomized denominator", () => {
    const review = summarizeExperiment(makeDataset());
    expect(review.primary.control?.n).toBe(100);
    expect(review.conditional.control?.nExposed).toBe(80);
    expect(review.conditional.treatment?.nExposed).toBe(60);
    // Control exposed values: 20/80 = 0.25; treatment exposed values: 30/60 = 0.5.
    expect(review.conditional.control?.estimate).toBeCloseTo(0.25, 10);
    expect(review.conditional.treatment?.estimate).toBeCloseTo(0.5, 10);
    // Complete binary coverage imputes the 20/40 missing rows as 0 over the
    // randomized denominator: control 20/100 = 0.2, treatment 30/100 = 0.3.
    expect(review.primary.control?.estimate).toBeCloseTo(0.2, 10);
    expect(review.primary.treatment?.estimate).toBeCloseTo(0.3, 10);
    expect(review.primary.control?.funnel.outcomeObserved).toBe(80);
  });

  it("rejects a post-treatment slice attribute", () => {
    const dataset = makeDataset() as ExperimentReviewInput;
    expect(() => summarizeExperiment({ ...dataset, sliceAttribute: "clicked_after" })).toThrow(
      ExperimentInputProblem,
    );
  });

  it("slices by a pre-treatment attribute with randomized-denominator semantics", () => {
    const dataset = makeDataset() as ExperimentReviewInput;
    const review = summarizeExperiment({ ...dataset, sliceAttribute: "tier" });
    expect(review.slices?.attribute).toBe("tier");
    const cell = review.slices?.cells["treatment::free"];
    expect(cell?.assigned).toBe(100);
    expect(cell?.n).toBe(100);
    expect(cell?.estimate).toBeCloseTo(0.3, 10);
  });

  it("preserves slice groups with colliding delimiters and display labels", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      plan: {
        ...dataset.plan,
        variants: [
          { id: "A", plannedShare: 0.5 },
          { id: "A::x", plannedShare: 0.5 },
        ],
      },
      assignments: [
        { unitId: "delimited-value", variantId: "A", attributes: { tier: "x::y" } },
        { unitId: "delimited-variant", variantId: "A::x", attributes: { tier: "y" } },
        { unitId: "number", variantId: "A", attributes: { tier: 1 } },
        { unitId: "another-number", variantId: "A", attributes: { tier: 1 } },
        { unitId: "numeric-string", variantId: "A", attributes: { tier: "1" } },
        { unitId: "boolean", variantId: "A", attributes: { tier: true } },
        { unitId: "boolean-string", variantId: "A", attributes: { tier: "true" } },
        { unitId: "missing", variantId: "A", attributes: {} },
        { unitId: "null", variantId: "A", attributes: { tier: null } },
        { unitId: "empty", variantId: "A", attributes: { tier: "" } },
        { unitId: "literal-sentinel", variantId: "A", attributes: { tier: "__missing__" } },
      ],
      exposures: [],
      outcomes: [
        { unitId: "delimited-value", value: 1, complete: true },
        { unitId: "number", value: 1, complete: true },
        { unitId: "boolean", value: 1, complete: true },
        { unitId: "literal-sentinel", value: 1, complete: true },
      ],
      sliceAttribute: "tier",
    });

    const cells = Object.values(review.slices?.cells ?? {});
    expect(cells).toHaveLength(8);
    expect(cells.reduce((total, cell) => total + cell.assigned, 0)).toBe(11);
    expect(
      cells.map(({ variantId, attributeValue, assigned, estimate }) => [
        variantId,
        attributeValue,
        assigned,
        estimate,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["A", "x::y", 1, 1],
        ["A::x", "y", 1, 0],
        ["A", "1", 2, 0.5],
        ["A", "1", 1, 0],
        ["A", "true", 1, 1],
        ["A", "true", 1, 0],
        ["A", "__missing__", 3, 0],
        ["A", "__missing__", 1, 1],
      ]),
    );
  });

  it("returns smd 0 with a distinguishing reason when the pooled SD is 0", () => {
    const result = standardizedMeanDifference([0.1, 0.1, 0.1], [0.1, 0.1]);
    expect(result.smd).toBe(0);
    expect(result.pooledSd).toBe(0);
    expect(result.reason).toContain("identical constants");
  });

  it("reports an undefined SMD when groups have different constant values", () => {
    expect(() => standardizedMeanDifference([-100, -100], [100, 100])).toThrow(
      ExperimentInputProblem,
    );
  });

  it("requires positive pooled degrees of freedom even when both values are equal", () => {
    expect(() => standardizedMeanDifference([1], [1])).toThrow(ExperimentInputProblem);
  });

  it("computes the textbook pooled-SD smd", () => {
    // control [0, 2] mean 1, treatment [1, 3] mean 2; sample variance 2 each,
    // pooled SD sqrt(2) -> smd 1/sqrt(2).
    const result = standardizedMeanDifference([0, 2], [1, 3]);
    expect(result.pooledSd).toBeCloseTo(Math.SQRT2, 10);
    expect(result.smd).toBeCloseTo(1 / Math.SQRT2, 10);
  });

  it("emits descriptive balance checks without judging a threshold", () => {
    const base = makeDataset();
    const review = summarizeExperiment({
      ...base,
      plan: { ...base.plan, preTreatmentAttributes: ["age"] },
      assignments: [
        ...base.assignments.slice(0, 100).map((row, index) => ({
          ...row,
          attributes: { age: 20 + (index % 10) },
        })),
        ...base.assignments.slice(100).map((row, index) => ({
          ...row,
          attributes: { age: 21 + (index % 10) },
        })),
      ],
    });
    const balance = review.quality.filter((check) => check.kind === "balance:age");
    expect(balance).toHaveLength(1);
    expect(balance[0]?.result).toBe("not_assessed");
    expect(balance[0]?.evidence ?? "").toContain("SMD=");
  });

  it.each([
    { control: [-100, -100], treatment: [100, 100], reason: "different constant values" },
    { control: [1], treatment: [1], reason: "at least three observations" },
  ])("explains an unavailable balance SMD for $reason", ({ control, treatment, reason }) => {
    const base = makeDataset();
    const assignments = base.assignments.map((row, index) => ({
      ...row,
      attributes: {
        score: (row.variantId === "control" ? control[index] : treatment[index - 100]) ?? null,
      },
    }));
    const review = summarizeExperiment({
      ...base,
      plan: { ...base.plan, preTreatmentAttributes: ["score"] },
      assignments,
    });
    const balance = review.quality.find((check) => check.kind === "balance:score");
    expect(balance?.result).toBe("not_assessed");
    expect(balance?.evidence).toContain(reason);
    expect(balance?.evidence).toContain(
      `control n=${control.length}, treatment n=${treatment.length}`,
    );
    expect(balance?.evidence).not.toContain("SMD=");
  });

  it("warns on cross-variant treatment receipts", () => {
    const dataset = makeDataset();
    const review = summarizeExperiment({
      ...dataset,
      treatmentReceived: [
        { unitId: "control-0", variantId: "treatment" },
        { unitId: "control-1", variantId: "control" },
      ],
    });
    const leakage = review.quality.find((check) => check.kind === "leakage");
    expect(leakage?.result).toBe("warning");
    expect(leakage?.evidence ?? "").toContain("1 of 2");
  });

  it("marks leakage not_assessed when no receipt logs exist", () => {
    const review = summarizeExperiment(makeDataset());
    const leakage = review.quality.find((check) => check.kind === "leakage");
    expect(leakage?.result).toBe("not_assessed");
    expect(leakage?.limitations ?? "").toContain("로그 부재");
  });

  it("zero-imputes complete binary nulls but skips them under partial coverage", () => {
    const missing = (id: string) => ({ unitId: id, value: null as number | null, complete: true });
    const small = (coverage: "complete" | "partial"): ExperimentDatasetInput => ({
      plan: {
        experimentId: "exp-null",
        revision: "r1",
        primaryMetricId: "signup",
        randomizationUnit: "unit",
        outcomeKind: "binary",
        observedWindow: { from: "2026-09-01T00:00:00.000Z", to: "2026-09-08T00:00:00.000Z" },
        variants: [
          { id: "control", plannedShare: 0.5 },
          { id: "treatment", plannedShare: 0.5 },
        ],
        srmWarningThreshold: 0.001,
        preTreatmentAttributes: [],
      },
      assignments: [
        { unitId: "c0", variantId: "control", attributes: {} },
        { unitId: "t0", variantId: "treatment", attributes: {} },
      ],
      exposures: [],
      preTreatmentFacts: {},
      outcomes: [missing("c0"), missing("t0")],
      completeThrough: "2026-09-08T00:00:00.000Z",
      ...(coverage === "partial" ? { factsAvailableThrough: "2026-09-04T00:00:00.000Z" } : {}),
    });
    const complete = summarizeExperiment(small("complete"));
    expect(complete.primary.control?.n).toBe(1);
    expect(complete.primary.control?.estimate).toBe(0);
    expect(complete.primary.control?.funnel.outcomeObserved).toBe(1);
    expect(complete.quality.find((check) => check.kind === "coverage")?.result).toBe("pass_signal");

    const partial = summarizeExperiment(small("partial"));
    expect(partial.primary.control?.estimate).toBe(0);
    expect(partial.primary.control?.funnel.outcomeObserved).toBe(0);
    expect(partial.quality.find((check) => check.kind === "coverage")?.result).toBe("warning");
  });

  it("preserves provider results without reinterpretation and surfaces provider errors", () => {
    const dataset = makeDataset();
    const withProvider = summarizeExperiment({
      ...dataset,
      plan: { ...dataset.plan, method: "provider-cuped" },
      providerResults: {
        control: {
          estimate: 0.3,
          n: 100,
          method: "provider-cuped",
          interval: { lower: 0.2, upper: 0.4 },
        },
        treatment: { estimate: 0.4, n: 100, method: "provider-cuped" },
      },
    });
    expect(withProvider.provider?.results?.control?.estimate).toBe(0.3);
    expect(withProvider.provider?.results?.control?.methodId).toBe("provider-cuped");
    expect(withProvider.provider?.results?.control?.interval).toMatchObject({
      lower: 0.2,
      upper: 0.4,
    });
    const method = withProvider.quality.find((check) => check.kind === "method");
    expect(method?.result).toBe("not_assessed");
    expect(withProvider.primary.control?.method).toBe("local-binary-rate");

    const withError = summarizeExperiment({ ...dataset, providerError: "PROVIDER_TIMEOUT" });
    expect(withError.provider?.error).toBe("PROVIDER_TIMEOUT");
    const providerCheck = withError.quality.find((check) => check.kind === "provider");
    expect(providerCheck?.result).toBe("not_assessed");
    expect(providerCheck?.evidence ?? "").toContain("PROVIDER_TIMEOUT");
  });
});
