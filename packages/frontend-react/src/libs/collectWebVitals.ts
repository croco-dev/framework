import {
  PagePerformanceProblem,
  PAGE_PERFORMANCE_MAX_DROPPED,
  PAGE_PERFORMANCE_MAX_DERIVED_VISITS,
  WEB_VITAL_NAMES,
  WEB_VITAL_NAVIGATIONS,
  isPagePerformanceDocumentId,
  pagePerformanceMetricId,
  pagePerformanceVisitId,
  pagePerformanceSoftVisitId,
  parsePagePerformanceObservation,
} from "@croco/metrics-core";
import type {
  PagePerformanceBrowserCoverage,
  PagePerformanceMetric,
  WebVitalName,
  WebVitalNavigation,
  PagePerformanceObservation,
} from "@croco/metrics-core";

type Vital = Readonly<{
  name: WebVitalName;
  id: string;
  value: number;
  navigationType?: string;
  navigationId?: number;
  navigationStartTime?: number;
  navigationURL?: string;
}>;
type VisitRevisions = Map<PagePerformanceMetric, { id: string; revision: number }>;
type SoftVisit = {
  pageInstance: string;
  startedAt: string;
  pageTemplateHint: string;
  revisions: VisitRevisions;
};
type Delivery = "accepted" | "retry" | "discard";
type Batch = {
  rows: readonly PagePerformanceObservation[];
  coverage: PagePerformanceBrowserCoverage;
  attempts: number;
};
const startedDocuments = new WeakSet<Document>();
const MAX_BATCH = 32;

/** Call with the standard web-vitals callbacks once at document startup, after consent. */
export function collectWebVitals(options: {
  document: Document;
  documentId: string;
  enabled: () => boolean;
  register: (callback: (metric: Vital) => void) => void;
  /** Use a keepalive transport and honor the signal. A final batch can overlap an earlier send. */
  send: (
    rows: readonly PagePerformanceObservation[],
    signal: AbortSignal,
    coverage: PagePerformanceBrowserCoverage,
  ) => Promise<Delivery>;
  sendTimeoutMs?: number;
  collectBrowserTimings?: boolean;
  /** Map a soft navigation or restored document's original URL to an approved page template. */
  pageTemplateForURL?: (navigationURL: string) => string | undefined;
  maxBuffer: number;
  maxAttempts: number;
}) {
  const { document, documentId, maxBuffer, maxAttempts } = options;
  const browser = document.defaultView;
  const sendTimeoutMs = options.sendTimeoutMs ?? 5_000;
  if (!browser || startedDocuments.has(document) || !options.enabled()) return null;
  if (
    !isPagePerformanceDocumentId(documentId) ||
    !Number.isSafeInteger(sendTimeoutMs) ||
    sendTimeoutMs < 100 ||
    sendTimeoutMs > 30_000 ||
    !Number.isSafeInteger(maxBuffer) ||
    maxBuffer < 1 ||
    maxBuffer > 128 ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 5
  )
    throw new PagePerformanceProblem();

  const queue: PagePerformanceObservation[] = [];
  const revisions: VisitRevisions = new Map();
  const softVisits = new Map<number, SoftVisit>();
  const controller = new AbortController();
  let pageInstance = pagePerformanceVisitId(documentId);
  let startedAt = new Date(browser.performance.timeOrigin).toISOString();
  let restoreCount = 0;
  let restoreTemplate: string | undefined;
  let restoreMapped = true;
  const documentURL =
    browser.performance.getEntriesByType("navigation")[0]?.name ?? browser.location.href;
  let dropped = 0;
  let lastCoverageAttempt: number | undefined;
  let lastCoverageDelivered: number | undefined;
  let activeBatch: Batch | null = null;
  let finalBatch: Batch | null = null;
  const entries = globalThis.PerformanceObserver?.supportedEntryTypes;
  const entryType = {
    CLS: "layout-shift",
    FCP: "paint",
    INP: "event",
    LCP: "largest-contentful-paint",
    TTFB: "navigation",
  };
  const inpSupported =
    globalThis.PerformanceEventTiming &&
    "interactionId" in globalThis.PerformanceEventTiming.prototype;
  const unsupported = entries
    ? Object.freeze(
        WEB_VITAL_NAMES.filter(
          (metric) => !entries.includes(entryType[metric]) || (metric === "INP" && !inpSupported),
        ),
      )
    : null;
  let timer: number | undefined;
  let pending: Promise<void> | null = null;
  let finalPending: Promise<void> | null = null;
  let timingTimer: number | undefined;

  function stop() {
    controller.abort();
    if (timer !== undefined) browser?.clearTimeout(timer);
    if (timingTimer !== undefined) browser?.clearTimeout(timingTimer);
    browser?.removeEventListener("load", scheduleTimings);
    browser?.removeEventListener("online", flushOnReconnect);
    browser?.removeEventListener("pageshow", restore, true);
    document.removeEventListener("visibilitychange", flushOnHidden);
    dropped = Math.min(PAGE_PERFORMANCE_MAX_DROPPED, dropped + buffered());
    queue.length = 0;
    activeBatch = null;
    finalBatch = null;
    revisions.clear();
    softVisits.clear();
  }

  function restore(event: PageTransitionEvent) {
    if (!event.persisted || !browser) return;
    restoreCount++;
    if (restoreCount > PAGE_PERFORMANCE_MAX_DERIVED_VISITS) {
      stop();
      return;
    }
    pageInstance = pagePerformanceVisitId(documentId, restoreCount);
    restoreTemplate = undefined;
    const restoredURL = browser.location.href;
    try {
      if (options.pageTemplateForURL) {
        restoreTemplate = options.pageTemplateForURL(restoredURL);
        restoreMapped = !!restoreTemplate;
      } else {
        restoreMapped = restoredURL.split("#", 1)[0] === documentURL.split("#", 1)[0];
      }
    } catch {
      restoreMapped = false;
    }
    startedAt = new Date(browser.performance.timeOrigin + event.timeStamp).toISOString();
    revisions.clear();
  }

  function schedule(delay: number) {
    if (timer !== undefined || pending || finalPending || !browser || controller.signal.aborted)
      return;
    timer = browser.setTimeout(() => {
      timer = undefined;
      void flush();
    }, delay);
  }

  function buffered(): number {
    return queue.length + (activeBatch?.rows.length ?? 0) + (finalBatch?.rows.length ?? 0);
  }

  function nextBatch(): Batch {
    return {
      rows: Object.freeze(queue.splice(0, MAX_BATCH)),
      coverage: Object.freeze({ unsupported, dropped }),
      attempts: 0,
    };
  }

  async function sendBatch(batch: Batch): Promise<boolean> {
    if (controller.signal.aborted || !options.enabled()) {
      stop();
      return true;
    }
    const delivery = new AbortController();
    const { signal } = delivery;
    const cancelDelivery = () => delivery.abort();
    controller.signal.addEventListener("abort", cancelDelivery, { once: true });
    const timeout = browser?.setTimeout(cancelDelivery, sendTimeoutMs);
    let result: Delivery;
    let abortDelivery: () => void = () => undefined;
    try {
      const aborted = new Promise<Delivery>((resolve) => {
        abortDelivery = () => resolve("retry");
        signal.addEventListener("abort", abortDelivery, { once: true });
      });
      result = await Promise.race([options.send(batch.rows, signal, batch.coverage), aborted]);
    } catch {
      result = "retry";
    } finally {
      browser?.clearTimeout(timeout);
      controller.signal.removeEventListener("abort", cancelDelivery);
      signal.removeEventListener("abort", abortDelivery);
    }
    if (controller.signal.aborted) return true;
    batch.attempts++;
    if (result === "retry" && batch.attempts < maxAttempts) return false;
    lastCoverageAttempt = Math.max(lastCoverageAttempt ?? 0, batch.coverage.dropped);
    if (result === "accepted")
      lastCoverageDelivered = Math.max(lastCoverageDelivered ?? 0, batch.coverage.dropped);
    else dropped = Math.min(PAGE_PERFORMANCE_MAX_DROPPED, dropped + batch.rows.length);
    return true;
  }

  function needsDelivery(): boolean {
    return !!activeBatch || !!finalBatch || queue.length > 0 || dropped !== lastCoverageAttempt;
  }

  function scheduleNext() {
    const attempts = (activeBatch ?? finalBatch)?.attempts ?? 0;
    if (!pending && !finalPending && needsDelivery()) schedule(attempts ? 250 * 2 ** attempts : 0);
  }

  function flush(): Promise<void> {
    if (pending) return pending;
    if (finalPending) return finalPending;
    if (!browser || controller.signal.aborted || !needsDelivery()) return Promise.resolve();
    if (timer !== undefined) {
      browser.clearTimeout(timer);
      timer = undefined;
    }
    if (!activeBatch) {
      activeBatch = finalBatch ?? nextBatch();
      finalBatch = null;
    }
    pending = sendBatch(activeBatch)
      .then((finished) => {
        if (finished) activeBatch = null;
      })
      .finally(() => {
        pending = null;
        scheduleNext();
      });
    return pending;
  }

  function flushLatest(): Promise<void> {
    if (!activeBatch && lastCoverageDelivered !== dropped) lastCoverageAttempt = undefined;
    return flush();
  }

  function flushOnReconnect() {
    void flushLatest();
  }

  function flushOnHidden() {
    if (document.visibilityState !== "hidden" || controller.signal.aborted) return;
    void flushLatest();
    if (finalBatch || finalPending || !queue.length) return;

    // Start one additional keepalive request while a previous batch is in flight.
    finalBatch = nextBatch();
    finalPending = sendBatch(finalBatch)
      .then((finished) => {
        if (finished) finalBatch = null;
      })
      .finally(() => {
        finalPending = null;
        scheduleNext();
      });
  }

  function softVisit(metric: Omit<Vital, "name"> & { name: PagePerformanceMetric }) {
    if (!browser || !options.pageTemplateForURL || metric.name === "TTFB") return undefined;
    const { navigationId, navigationURL, navigationStartTime } = metric;
    if (
      typeof navigationId !== "number" ||
      !Number.isSafeInteger(navigationId) ||
      navigationId < 1 ||
      typeof navigationStartTime !== "number" ||
      !Number.isFinite(navigationStartTime) ||
      navigationStartTime < 0 ||
      typeof navigationURL !== "string"
    )
      return undefined;
    const previous = softVisits.get(navigationId);
    if (previous) return previous;
    if (softVisits.size >= PAGE_PERFORMANCE_MAX_DERIVED_VISITS) {
      dropped = Math.min(PAGE_PERFORMANCE_MAX_DROPPED, dropped + 1);
      schedule(0);
      return undefined;
    }
    const pageTemplateHint = options.pageTemplateForURL(navigationURL);
    if (!pageTemplateHint) return undefined;
    const visit: SoftVisit = {
      pageInstance: pagePerformanceSoftVisitId(documentId, softVisits.size + 1),
      startedAt: new Date(browser.performance.timeOrigin + navigationStartTime).toISOString(),
      pageTemplateHint,
      revisions: new Map(),
    };
    softVisits.set(navigationId, visit);
    return visit;
  }

  function record(metric: Omit<Vital, "name"> & { name: PagePerformanceMetric }) {
    if (controller.signal.aborted) return;
    if (!options.enabled()) {
      stop();
      return;
    }
    const nav = (metric.navigationType ?? "unknown") as WebVitalNavigation;
    const soft = nav === "soft-navigation";
    if (!soft && (nav === "back-forward-cache") !== restoreCount > 0) return;
    try {
      const visit = soft ? softVisit(metric) : undefined;
      if (soft && !visit) return;
      if (nav === "back-forward-cache" && !restoreMapped) return;
      const pageTemplateHint =
        visit?.pageTemplateHint ?? (nav === "back-forward-cache" ? restoreTemplate : undefined);
      const visitRevisions = visit?.revisions ?? revisions;
      const current = visitRevisions.get(metric.name);
      if (current && current.id !== metric.id) return;
      const revision = (current?.revision ?? 0) + 1;
      if (buffered() >= maxBuffer) {
        dropped = Math.min(PAGE_PERFORMANCE_MAX_DROPPED, dropped + 1);
        return;
      }
      const observation = parsePagePerformanceObservation({
        pageInstance: visit?.pageInstance ?? pageInstance,
        metricId: pagePerformanceMetricId(metric.name),
        name: metric.name,
        navigationType: WEB_VITAL_NAVIGATIONS.includes(nav) ? nav : "unknown",
        startedAt: visit?.startedAt ?? startedAt,
        ...(pageTemplateHint ? { pageTemplateHint } : {}),
        observedAt: new Date().toISOString(),
        revision,
        value: metric.value,
      });
      visitRevisions.set(metric.name, { id: metric.id, revision });
      queue.push(Object.freeze(observation));
      schedule(0);
    } catch {
      dropped = Math.min(PAGE_PERFORMANCE_MAX_DROPPED, dropped + 1);
      schedule(0);
    }
  }

  function scheduleTimings() {
    timingTimer = browser?.setTimeout(() => {
      if (!browser || restoreCount || controller.signal.aborted) return;
      const [entry] = browser.performance.getEntriesByType(
        "navigation",
      ) as PerformanceNavigationTiming[];
      if (!entry || entry.loadEventEnd <= 0) return;
      const activationStart =
        "activationStart" in entry && typeof entry.activationStart === "number"
          ? entry.activationStart
          : 0;
      const visibilityHistory = browser.performance.getEntriesByType("visibility-state");
      if (
        // A hidden document without a recorded transition has no reliable load visibility.
        (document.visibilityState === "hidden" && visibilityHistory.at(-1)?.name !== "hidden") ||
        !visibilityHistory.some(
          (visibility) =>
            visibility.name === "visible" && visibility.startTime <= entry.loadEventEnd,
        ) ||
        visibilityHistory.some(
          (visibility) =>
            visibility.name === "hidden" &&
            visibility.startTime >= activationStart &&
            visibility.startTime <= entry.loadEventEnd,
        )
      )
        return;
      let navigationType: WebVitalNavigation =
        entry.type === "back_forward" ? "back-forward" : entry.type;
      if (activationStart > 0) navigationType = "prerender";
      else if ("wasDiscarded" in document && document.wasDiscarded === true)
        navigationType = "restore";
      record({
        name: "Navigation load",
        id: "navigation-load",
        value: entry.loadEventEnd,
        navigationType,
      });
      let count = 0;
      let maximum = 0;
      for (const resource of browser.performance.getEntriesByType(
        "resource",
      ) as PerformanceResourceTiming[]) {
        if (
          !["script", "img", "css", "link"].includes(resource.initiatorType) ||
          !resource.name.startsWith(`${browser.location.origin}/`) ||
          !Number.isFinite(resource.duration) ||
          resource.duration < 0 ||
          resource.responseEnd > entry.loadEventEnd
        )
          continue;
        maximum = Math.max(maximum, resource.duration);
        if (++count === 32) break;
      }
      if (count)
        record({ name: "Resource max", id: "resource-max", navigationType, value: maximum });
    }, 0);
  }

  startedDocuments.add(document);
  // web-vitals emits restore callbacks during the capture phase.
  browser.addEventListener("pageshow", restore, true);
  browser.addEventListener("online", flushOnReconnect);
  document.addEventListener("visibilitychange", flushOnHidden);
  try {
    options.register((metric) => {
      if (WEB_VITAL_NAMES.includes(metric.name)) record(metric);
    });
    if (options.collectBrowserTimings) {
      if (document.readyState === "complete") scheduleTimings();
      else browser.addEventListener("load", scheduleTimings, { once: true });
    }
    schedule(0);
  } catch (error) {
    stop();
    throw error;
  }
  return { flush: flushLatest, stop, status: () => ({ queued: buffered(), dropped }) };
}
