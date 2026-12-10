import { createElement, useEffect, useState } from "react";
import type { ChangeEvent } from "react";
import { createRoot } from "react-dom/client";
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";
import { collectWebVitals } from "@croco/frontend-react";
import { createFrontendTelemetryBridge } from "@croco/telemetry-api";
import { PagePerformancePanel } from "@croco/admin-react";
import type { PagePerformancePanelState } from "@croco/admin-react";
import type { PagePerformanceDimension } from "@croco/metrics-core";

const root = document.getElementById("root");
const documentId = root?.dataset.document;
const visitProof = root?.dataset.visitProof;
const enableCollection = document.querySelector<HTMLButtonElement>("#enable-collection");

if (root && documentId && visitProof && enableCollection) {
  const reportSoftNavs =
    globalThis.PerformanceObserver?.supportedEntryTypes?.includes("soft-navigation") === true &&
    typeof globalThis.PerformanceSoftNavigation?.prototype.getLargestInteractionContentfulPaint ===
      "function";
  let telemetry: ReturnType<typeof createFrontendTelemetryBridge> | undefined;
  const expireCollection = () => {
    root.dataset.consent = "false";
    enableCollection.textContent = "Performance collection expired";
    showConsentStatus("This visit has expired. Reload the page to enable collection.");
  };
  const startCollection = (): void => {
    const collector: ReturnType<typeof collectWebVitals> = collectWebVitals({
      document,
      documentId,
      enabled: () => root.dataset.consent === "true",
      register(callback) {
        const options = { reportAllChanges: true, reportSoftNavs };
        onCLS(callback, options);
        onFCP(callback, options);
        onINP(callback, options);
        onLCP(callback, options);
        onTTFB(callback, options);
      },
      async send(observations, signal, coverage) {
        telemetry ??= createFrontendTelemetryBridge({ allowedOrigins: [location.origin] });
        const path = "/performance/ingest";
        const correlationHeaders = telemetry.createHeaders({
          operationId: "collectPagePerformance",
          routeId: "page-performance-ingest",
          methodName: "collectPagePerformance",
          method: "POST",
          path,
          routeKind: "mutation",
          requestOrigin: location.origin,
        });
        const result = await fetch(path, {
          method: "POST",
          headers: {
            ...correlationHeaders,
            "Content-Type": "application/json",
            "X-Visit": visitProof,
          },
          body: JSON.stringify({ observations, coverage }),
          signal,
          keepalive: true,
          referrerPolicy: "origin",
        });
        if (result.ok) return "accepted";
        if (result.status === 403) {
          expireCollection();
          collector?.stop();
          return "discard";
        }
        return result.status === 408 || result.status === 429 || result.status >= 500
          ? "retry"
          : "discard";
      },
      pageTemplateForURL(navigationURL) {
        const page = new URL(navigationURL);
        if (page.origin !== location.origin) return undefined;
        if (page.pathname === "/other") return "other";
        if (page.pathname === "/") return "landing";
        return undefined;
      },
      collectBrowserTimings: true,
      maxBuffer: 64,
      maxAttempts: 3,
    });
    if (collector) Object.assign(window, { performanceFixture: collector });
  };
  const collectionStatus = document.getElementById("collection-status");
  const showConsentStatus = (message: string) => {
    if (!collectionStatus) return;
    collectionStatus.textContent = message;
    collectionStatus.hidden = !message;
  };
  const showConsentRetry = () => {
    enableCollection.disabled = false;
    showConsentStatus("Collection could not start. Try again.");
  };
  enableCollection.addEventListener("click", () => {
    showConsentStatus("");
    enableCollection.disabled = true;
    void (async () => {
      const response = await fetch("/performance/consent", {
        method: "POST",
        headers: {
          "X-Visit": visitProof,
          "X-Collection-Mode": reportSoftNavs ? "soft-navigation" : "document",
        },
      });
      if (response.status === 403) {
        expireCollection();
        return;
      }
      if (!response.ok) {
        showConsentRetry();
        return;
      }
      root.dataset.consent = "true";
      startCollection();
      enableCollection.textContent = "Performance collection enabled";
    })().catch(showConsentRetry);
  });
  const destination = document.getElementById("route-content");
  const openOther = document.querySelector<HTMLButtonElement>("#soft-navigation");
  if (destination && openOther) {
    const renderRoute = () => {
      const isOther = location.pathname === "/other";
      openOther.disabled = isOther;
      if (!isOther) {
        destination.replaceChildren();
        return;
      }
      const heading = document.createElement("h2");
      heading.textContent = "Another page";
      destination.replaceChildren(heading);
    };
    renderRoute();
    window.addEventListener("popstate", renderRoute);
    openOther.addEventListener("click", () => {
      if (location.pathname === "/other") return;
      history.pushState(null, "", "/other");
      renderRoute();
    });
  }
  createRoot(root).render(createElement(App));
}

function App() {
  const [query, setQuery] = useState<{
    groupBy: PagePerformanceDimension | "";
    minutes: 15 | 60;
    reportToken?: string;
  }>({ groupBy: "", minutes: 60 });
  const [result, setResult] = useState<{ query: typeof query; state: PagePerformancePanelState }>();
  const [tokenError, setTokenError] = useState<string>();
  const state: PagePerformancePanelState =
    result?.query === query ? result.state : { kind: "loading" };

  useEffect(() => {
    const request = new AbortController();
    const update = (state: PagePerformancePanelState) => {
      if (!request.signal.aborted) setResult({ query, state });
    };
    void (async () => {
      try {
        const params = new URLSearchParams({
          groupBy: query.groupBy,
          minutes: String(query.minutes),
        });
        const response = await fetch(`/performance/report?${params}`, {
          signal: request.signal,
          ...(query.reportToken
            ? { headers: { Authorization: "Bearer " + query.reportToken } }
            : {}),
        });
        if (response.status === 403) update({ kind: "denied" });
        else if (response.status === 413) update({ kind: "unavailable", reason: "budget" });
        else if (!response.ok) update({ kind: "unavailable" });
        else update((await response.json()) as PagePerformancePanelState);
      } catch {
        update({ kind: "unavailable" });
      }
    })();
    return () => request.abort();
  }, [query]);

  return createElement(
    "main",
    null,
    state.kind === "denied" || (state.kind === "unavailable" && !state.reason && query.reportToken)
      ? createElement(
          "form",
          {
            style: {
              display: "flex",
              flexWrap: "wrap",
              gap: "0.5rem",
              alignItems: "center",
              width: "min(100% - 2rem, 68rem)",
              margin: "1rem auto",
              fontFamily: "system-ui",
            },
            onSubmit(event) {
              event.preventDefault();
              const value = new FormData(event.currentTarget as HTMLFormElement).get(
                "report-token",
              );
              const reportToken = typeof value === "string" ? value.trim() : "";
              if (!reportToken) {
                setTokenError("Enter the report token.");
                return;
              }
              try {
                new Headers({ Authorization: "Bearer " + reportToken });
              } catch {
                setTokenError(
                  "This token contains characters that cannot be sent in an HTTP header.",
                );
                return;
              }
              setTokenError(undefined);
              setQuery({ ...query, reportToken });
            },
          },
          createElement("label", { htmlFor: "report-token" }, "Report token"),
          createElement("input", {
            id: "report-token",
            name: "report-token",
            type: "password",
            autoComplete: "off",
            required: true,
          }),
          createElement("button", { type: "submit" }, "Open report"),
          tokenError ? createElement("p", { role: "alert" }, tokenError) : null,
        )
      : null,
    query.reportToken && state.kind !== "denied"
      ? createElement(
          "label",
          {
            style: {
              display: "flex",
              alignItems: "center",
              gap: "0.5rem",
              width: "min(100% - 2rem, 68rem)",
              margin: "1rem auto",
              fontFamily: "system-ui",
            },
          },
          "Report period",
          createElement(
            "select",
            {
              value: query.minutes,
              onChange(event: ChangeEvent<HTMLSelectElement>) {
                const value = event.currentTarget.value;
                setQuery({ ...query, minutes: value === "15" ? 15 : 60 });
              },
            },
            createElement("option", { value: "60" }, "Last hour"),
            createElement("option", { value: "15" }, "Last 15 minutes"),
          ),
        )
      : null,
    createElement(PagePerformancePanel, {
      state,
      groupBy: query.groupBy,
      onGroupChange(groupBy) {
        setQuery({ ...query, groupBy });
      },
      onRefresh() {
        setQuery({ ...query });
      },
    }),
  );
}
