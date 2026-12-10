import { afterEach, describe, expect, it, vi } from "vitest";
import { collectWebVitals } from "../libs/collectWebVitals";

type Options = Parameters<typeof collectWebVitals>[0];
type Callback = Parameters<Options["register"]>[0];

function fixture(send: Options["send"], enabled = () => true) {
  const browser = Object.assign(new EventTarget(), {
    performance: { timeOrigin: Date.now() - 1000, getEntriesByType: () => [] },
    location: { href: "https://fixture.test/", origin: "https://fixture.test" },
    setTimeout: (callback: () => void, time: number) => setTimeout(callback, time),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  });
  const document = Object.assign(new EventTarget(), {
    defaultView: browser,
    visibilityState: "visible",
  });
  let callback: Callback = () => undefined;
  const register = vi.fn((next: Callback) => {
    callback = next;
  });
  const options: Options = {
    document: document as unknown as Document,
    documentId: "document",
    enabled,
    register,
    send,
    maxBuffer: 3,
    maxAttempts: 2,
  };
  return {
    options,
    browser,
    register,
    report: (value: Parameters<Callback>[0]) => callback(value),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("collectWebVitals", () => {
  it("registers once after consent and preserves hard navigation and BFCache identities", async () => {
    vi.useFakeTimers();
    let consent = false;
    const send = vi.fn().mockResolvedValue("accepted");
    const { browser, register, options, report } = fixture(send, () => consent);
    expect(collectWebVitals(options)).toBeNull();
    consent = true;
    const handle = collectWebVitals(options);
    expect(collectWebVitals(options)).toBeNull();
    expect(register).toHaveBeenCalledTimes(1);
    const vital = { name: "LCP", value: 500, id: "original", navigationType: "navigate" } as const;
    report(vital);
    report({ ...vital, value: 800 });
    report({ ...vital, id: "ignored", navigationType: "soft-navigation" });
    await handle?.flush();
    expect(send.mock.calls[0][0]).toMatchObject([
      { pageInstance: "document", metricId: "lcp", revision: 1, value: 500 },
      { pageInstance: "document", metricId: "lcp", revision: 2, value: 800 },
    ]);
    const restore = Object.assign(new Event("pageshow"), { persisted: true });
    Object.defineProperty(restore, "timeStamp", { value: 900 });
    browser.dispatchEvent(restore);
    report({ ...vital, id: "restored", navigationType: "back-forward-cache" });
    await handle?.flush();
    expect(send.mock.calls[1][0]).toMatchObject([
      { pageInstance: "document:restore:1", metricId: "lcp", revision: 1 },
    ]);
    browser.location.href = "https://fixture.test/other";
    browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    report({ ...vital, id: "restored-other", navigationType: "back-forward-cache" });
    await handle?.flush();
    expect(send).toHaveBeenCalledTimes(2);
    consent = false;
    report({ ...vital, id: "restored", navigationType: "back-forward-cache" });
    await handle?.flush();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("binds soft revisions to the original normalized page, independent of the current route", async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue("accepted");
    const { options, report } = fixture(send);
    const handle = collectWebVitals({
      ...options,
      pageTemplateForURL: (url) => (new URL(url).pathname === "/details" ? "details" : "other"),
    });
    const first = {
      id: "lcp-on-details",
      name: "LCP",
      value: 500,
      navigationType: "soft-navigation",
      navigationId: 17,
      navigationStartTime: 90,
      navigationURL: "https://fixture.test/details?ignored=value",
    } as const;
    report(first);
    report({
      ...first,
      id: "lcp-on-other",
      navigationId: 21,
      navigationURL: "https://fixture.test/other",
    });
    report({ ...first, value: 800 });
    report({ ...first, name: "TTFB", value: 0 });
    await handle?.flush();

    const observations = send.mock.calls[0][0];
    expect(observations).toMatchObject([
      { pageInstance: "document:soft:1", pageTemplateHint: "details", revision: 1, value: 500 },
      { pageInstance: "document:soft:2", pageTemplateHint: "other", revision: 1, value: 500 },
      { pageInstance: "document:soft:1", pageTemplateHint: "details", revision: 2, value: 800 },
    ]);
    expect(JSON.stringify(observations)).not.toContain("fixture.test");
    handle?.stop();
  });

  it("uses only visible load timings and resources completed by the load event", async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue("accepted");
    const hiddenSend = vi.fn().mockResolvedValue("accepted");
    const unknownSend = vi.fn().mockResolvedValue("accepted");
    const configure = (
      target: ReturnType<typeof fixture>,
      visibility?: string,
      hiddenAfterLoad = false,
    ) => {
      Object.assign(target.options.document, {
        readyState: "complete",
        visibilityState: hiddenAfterLoad ? "hidden" : "visible",
      });
      Object.assign(target.browser.performance, {
        getEntriesByType: (type: string) => {
          if (type === "navigation") return [{ type: "navigate", loadEventEnd: 100 }];
          if (type === "visibility-state") {
            const entries = visibility ? [{ name: visibility, startTime: 0 }] : [];
            if (hiddenAfterLoad) entries.push({ name: "hidden", startTime: 150 });
            return entries;
          }
          return [
            {
              name: "https://fixture.test/first.png",
              initiatorType: "img",
              duration: 10,
              responseEnd: 50,
            },
            {
              name: "https://fixture.test/later.png",
              initiatorType: "img",
              duration: 150,
              responseEnd: 250,
            },
          ];
        },
      });
      return collectWebVitals({ ...target.options, collectBrowserTimings: true });
    };
    const visible = configure(fixture(send), "visible", true);
    const activated = configure(fixture(hiddenSend), "hidden");
    const unknown = configure(fixture(unknownSend));
    await vi.advanceTimersByTimeAsync(5);
    expect(send.mock.calls.flatMap(([rows]) => rows)).toMatchObject([
      { name: "Navigation load", value: 100, navigationType: "navigate" },
      { name: "Resource max", value: 10, navigationType: "navigate" },
    ]);
    expect(hiddenSend.mock.calls.flatMap(([rows]) => rows)).toEqual([]);
    expect(unknownSend.mock.calls.flatMap(([rows]) => rows)).toEqual([]);
    visible?.stop();
    activated?.stop();
    unknown?.stop();
  });

  it("retries the immutable batch, bounds buffered observations and recounts availability", async () => {
    vi.useFakeTimers();
    const send = vi
      .fn()
      .mockResolvedValueOnce("retry")
      .mockResolvedValueOnce("retry")
      .mockResolvedValue("accepted");
    const { options, report } = fixture(send);
    const handle = collectWebVitals(options);
    options.maxAttempts = Number.POSITIVE_INFINITY;
    options.maxBuffer = Number.POSITIVE_INFINITY;
    const vital = { name: "LCP", value: 500, id: "metric", navigationType: "navigate" } as const;
    report(vital);
    await handle?.flush();
    report({ ...vital, value: 1000 });
    report({ ...vital, value: 1500 });
    report({ ...vital, value: 2000 });
    expect(handle?.status()).toEqual({ queued: 3, dropped: 1 });
    await handle?.flush();
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(handle?.status()).toEqual({ queued: 2, dropped: 2 });
    await handle?.flush();
    expect(send.mock.calls[2][0]).toMatchObject([{ value: 1000 }, { value: 1500 }]);
    expect(handle?.status()).toEqual({ queued: 0, dropped: 2 });
    handle?.stop();
  });

  it("starts a pending final observation when the document hides during a send", async () => {
    vi.useFakeTimers();
    let accept: (() => void) | undefined;
    const inFlight = new Promise<"accepted">((resolve) => {
      accept = () => resolve("accepted");
    });
    const send = vi
      .fn<Options["send"]>()
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce("retry")
      .mockResolvedValue("accepted");
    const { options, report } = fixture(send);
    const handle = collectWebVitals(options);
    const vital = { name: "LCP", value: 500, id: "metric", navigationType: "navigate" } as const;
    report(vital);
    const first = handle?.flush();
    report({ ...vital, value: 800 });
    Object.assign(options.document, { visibilityState: "hidden" });
    options.document.dispatchEvent(new Event("visibilitychange"));
    expect(send.mock.calls.map(([rows]) => rows.map((row) => row.revision))).toEqual([[1], [2]]);
    accept?.();
    await first;
    await vi.advanceTimersByTimeAsync(500);
    expect(send.mock.calls[2][0]).toBe(send.mock.calls[1][0]);
    expect(handle?.status()).toEqual({ queued: 0, dropped: 0 });
    handle?.stop();
  });

  it("drops a batch after bounded attempts when its transport never responds", async () => {
    vi.useFakeTimers();
    const send = vi.fn<Options["send"]>(() => new Promise(() => undefined));
    const { options, report } = fixture(send);
    const handle = collectWebVitals({ ...options, sendTimeoutMs: 100 });
    report({ name: "LCP", value: 500, id: "metric", navigationType: "navigate" });
    const first = handle?.flush();
    await vi.advanceTimersByTimeAsync(100);
    await first;
    const second = handle?.flush();
    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0]);
    expect(Object.isFrozen(send.mock.calls[0][0])).toBe(true);
    expect(handle?.status()).toEqual({ queued: 0, dropped: 1 });
    handle?.stop();
  });

  it("cancels an in-flight transport when collection stops without AbortSignal.any", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("AbortSignal", {});
    const send = vi.fn<Options["send"]>(() => new Promise(() => undefined));
    const { options, report } = fixture(send);
    const handle = collectWebVitals(options);
    report({ name: "LCP", value: 500, id: "metric", navigationType: "navigate" });
    const pending = handle?.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].aborted).toBe(false);
    handle?.stop();
    await pending;
    expect(send.mock.calls[0][1].aborted).toBe(true);
    expect(handle?.status()).toEqual({ queued: 0, dropped: 1 });
  });

  it("reports final drops and missing INP support without another metric callback", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("PerformanceObserver", {
      supportedEntryTypes: [
        "layout-shift",
        "paint",
        "event",
        "largest-contentful-paint",
        "navigation",
      ],
    });
    vi.stubGlobal("PerformanceEventTiming", class {});
    const send = vi
      .fn<Options["send"]>()
      .mockResolvedValueOnce("retry")
      .mockResolvedValueOnce("retry")
      .mockResolvedValue("accepted");
    const { options, report } = fixture(send);
    const handle = collectWebVitals(options);
    report({ name: "LCP", value: 500, id: "metric", navigationType: "navigate" });
    await handle?.flush();
    await handle?.flush();
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map(([rows, , coverage]) => [rows.length, coverage])).toEqual([
      [1, { unsupported: ["INP"], dropped: 0 }],
      [1, { unsupported: ["INP"], dropped: 0 }],
      [0, { unsupported: ["INP"], dropped: 1 }],
    ]);
    handle?.stop();
  });
});
