import { describe, expect, it, vi } from "vitest";
import { PagePerformanceProblem } from "@croco/metrics-core";
import { Problem } from "@croco/problems-core";
import { createPagePerformanceIngest } from "../index";
import type { PagePerformanceCollectionAuthority } from "../index";

const origin = "https://shop.test";
const at = "2026-03-01T10:00:00.000Z";
const observation = {
  pageInstance: "visit",
  metricId: "lcp",
  name: "LCP",
  navigationType: "navigate",
  startedAt: at,
  observedAt: at,
  revision: 1,
  value: 1250,
};
const authority: PagePerformanceCollectionAuthority = {
  scope: { application: "shop", environment: "test", tenant: "tenant-a" },
  subjectRef: "subject",
  documentId: "visit",
  pageTemplate: "landing",
  device: "desktop",
  deployRef: "build",
  libraryVersion: "6.2.3",
  samplingPolicy: "consented",
  consent: true,
};
const request = (items: unknown[], from = origin) =>
  new Request(`${origin}/ingest`, {
    method: "POST",
    headers: { Origin: from, "Content-Type": "application/json" },
    body: JSON.stringify({ observations: items, coverage: { unsupported: null, dropped: 0 } }),
  });

describe("createPagePerformanceIngest", () => {
  it("binds server-owned dimensions and persists valid revisions before acknowledging", async () => {
    const append = vi.fn().mockResolvedValue("accepted");
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize: async () => authority,
      admit: async () => true,
      append,
    });
    expect(
      (
        await ingest(
          request([
            observation,
            {
              ...observation,
              pageInstance: "visit:restore:1",
              navigationType: "back-forward-cache",
            },
          ]),
        )
      ).status,
    ).toBe(204);
    expect(append).toHaveBeenCalledWith(
      authority,
      [
        expect.objectContaining({
          ...observation,
          revision: "1",
          value: "1250",
          pageTemplate: "landing",
          subjectRef: "subject",
        }),
        expect.objectContaining({ pageInstance: "visit:restore:1" }),
      ],
      { unsupported: null, dropped: 0 },
    );
  });

  it("rejects unauthorized rows, raw fields, forged visits and oversized requests before storage", async () => {
    const append = vi.fn().mockResolvedValue("accepted");
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize: async () => authority,
      admit: async () => true,
      append,
    });
    expect((await ingest(request([observation], "https://outside.test"))).status).toBe(403);
    expect((await ingest(request([{ ...observation, pageInstance: "other" }]))).status).toBe(400);
    expect((await ingest(request([{ ...observation, location: "example" }]))).status).toBe(400);
    expect((await ingest(request([{ ...observation, metricId: "x".repeat(17_000) }]))).status).toBe(
      400,
    );
    expect((await ingest(request(Array(33).fill(observation)))).status).toBe(400);
    expect(append).not.toHaveBeenCalled();
  });

  it("binds soft navigation to a permitted normalized template in the authorized document", async () => {
    const append = vi.fn().mockResolvedValue("accepted");
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize: async () => ({ ...authority, allowedPageTemplates: ["details"] }),
      admit: async () => true,
      append,
    });
    const soft = {
      ...observation,
      pageInstance: "visit:soft:17",
      navigationType: "soft-navigation",
      pageTemplateHint: "details",
    };
    expect((await ingest(request([soft]))).status).toBe(204);
    expect(append.mock.calls[0][1][0]).toMatchObject({
      pageTemplate: "details",
      pageInstance: "visit:soft:17",
    });
    expect(append.mock.calls[0][1][0]).not.toHaveProperty("pageTemplateHint");
    expect((await ingest(request([{ ...soft, pageInstance: "other:soft:17" }]))).status).toBe(400);
    expect((await ingest(request([{ ...soft, pageInstance: "visit:soft:129" }]))).status).toBe(400);
    expect((await ingest(request([{ ...soft, pageTemplateHint: "another" }]))).status).toBe(400);
    expect(
      (await ingest(request([{ ...soft, name: "TTFB", metricId: "ttfb", value: 0 }]))).status,
    ).toBe(400);
    expect(
      (
        await ingest(
          request([
            { ...soft, pageInstance: "visit:restore:1", navigationType: "back-forward-cache" },
          ]),
        )
      ).status,
    ).toBe(204);
    expect(append.mock.calls[1][1][0]).toMatchObject({
      pageTemplate: "details",
      pageInstance: "visit:restore:1",
    });
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("accepts coverage without rows and cancels an incomplete body at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const append = vi.fn().mockResolvedValue("accepted");
      const ingest = createPagePerformanceIngest({
        allowedOrigins: [origin],
        maxAgeMs: 1000,
        maxClockSkewMs: 0,
        clock: () => Date.parse(at),
        authorize: async () => authority,
        admit: async () => true,
        append,
      });
      expect((await ingest(request([]))).status).toBe(204);
      expect(append).toHaveBeenCalledWith(authority, [], { unsupported: null, dropped: 0 });

      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ cancel });
      const options = {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body,
        duplex: "half" as const,
      };
      const response = ingest(new Request(origin, options));
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await response).status).toBe(408);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(append).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts case-insensitive JSON and uses the originally validated observation limits", async () => {
    const append = vi.fn().mockResolvedValue("accepted");
    const options = {
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize: async () => authority,
      admit: async () => true,
      append,
    };
    const ingest = createPagePerformanceIngest(options);
    options.maxAgeMs = Number.NaN;
    options.maxClockSkewMs = Number.NaN;
    const json = request([observation]);
    json.headers.set("Content-Type", "Application/JSON; charset=utf-8");
    expect((await ingest(json)).status).toBe(204);
    const stale = new Date(Date.parse(at) - 1001).toISOString();
    const future = new Date(Date.parse(at) + 1).toISOString();
    expect((await ingest(request([{ ...observation, startedAt: stale }]))).status).toBe(400);
    expect((await ingest(request([{ ...observation, observedAt: future }]))).status).toBe(400);
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("rejects an unavailable clock before forwarding observations", async () => {
    const append = vi.fn().mockResolvedValue("accepted");
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Number.NaN,
      authorize: async () => authority,
      admit: async () => true,
      append,
    });
    expect((await ingest(request([observation]))).status).toBe(503);
    expect(append).not.toHaveBeenCalled();
  });

  it("distinguishes consent, rate limits, revision conflict and unavailable storage", async () => {
    const authorize = vi
      .fn()
      .mockResolvedValueOnce({ ...authority, consent: false })
      .mockResolvedValue(authority);
    const admit = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const append = vi
      .fn()
      .mockResolvedValueOnce("conflict")
      .mockRejectedValue(new Error("fixture failure"));
    const onFailure = vi.fn();
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize,
      admit,
      append,
      onFailure,
    });
    for (const status of [403, 429, 409, 503])
      expect((await ingest(request([observation]))).status).toBe(status);
    expect(append).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ phase: "append", code: "unexpected" });
    authorize.mockRejectedValueOnce(new PagePerformanceProblem());
    const response = await ingest(request([observation]));
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
    expect(onFailure).toHaveBeenLastCalledWith({
      phase: "authorize",
      code: "metrics/page-performance/invalid",
    });
  });

  it("reports only allowed adapter codes even when the observer throws or rejects", async () => {
    class AdapterProblem extends Problem {
      constructor(code: string) {
        super(code, undefined, "private database error");
      }
    }
    const commitCode = "WAREHOUSE_COMMIT_REJECTED";
    const onFailure = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("diagnostic sink failed synchronously");
      })
      .mockRejectedValue(new Error("diagnostic sink failed asynchronously"));
    const append = vi
      .fn()
      .mockRejectedValueOnce(new AdapterProblem(commitCode))
      .mockRejectedValueOnce(new AdapterProblem("unregistered-private-code"))
      .mockRejectedValueOnce(
        Object.assign(new Error("private database error"), { code: commitCode }),
      );
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: 1000,
      maxClockSkewMs: 0,
      clock: () => Date.parse(at),
      authorize: async () => authority,
      admit: async () => true,
      append,
      diagnosticProblemCodes: [commitCode],
      onFailure,
    });

    for (const code of [commitCode, "unexpected", "unexpected"]) {
      const response = await ingest(request([observation]));
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
      expect(onFailure).toHaveBeenLastCalledWith({ phase: "append", code });
    }
  });
});

it("rechecks consent after receipt and rejects noncanonical metric or document identity", async () => {
  const append = vi.fn().mockResolvedValue("accepted");
  const authorize = vi.fn().mockResolvedValue(authority);
  const ingest = createPagePerformanceIngest({
    allowedOrigins: [origin],
    maxAgeMs: 1000,
    maxClockSkewMs: 0,
    clock: () => Date.parse(at),
    authorize,
    admit: async () => true,
    append,
  });
  authorize
    .mockResolvedValueOnce(authority)
    .mockResolvedValueOnce({ ...authority, consent: false });
  expect((await ingest(request([observation]))).status).toBe(403);
  expect((await ingest(request([{ ...observation, metricId: "unbound" }]))).status).toBe(400);
  authorize.mockResolvedValue({ ...authority, documentId: "visit:restore:1" });
  expect((await ingest(request([observation]))).status).toBe(503);
  expect(append).not.toHaveBeenCalled();
});

it("rejects a sensitive subject reference that also identifies a reportable visit", async () => {
  const append = vi.fn().mockResolvedValue("accepted");
  const authorize = vi.fn().mockResolvedValue(authority);
  const ingest = createPagePerformanceIngest({
    allowedOrigins: [origin],
    maxAgeMs: 1000,
    maxClockSkewMs: 0,
    clock: () => Date.parse(at),
    authorize,
    admit: async () => true,
    append,
  });
  for (const subjectRef of ["visit", "visit:soft:1", "visit:restore:1"]) {
    authorize.mockResolvedValue({ ...authority, subjectRef });
    expect((await ingest(request([observation]))).status).toBe(503);
  }
  expect(append).not.toHaveBeenCalled();
});
