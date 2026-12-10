import { createElement, useId } from "react";
import type { CSSProperties } from "react";
import type {
  MetricWindow,
  PagePerformanceCoverage,
  PagePerformanceDimension,
  PagePerformanceReport,
} from "@croco/metrics-core";

const dimensionLabels = {
  pageTemplate: "Page template",
  device: "Device",
  navigationType: "Navigation type",
  deployRef: "Deployment",
} satisfies Record<PagePerformanceDimension, string>;

export type PagePerformancePanelState =
  | { kind: "loading" | "denied" }
  | { kind: "unavailable"; reason?: "budget" }
  | { kind: "empty"; coverage?: PagePerformanceCoverage; window?: MetricWindow }
  | {
      kind: "ready" | "partial";
      report: PagePerformanceReport;
      snapshotRef: string;
      sourceRevision: string;
      window: MetricWindow;
    };

const numericCell: CSSProperties = {
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
};
const cell: CSSProperties = {
  borderBottom: "1px solid #d4dfde",
  padding: "0.65rem 0.8rem",
  textAlign: "left",
};

export function PagePerformancePanel({
  state,
  groupBy,
  onGroupChange,
  onRefresh,
}: {
  state: PagePerformancePanelState;
  groupBy: PagePerformanceDimension | "";
  onGroupChange: (dimension: PagePerformanceDimension | "") => void;
  onRefresh: () => void;
}) {
  const groupId = useId();
  const headingId = useId();
  const states = {
    loading: "Loading page performance…",
    denied: "You do not have permission to view this report.",
    unavailable: "The report is unavailable. Refresh to try again.",
    empty: "No browser samples have been recorded for this period.",
  };
  const result = state.kind === "partial" || state.kind === "ready" ? state : null;
  const missing = result?.report.missing ?? [];
  const exactUnavailable = result?.report.availability === "exact-method-unavailable";
  const coverage = result?.report.coverage ?? (state.kind === "empty" ? state.coverage : undefined);
  const window = result?.window ?? (state.kind === "empty" ? state.window : undefined);
  const number = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });
  const showPopulation =
    groupBy !== "navigationType" &&
    !!result?.report.distributions.some((row) => row.population === "soft-navigation");
  const headings = [
    groupBy && dimensionLabels[groupBy],
    "Metric",
    "p75",
    "Samples",
    "Min",
    "p50",
    "Max",
    showPopulation ? "Navigation population" : "",
    "Collection policy",
  ].filter(Boolean);

  return createElement(
    "section",
    {
      "aria-labelledby": headingId,
      style: {
        width: "min(100% - 2rem, 68rem)",
        margin: "2rem auto",
        color: "#192a2a",
        fontFamily: "system-ui",
        overflowWrap: "anywhere",
      },
    },
    createElement(
      "h1",
      { id: headingId, style: { margin: "0 0 0.5rem", fontSize: "2rem" } },
      "Page performance",
    ),
    createElement(
      "div",
      {
        style: {
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "0.75rem",
          margin: "1rem 0",
        },
      },
      createElement("label", { htmlFor: groupId }, "Group by"),
      createElement(
        "select",
        {
          id: groupId,
          value: groupBy,
          onChange: (event) => {
            const value = (event.currentTarget as HTMLSelectElement).value;
            if (value === "" || Object.hasOwn(dimensionLabels, value))
              onGroupChange(value as PagePerformanceDimension | "");
          },
          style: { padding: "0.4rem" },
        },
        createElement("option", { value: "" }, "All visits"),
        ...Object.entries(dimensionLabels).map(([dimension, label]) =>
          createElement("option", { key: dimension, value: dimension }, label),
        ),
      ),
      createElement(
        "button",
        {
          type: "button",
          onClick: () => {
            if (state.kind !== "loading") onRefresh();
          },
          "aria-disabled": state.kind === "loading",
          style: { padding: "0.4rem 0.7rem" },
        },
        "Refresh report",
      ),
    ),
    result || state.kind === "empty"
      ? createElement(
          "div",
          null,
          result
            ? createElement(
                "p",
                { role: "status", style: { color: "#334d4d" } },
                exactUnavailable
                  ? "The data source cannot compute exact percentiles."
                  : result.kind === "partial"
                    ? "Coverage is partial. Percentiles use the available browser samples."
                    : "Percentiles use the available browser samples.",
              )
            : null,
          window ? createElement("p", null, `${window.from} to ${window.to} (UTC)`) : null,
          result?.report.distributions.length
            ? createElement(
                "div",
                {
                  tabIndex: 0,
                  role: "region",
                  "aria-label": "Page performance distribution",
                  style: { overflowX: "auto", border: "1px solid #d4dfde", borderRadius: "0.5rem" },
                },
                createElement(
                  "table",
                  {
                    style: {
                      width: "100%",
                      minWidth: "40rem",
                      borderCollapse: "collapse",
                      overflowWrap: "normal",
                    },
                  },
                  createElement(
                    "thead",
                    { style: { background: "#edf5f4" } },
                    createElement(
                      "tr",
                      null,
                      ...headings.map((label) =>
                        createElement("th", { key: label, scope: "col", style: cell }, label),
                      ),
                    ),
                  ),
                  createElement(
                    "tbody",
                    null,
                    ...result.report.distributions.map((row) =>
                      createElement(
                        "tr",
                        {
                          key: JSON.stringify([
                            row.group,
                            row.population,
                            row.name,
                            row.samplingPolicy,
                            row.libraryVersion,
                          ]),
                        },
                        groupBy
                          ? createElement("td", { style: cell }, row.group[groupBy] ?? "Unknown")
                          : null,
                        createElement(
                          "th",
                          { scope: "row", style: cell },
                          `${row.name} (${row.unit})`,
                        ),
                        ...[row.p75, row.count, row.min, row.p50, row.max].map((value, index) =>
                          createElement(
                            "td",
                            {
                              key: index,
                              style: {
                                ...cell,
                                ...numericCell,
                                ...(index === 0 ? { fontWeight: 700 } : {}),
                              },
                            },
                            number.format(value),
                          ),
                        ),
                        showPopulation
                          ? createElement(
                              "td",
                              { style: cell },
                              row.population === "soft-navigation"
                                ? "Same-document"
                                : "Document load or restore",
                            )
                          : null,
                        createElement(
                          "td",
                          { style: cell },
                          `${row.samplingPolicy} · web-vitals ${row.libraryVersion}`,
                        ),
                      ),
                    ),
                  ),
                ),
              )
            : exactUnavailable
              ? null
              : createElement("p", { role: "status" }, states.empty),
          coverage
            ? createElement(
                "dl",
                null,
                createElement("dt", null, "Collection source"),
                createElement("dd", null, coverage.source),
                createElement("dt", null, "Visits without collection consent"),
                createElement("dd", null, coverage.consentDenied ?? "Unknown"),
                createElement("dt", null, "Unsupported metrics reported by browsers"),
                createElement(
                  "dd",
                  null,
                  coverage.unsupported?.join(", ") ||
                    (coverage.unsupported ? "None reported" : "Unknown"),
                ),
                createElement("dt", null, "Dropped observations reported by browsers"),
                createElement("dd", null, coverage.dropped ?? "Unknown"),
              )
            : null,
          missing.length
            ? createElement(
                "details",
                null,
                createElement("summary", null, "Metrics with no observed samples"),
                createElement(
                  "ul",
                  { "aria-label": "Missing observations" },
                  ...missing.map((row) =>
                    createElement(
                      "li",
                      {
                        key: JSON.stringify([
                          row.group,
                          row.population,
                          row.samplingPolicy,
                          row.libraryVersion,
                          row.name,
                        ]),
                      },
                      [
                        row.name,
                        groupBy && row.group[groupBy],
                        showPopulation &&
                          row.population &&
                          (row.population === "soft-navigation"
                            ? "Same-document"
                            : "Document load or restore"),
                        row.samplingPolicy,
                        row.libraryVersion,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    ),
                  ),
                ),
              )
            : null,
          result
            ? createElement(
                "p",
                { style: { color: "#334d4d" } },
                `${exactUnavailable ? "" : "Method: exact linear interpolation (v1). "}Snapshot: ${result.snapshotRef}. Source revision: ${result.sourceRevision}.`,
              )
            : null,
        )
      : createElement(
          "p",
          { role: state.kind === "denied" || state.kind === "unavailable" ? "alert" : "status" },
          state.kind === "unavailable" && state.reason === "budget"
            ? "The report exceeds its limits. Choose a shorter period or fewer groups."
            : states[state.kind as keyof typeof states],
        ),
  );
}
