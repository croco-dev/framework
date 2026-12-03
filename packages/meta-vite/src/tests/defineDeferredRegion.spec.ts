import { createElement } from "react";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createLambdaHandler,
  defineDeferredRegion,
  defineRoute,
  RenderServer,
  RouteRegistry,
} from "../index";
import type {
  DeferredRegionDefinition,
  RenderRouteComponentProps,
  ShellSettleSummary,
} from "../index";

describe("defineDeferredRegion", () => {
  it("streams typed content into the chosen positions and shares repeated reads within a request", async () => {
    const cards = createGate<{ title: string }[]>();
    const loader = vi.fn(() => cards.promise);
    const recommendations = defineDeferredRegion({ id: "cards", loader });
    const benefits = defineDeferredRegion({ id: "benefits", loader: async () => ({ points: 20 }) });
    const unusedLoader = vi.fn(async () => "unwanted data");
    const unused = defineDeferredRegion({ id: "unused", loader: unusedLoader });
    const legacy = { id: "legacy", loader: async () => "Legacy text", placement: "outlet" };
    expectTypeOf<"placement">().not.toExtend<keyof DeferredRegionDefinition>();
    const settled = createGate<ShellSettleSummary>();
    const registry = new RouteRegistry();
    registry.register(
      defineRoute({
        path: "/pdp",
        regions: [recommendations, benefits, unused, legacy],
        stream: { onSettle: settled.resolve },
        component: ({ regions }) =>
          createElement(
            "main",
            null,
            createElement(
              "section",
              { id: "recommendations" },
              createElement(recommendations.Outlet, {
                reader: regions,
                fallback: createElement("p", null, "Loading cards"),
                children: (value) => {
                  expectTypeOf(value).toEqualTypeOf<{ title: string }[]>();
                  return value.map(({ title }) => createElement("h2", { key: title }, title));
                },
              }),
            ),
            createElement("button", null, "Buy now"),
            createElement(
              "aside",
              { id: "benefits" },
              createElement(benefits.Outlet, {
                reader: regions,
                fallback: createElement("p", null, "Loading points"),
                children: ({ points }) => createElement("strong", null, `${points} points`),
              }),
              createElement(recommendations.Outlet, {
                reader: regions,
                fallback: null,
                children: (value) => createElement("p", null, `${value.length} recommendations`),
              }),
            ),
          ),
      }),
    );

    const response = await new RenderServer(registry.compile()).handle(
      new Request("https://example.com/pdp"),
      { platform: "node" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-croco-delivery")).toBe("stream; host=node");
    const reader = response.body?.getReader();
    const shell = new TextDecoder().decode((await reader?.read())?.value);
    expect(shell).toContain('<section id="recommendations">');
    expect(shell).toContain("Loading cards");
    expect(shell).toContain("<button>Buy now</button>");
    expect(shell).not.toContain("Running shoes");

    cards.resolve([{ title: "Running shoes" }]);
    let html = shell;
    const decoder = new TextDecoder();
    for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
      html += decoder.decode(chunk.value, { stream: true });
    }
    html += decoder.decode();
    expect(html).toContain("<h2>Running shoes</h2>");
    expect(html).toContain("<p>1 recommendations</p>");
    expect(html).toContain("<strong>20 points</strong>");
    expect(html).toContain('<div data-region="legacy">Legacy text</div>');
    expect(html).not.toContain('data-region="cards"');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(unusedLoader).not.toHaveBeenCalled();
    await expect(settled.promise).resolves.toMatchObject({ regionsSettled: 3, regionsFailed: 0 });
  });

  it.each([
    { reason: "deadline", status: 503, timedOut: true },
    { reason: "render-error", status: 500, timedOut: false },
  ] as const)(
    "accounts for a started outlet after a pre-shell $reason",
    async ({ reason, status, timedOut }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const started = createGate<void>();
        const never = new Promise<never>(() => {});
        const observedAbort = vi.fn();
        const onSettle = vi.fn();
        const legacy = { id: "legacy", loader: vi.fn(async () => "Legacy text") };
        const region = defineDeferredRegion({
          id: "details",
          timeoutMs: 0,
          loader: (input) => {
            input?.signal.addEventListener("abort", observedAbort, { once: true });
            started.resolve();
            return never;
          },
        });
        const server = new RenderServer([
          {
            path: "/pdp",
            mode: "ssr",
            regions: reason === "deadline" ? [region] : [region, legacy],
            stream: { deadlineMs: 100, onSettle },
            componentLoader: async () => ({
              default: ({ regions }) => [
                createElement(region.Outlet, {
                  key: "outlet",
                  reader: regions,
                  fallback: "Loading details",
                  children: () => null,
                }),
                createElement(
                  () => {
                    if (reason === "render-error") throw new Error("Critical shell failed");
                    throw never;
                  },
                  { key: "critical-shell" },
                ),
              ],
            }),
          },
        ]);
        const pending = server.handle(new Request("https://example.com/pdp"), { platform: "node" });
        await started.promise;
        if (timedOut) await vi.advanceTimersByTimeAsync(100);
        const response = await pending;
        expect(response.status).toBe(status);
        expect(await response.text()).not.toContain("Critical shell failed");
        expect(observedAbort).toHaveBeenCalledTimes(1);
        expect(legacy.loader).not.toHaveBeenCalled();
        expect(onSettle).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            abortReason: reason,
            regionsCancelled: 1,
            shellCommitted: false,
            timedOut,
          }),
        );
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each(["rsc", "ssg", "isr"] as const)("rejects typed outlets on direct %s routes", (mode) => {
    const region = defineDeferredRegion({ id: "recommendations", loader: async () => [] });
    expect(
      () =>
        new RenderServer([
          {
            path: "/pdp",
            mode,
            regions: [region],
            componentLoader: async () => ({ default: () => null }),
          },
        ]),
    ).toThrow(expect.objectContaining({ code: "meta-vite/shell-route-ssr-only" }));
  });

  it("aborts the outlet loader on its region timeout and renders the configured fallback", async () => {
    const observedAbort = vi.fn();
    const settled = vi.fn();
    const featured = defineDeferredRegion({
      id: "featured",
      timeoutMs: 30,
      loader: (input) =>
        new Promise<string>(() => {
          input?.signal.addEventListener("abort", () => observedAbort(input.signal.reason), {
            once: true,
          });
        }),
    });
    const server = new RenderServer([
      {
        path: "/pdp",
        mode: "ssr",
        regions: [featured],
        stream: { onSettle: settled },
        componentLoader: async () => ({
          default: ({ regions }) =>
            createElement(featured.Outlet, {
              reader: regions,
              fallback: "Loading featured product",
              errorFallback: "Featured product unavailable",
              children: (title) => createElement("h2", null, title),
            }),
        }),
      },
    ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await server.handle(new Request("https://example.com/pdp"));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Featured product unavailable");
      expect(observedAbort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "meta-vite/deferred-region-timeout" }),
      );
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ regionsCancelled: 1, shellCommitted: true, timedOut: false }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("buffers isolated request data on Lambda and logs a loader failure once across its outlets", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const unavailable = new Error("private upstream details");
    const benefit = defineDeferredRegion({
      id: "benefit",
      loader: async (input) => {
        const audience = input?.request?.headers.get("x-test-audience");
        if (audience === "restricted") throw unavailable;
        return { audience };
      },
    });
    const registry = new RouteRegistry();
    registry.register({
      path: "/pdp",
      regions: [benefit],
      component: ({ regions }) =>
        createElement(
          "main",
          null,
          createElement("h1", null, "Product"),
          createElement(benefit.Outlet, {
            reader: regions,
            fallback: null,
            errorFallback: createElement("p", null, "Benefits unavailable"),
            children: ({ audience }) => createElement("p", null, `Benefits for ${audience}`),
          }),
          createElement(benefit.Outlet, {
            reader: regions,
            fallback: createElement("p", null, "Offer unavailable"),
            children: ({ audience }) => createElement("p", null, `Offer for ${audience}`),
          }),
        ),
    });
    const server = new RenderServer(registry.compile());

    try {
      const invoke = createLambdaHandler((request, context) => server.handle(request, context));
      const [valid, failed] = await Promise.all(
        ["returning customer", "restricted"].map((audience) =>
          invoke({ version: "2.0", rawPath: "/pdp", headers: { "x-test-audience": audience } }, {}),
        ),
      );
      expect(valid.statusCode).toBe(200);
      expect(failed.statusCode).toBe(200);
      expect(valid.headers?.["x-croco-delivery"]).toBe("buffered; host=lambda");
      const validHtml = valid.body;
      const failedHtml = failed.body;
      expect(validHtml).toContain("Benefits for returning customer");
      expect(validHtml).toContain("Offer for returning customer");
      expect(failedHtml).toContain("Benefits unavailable");
      expect(failedHtml).toContain("Offer unavailable");
      expect(failedHtml).not.toMatch(/private upstream details|returning customer/u);
      expect(log).toHaveBeenCalledExactlyOnceWith("SSR deferred region failed", {
        route: "/pdp",
        region: "benefit",
        error: unavailable,
      });
    } finally {
      log.mockRestore();
    }
  });

  it("rejects blank and duplicate IDs and diagnoses an unregistered outlet with a matching ID", async () => {
    const region = defineDeferredRegion({ id: "benefit", loader: async () => 20 });
    const sameId = defineDeferredRegion({ id: "benefit", loader: async () => "twenty" });
    function Product({ regions }: RenderRouteComponentProps) {
      return createElement(region.Outlet, {
        reader: regions,
        fallback: null,
        children: (points) => createElement("p", null, points.toFixed()),
      });
    }
    expectTypeOf<Parameters<typeof region.Outlet>[0]["children"]>()
      .parameter(0)
      .toEqualTypeOf<number>();
    expectTypeOf<(value: string) => string>().not.toExtend<
      Parameters<typeof region.Outlet>[0]["children"]
    >();

    const registry = new RouteRegistry();
    expect(() =>
      registry.register({ path: "/pdp", component: Product, regions: [{ ...region, id: " " }] }),
    ).toThrow(expect.objectContaining({ code: "CROCO_META_VITE_ROUTE_REGION_ID_INVALID" }));
    expect(() =>
      registry.register({ path: "/pdp", component: Product, regions: [region, sameId] }),
    ).toThrow(expect.objectContaining({ code: "CROCO_META_VITE_ROUTE_REGION_ID_DUPLICATE" }));
    registry.register({ path: "/pdp", component: Product, regions: [sameId] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await new RenderServer(registry.compile()).handle(
        new Request("https://example.com/pdp"),
      );
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("Unknown deferred region");
      expect(log.mock.calls.flat()).toContainEqual(
        expect.objectContaining({ code: "meta-vite/deferred-region-unknown" }),
      );
    } finally {
      log.mockRestore();
    }
  });
});

function createGate<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
