import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement as h } from "react";

import { ExperimentReviewConsole } from "../libs/ExperimentReviewConsole";
import type { ExperimentReviewSnapshot, ExperimentReviewSource } from "@croco/admin-core";
import { loadExperimentReviewConsole } from "@croco/admin-core";
import type { ExperimentDatasetInput } from "@croco/metrics-core";

function makeDataset(): ExperimentDatasetInput {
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
  };
}

async function readySnapshot(
  dataset = makeDataset(),
  sliceAttribute?: string,
): Promise<ExperimentReviewSnapshot> {
  const source: ExperimentReviewSource = {
    requiredPermissions: ["experiments:read"],
    load: async () => ({
      kind: "ready",
      dataset,
      ...(sliceAttribute === undefined ? {} : { sliceAttribute }),
      generatedAt: new Date("2026-09-08T00:00:00.000Z"),
    }),
  };
  const state = await loadExperimentReviewConsole({
    source,
    appId: "shop",
    environment: "production",
    tenantId: "tenant-a",
    grantedPermissions: ["experiments:read", "experiments:report"],
  });
  if (state.kind !== "ready") throw new Error(`expected ready, got ${state.kind}`);
  return state.snapshot;
}

describe("ExperimentReviewConsole", () => {
  it("retains slice rows across reordering with current and keyless snapshots", async () => {
    const base = makeDataset();
    const dataset: ExperimentDatasetInput = {
      ...base,
      plan: {
        ...base.plan,
        variants: [
          { id: "A", plannedShare: 0.5 },
          { id: "A::x", plannedShare: 0.5 },
        ],
      },
      assignments: [
        { unitId: "delimited-value", variantId: "A", attributes: { tier: "x::y" } },
        { unitId: "delimited-variant", variantId: "A::x", attributes: { tier: "y" } },
        { unitId: "number", variantId: "A", attributes: { tier: 1 } },
        { unitId: "numeric-string", variantId: "A", attributes: { tier: "1" } },
      ],
      exposures: [],
      outcomes: [{ unitId: "number", value: 1, complete: true }],
    };
    const snapshot = await readySnapshot(dataset, "tier");
    const reorderedSnapshot = await readySnapshot(
      {
        ...dataset,
        plan: { ...dataset.plan, variants: dataset.plan.variants.toReversed() },
        assignments: dataset.assignments.toReversed(),
      },
      "tier",
    );
    const delimitedValueRow = "A · x::y · assigned 1 · n=1 · estimate 0";
    const delimitedVariantRow = "A::x · y · assigned 1 · n=1 · estimate 0";
    const legacySnapshot: ExperimentReviewSnapshot = {
      ...snapshot,
      slices: {
        attribute: "tier",
        cells: [
          {
            variantId: "A",
            attribute: "tier",
            attributeValue: "x::y",
            assigned: 1,
            n: 1,
            estimate: 0,
          },
          {
            variantId: "A::x",
            attribute: "tier",
            attributeValue: "y",
            assigned: 1,
            n: 1,
            estimate: 0,
          },
        ],
      },
    };
    const runner = fileURLToPath(new URL("./experimentReviewConsoleBrowser.cjs", import.meta.url));
    execFileSync(process.execPath, [runner], {
      input: JSON.stringify([
        {
          snapshot,
          reorderedSnapshot,
          rows: [
            delimitedValueRow,
            "A · 1 · assigned 1 · n=1 · estimate 1",
            "A · 1 · assigned 1 · n=1 · estimate 0",
            delimitedVariantRow,
          ],
        },
        { snapshot: legacySnapshot, rows: [delimitedValueRow, delimitedVariantRow] },
      ]),
      timeout: 30000,
    });
  }, 35000);

  it("displays undefined means separately from observed zeros", async () => {
    const dataset = makeDataset();
    const snapshot = await readySnapshot(
      {
        ...dataset,
        plan: { ...dataset.plan, outcomeKind: "mean" },
        outcomes: [
          { unitId: "control-0", value: null, complete: true },
          { unitId: "treatment-0", value: 0, complete: true },
        ],
      },
      "tier",
    );
    const markup = renderToStaticMarkup(
      h(ExperimentReviewConsole, {
        state: { kind: "ready", snapshot, grantedPermissions: ["experiments:read"], actions: [] },
      }),
    );

    expect(snapshot.variants.map(({ estimate }) => estimate)).toEqual([null, 0]);
    expect(snapshot.conditional.map(({ estimate }) => estimate)).toEqual([null, 0]);
    expect(snapshot.slices?.cells.map(({ estimate }) => estimate)).toEqual([null, 0]);
    expect(markup).toContain("control · n=100 · estimate unavailable");
    expect(markup).toContain("treatment · n=100 · estimate 0");
    expect(markup).toContain("control · exposed 80 · nExposed 80 · estimate unavailable");
    expect(markup).toContain("treatment · exposed 60 · nExposed 60 · estimate 0");
    expect(markup).toContain("control · free · assigned 100 · n=100 · estimate unavailable");
    expect(markup).toContain("treatment · free · assigned 100 · n=100 · estimate 0");
  });

  it("shows why SMD is unavailable when groups have different constant values", async () => {
    const dataset = makeDataset();
    const snapshot = await readySnapshot({
      ...dataset,
      plan: { ...dataset.plan, preTreatmentAttributes: ["score"] },
      assignments: dataset.assignments.map((row) => ({
        ...row,
        attributes: { score: row.variantId === "control" ? -100 : 100 },
      })),
    });
    const markup = renderToStaticMarkup(
      h(ExperimentReviewConsole, {
        state: { kind: "ready", snapshot, grantedPermissions: ["experiments:read"], actions: [] },
      }),
    );

    expect(markup).toContain(
      'data-quality-kind="balance:score" data-quality-result="not_assessed"',
    );
    expect(markup).toContain("SMD is undefined when groups have different constant values");
    expect(markup).not.toContain("SMD=0.0000");
  });

  it("renders the ready review without winner language", async () => {
    const snapshot = await readySnapshot();
    const markup = renderToStaticMarkup(
      h(ExperimentReviewConsole, {
        state: {
          kind: "ready",
          snapshot,
          grantedPermissions: ["experiments:read", "experiments:report"],
          actions: [
            {
              kind: "generate-report",
              targetId: "exp-1@r1",
              scope: snapshot.scope,
              permission: "experiments:report",
              allowed: true,
              reason: "Export the reviewed snapshot",
              auditEvent: "experiments.admin.generate-report",
              possibleProblems: ["metrics-core/experiment-input-invalid"],
            },
          ],
        },
        onPageChange: () => undefined,
      }),
    );
    expect(markup).toContain("primary n = randomized denominator");
    expect(markup).toContain("No automatic winner: interpret quality signals before acting.");
    expect(markup).toContain("co***-0");
    expect(markup).not.toContain("control-0");
    expect(markup).toContain("descriptive - not randomized");
    expect(markup).toContain("Next page");
    expect(markup).not.toContain("declare-winner");
    expect(markup).not.toContain("winning variant");
  });

  it("renders permission-denied with an alert role", () => {
    const markup = renderToStaticMarkup(
      h(ExperimentReviewConsole, {
        state: {
          kind: "permission-denied",
          appId: "shop",
          environment: "production",
          requiredPermissions: ["experiments:read"],
          grantedPermissions: [],
          problem: {
            code: "admin-core/experiment-review-permission-denied",
            status: 403,
            title: "Experiment review permission denied",
            detail: "Missing permissions: experiments:read",
          },
        },
      }),
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("experiments:read");
  });

  it("exposes variant selection and pagination as keyboard buttons", async () => {
    const snapshot = await readySnapshot();
    const markup = renderToStaticMarkup(
      h(ExperimentReviewConsole, {
        state: {
          kind: "ready",
          snapshot,
          grantedPermissions: ["experiments:read"],
          actions: [],
        },
        onSelectVariant: () => undefined,
        onPageChange: () => undefined,
      }),
    );
    expect(markup).toContain("<button");
    expect(markup).toContain("control · n=100");
  });
});
