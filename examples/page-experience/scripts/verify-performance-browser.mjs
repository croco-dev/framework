import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../", import.meta.url));
const requireDocs = createRequire(resolve(directory, "../../packages/docs/package.json"));
const { chromium, expect } = requireDocs("@playwright/test");
const token = randomUUID();
const server = spawn(process.execPath, ["--import", "tsx", "src/performanceServer.ts"], {
  cwd: directory,
  env: { ...process.env, PORT: "0", CROCO_PERFORMANCE_REPORT_TOKEN: token },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  detached: true,
});
const exited = new Promise((resolveExit) => {
  server.once("exit", (code, signal) => resolveExit({ code, signal }));
  server.once("error", (error) => {
    if (!server.pid) resolveExit({ error });
  });
});
let browser;
let browserLaunch;
let logs = "";
const failures = [];
let cleanup;
let interrupted = false;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    interrupted = true;
    void cleanupFixture().then((results) => {
      for (const result of results) if (result.status === "rejected") console.error(result.reason);
      process.exit(code);
    });
  });
}

try {
  const origin = await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`Fixture did not start: ${logs}`)), 150_000);
    const read = (chunk) => {
      logs += chunk.toString();
      const match = logs.match(/Page performance: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        ready(match[1]);
      }
    };
    server.stdout.on("data", read);
    server.stderr.on("data", read);
    server.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture exited ${code}: ${logs}`));
    });
  });
  if (interrupted) throw new Error("Page performance verification interrupted");
  browserLaunch = chromium.launch({
    channel: "chrome",
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  browser = await browserLaunch;
  const visitor = await browser.newPage();
  expect((await visitor.request.head(origin)).status()).toBe(405);
  expect(
    (await visitor.request.get(origin, { headers: { Accept: "application/json" } })).status(),
  ).toBe(406);
  const denied = visitor.waitForResponse((response) =>
    response.url().includes("/performance/report"),
  );
  await visitor.goto(origin);
  expect((await denied).status()).toBe(403);
  await expect(visitor.getByRole("alert")).toHaveText(
    "You do not have permission to view this report.",
  );
  expect(await visitor.evaluate(() => Boolean(window.performanceFixture))).toBe(false);
  await visitor.getByLabel("Report token").fill("토큰");
  await visitor.getByRole("button", { name: "Open report" }).click();
  await expect(
    visitor.getByText("This token contains characters that cannot be sent in an HTTP header."),
  ).toBeVisible();
  await visitor.route("**/performance/report?*", (route) => route.fulfill({ status: 431 }));
  await visitor.getByLabel("Report token").fill("header-rejected-by-transport");
  await visitor.getByRole("button", { name: "Open report" }).click();
  await expect(visitor.getByRole("alert")).toHaveText(
    "The report is unavailable. Refresh to try again.",
  );
  await visitor.unroute("**/performance/report?*");
  await visitor.getByLabel("Report token").fill(token);
  await visitor.getByRole("button", { name: "Open report" }).click();
  await expect(
    visitor.getByText("No browser samples have been recorded for this period."),
  ).toBeVisible();

  const invalidGroup = () =>
    visitor.request.get(`${origin}/performance/report?groupBy=invalid`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  expect((await invalidGroup()).status()).toBe(400);
  await visitor.route("**/performance/consent", (route) => route.fulfill({ status: 503 }));
  const visitorConsent = visitor.getByRole("button", { name: "Enable performance collection" });
  await visitorConsent.click();
  await expect(visitor.getByText("Collection could not start. Try again.")).toBeVisible();
  await expect(visitorConsent).toBeEnabled();
  await visitor.unroute("**/performance/consent");
  await visitor.route("**/performance/consent", (route) => route.fulfill({ status: 403 }));
  await visitorConsent.click();
  await expect(
    visitor.getByText("This visit has expired. Reload the page to enable collection."),
  ).toBeVisible();
  await expect(
    visitor.getByRole("button", { name: "Performance collection expired" }),
  ).toBeDisabled();
  await visitor.unroute("**/performance/consent");

  const shortPeriodResponse = visitor.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/performance/report" && url.searchParams.get("minutes") === "15";
  });
  await visitor.getByLabel("Report period").selectOption("15");
  const shortPeriod = await shortPeriodResponse;
  expect(shortPeriod.status()).toBe(200);
  const { window: shortWindow } = await shortPeriod.json();
  expect(Date.parse(shortWindow.to) - Date.parse(shortWindow.from)).toBeLessThanOrEqual(900_001);
  expect(
    (
      await visitor.request.get(`${origin}/performance/report?minutes=61`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status(),
  ).toBe(400);

  const operator = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  const errors = [];
  operator.on("pageerror", (error) => errors.push(error.message));
  await operator.goto(origin + "/?fixture-query=private-fixture-marker");
  await expect(operator.getByRole("alert")).toHaveText(
    "You do not have permission to view this report.",
  );
  // This separate visit must contain no trusted input for the missing-INP assertion.
  await operator.getByLabel("Report token").evaluate((input, value) => {
    input.value = value;
  }, token);
  await operator.getByRole("button", { name: "Open report" }).evaluate((button) => button.click());
  await expect(
    operator.getByText("No browser samples have been recorded for this period."),
  ).toBeVisible();
  const withoutConsent = operator
    .getByText("Visits without collection consent")
    .locator("xpath=following-sibling::dd[1]");
  await expect(withoutConsent).toHaveText("2");
  expect(await operator.evaluate(() => Boolean(window.performanceFixture))).toBe(false);
  const ingested = operator.waitForResponse(
    (response) => response.url().endsWith("/performance/ingest") && response.status() === 204,
  );
  // Activate the opt-in handler without a trusted input event in the no-INP case.
  await operator
    .getByRole("button", { name: "Enable performance collection" })
    .evaluate((button) => button.click());
  const ingestResponse = await ingested;
  expect((await invalidGroup()).status()).toBe(400);
  expect(await ingestResponse.request().headerValue("referer")).toBe(origin + "/");
  const report = async () => {
    const response = await operator.request.get(`${origin}/performance/report`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status(), "published report HTTP status").toBe(200);
    return response.json();
  };
  await expect
    .poll(async () => {
      const rows = (await report()).report?.distributions ?? [];
      return ["TTFB", "FCP", "LCP", "CLS"].every((metric) =>
        rows.some((row) => row.name === metric && row.count > 0),
      );
    })
    .toBe(true);
  expect((await report()).report.distributions.some((row) => row.name === "INP")).toBe(false);
  const refresh = operator.getByRole("button", { name: "Refresh report" });
  await refresh.evaluate((button) => button.click());
  await expect(operator.getByRole("cell", { name: "1", exact: true }).first()).toBeVisible();
  await expect(operator.getByText(/Coverage is partial/)).toBeVisible();
  const missing = operator.getByText("Metrics with no observed samples", { exact: true });
  await missing.evaluate((summary) => summary.click());
  await expect(
    operator.getByRole("list", { name: "Missing observations" }).getByText(/^INP/),
  ).toBeVisible();
  await expect(operator.getByRole("rowheader", { name: /^INP/ })).toHaveCount(0);
  await missing.evaluate((summary) => summary.click());
  // Keep the missing INP sample stable while real keyboard input exercises the panel.
  await operator.evaluate(() => window.performanceFixture.stop());
  await refresh.focus();
  const keyboardReport = operator.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/performance/report" &&
      response.request().method() === "GET",
  );
  await operator.keyboard.press("Enter");
  expect((await keyboardReport).status()).toBe(200);
  await expect(operator.getByRole("cell", { name: "1", exact: true }).first()).toBeVisible();
  await expect(refresh).toBeFocused();

  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    await operator.setViewportSize(viewport);
    expect(await operator.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const firstRow = operator.getByRole("row").nth(1);
    expect((await firstRow.boundingBox())?.height).toBeLessThan(80);
    await operator.screenshot({
      path: resolve(tmpdir(), `croco-2849-performance-${viewport.width}.png`),
      fullPage: true,
    });
  }

  const grouping = operator.getByRole("combobox", { name: "Group by" });
  await operator.keyboard.press("Shift+Tab");
  await expect(grouping).toBeFocused();
  await operator.keyboard.press("Shift+Tab");
  await expect(operator.getByLabel("Report period")).toBeFocused();
  await operator.keyboard.press("Tab");
  await expect(grouping).toBeFocused();
  await operator.keyboard.press("p");
  await expect(grouping).toHaveValue("pageTemplate");
  await expect(operator.getByRole("cell", { name: "landing" }).first()).toBeVisible();
  await operator.keyboard.press("Tab");
  await expect(refresh).toBeFocused();
  await operator.keyboard.press("Tab");
  await expect(
    operator.getByRole("region", { name: "Page performance distribution" }),
  ).toBeFocused();
  await operator.keyboard.press("Tab");
  await expect(missing).toBeFocused();
  await operator.keyboard.press("Enter");
  await expect(operator.getByRole("list", { name: "Missing observations" })).toBeVisible();

  const background = await browser.newPage();
  await background.addInitScript(() => {
    // Exercise real library callbacks with the visibility inputs of a hidden startup
    // and a browser that does not implement AbortSignal.any.
    Object.defineProperty(document, "visibilityState", { value: "hidden" });
    Object.defineProperty(AbortSignal, "any", { value: undefined });
  });
  await background.goto(origin + "/other");
  expect(await background.evaluate(() => document.visibilityState)).toBe("hidden");
  await expect
    .poll(() =>
      background.evaluate(() =>
        performance.getEntriesByType("paint").some(({ name }) => name === "first-contentful-paint"),
      ),
    )
    .toBe(true);
  const hiddenReport = background.waitForResponse(
    (response) =>
      response.url().endsWith("/performance/ingest") &&
      response
        .request()
        .postDataJSON()
        .observations.some(({ name }) => name === "TTFB"),
  );
  await background
    .getByRole("button", { name: "Enable performance collection" })
    .evaluate((button) => button.click());
  expect((await hiddenReport).status()).toBe(204);
  await background.evaluate(() => window.performanceFixture.flush());
  await expect
    .poll(async () => {
      const response = await operator.request.get(
        `${origin}/performance/report?groupBy=pageTemplate`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).report.distributions
        .filter(({ group }) => group.pageTemplate === "other")
        .map(({ name, count }) => ({ name, count }));
    })
    .toEqual([{ name: "TTFB", count: 1 }]);
  await background.close();

  await operator.route("**/performance/report?*", (route) => route.fulfill({ status: 503 }));
  await operator.getByRole("button", { name: "Refresh report" }).click();
  await expect(operator.getByRole("alert")).toHaveText(
    "The report is unavailable. Refresh to try again.",
  );
  await operator.unroute("**/performance/report?*");
  await operator.getByRole("button", { name: "Refresh report" }).click();
  await expect(operator.getByRole("cell", { name: "landing" }).first()).toBeVisible();
  const historyPage = await browser.newPage({
    extraHTTPHeaders: { Authorization: `Bearer ${token}` },
  });
  await historyPage.addInitScript(() => {
    window.addEventListener("pageshow", (event) => {
      window.visitRestored = event.persisted;
    });
  });
  await historyPage.goto(origin);
  await historyPage.getByRole("button", { name: "Enable performance collection" }).click();
  await expect(
    historyPage.getByRole("button", { name: "Performance collection enabled" }),
  ).toBeDisabled();
  const firstVisit = await historyPage.locator("#root").getAttribute("data-document");
  await historyPage.goto(`${origin}/other`);
  await expect(historyPage.getByRole("heading", { name: "Another page" })).toBeVisible();
  await expect(historyPage.getByRole("button", { name: "Open another page" })).toBeDisabled();
  await historyPage.getByRole("button", { name: "Enable performance collection" }).click();
  const secondVisit = await historyPage.locator("#root").getAttribute("data-document");
  expect(secondVisit).not.toBe(firstVisit);
  await expect
    .poll(async () => {
      const response = await historyPage.request.get(
        `${origin}/performance/report?groupBy=pageTemplate`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).report.distributions
        .filter((row) => row.name === "TTFB" && row.group.pageTemplate === "other")
        .reduce((total, row) => total + row.count, 0);
    })
    .toBe(2);
  await historyPage.goBack({ waitUntil: "commit" });
  await expect.poll(() => historyPage.evaluate(() => window.visitRestored)).toBe(true);
  await expect
    .poll(async () => {
      const response = await historyPage.request.get(
        `${origin}/performance/report?groupBy=navigationType`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).report?.distributions.some(
        (row) => row.name === "TTFB" && row.group.navigationType === "back-forward-cache",
      );
    })
    .toBe(true);
  await historyPage.close();

  const spa = await browser.newPage();
  await spa.addInitScript(() => {
    window.addEventListener("pageshow", (event) => {
      window.softRouteRestored = event.persisted;
    });
  });
  await spa.goto(origin);
  await spa.getByRole("button", { name: "Enable performance collection" }).click();
  await expect(spa.getByRole("button", { name: "Performance collection enabled" })).toBeDisabled();
  expect(
    await spa.evaluate(() => PerformanceObserver.supportedEntryTypes.includes("soft-navigation")),
  ).toBe(true);
  const spaDocument = await spa.locator("#root").getAttribute("data-document");
  await spa.getByRole("button", { name: "Open another page" }).click();
  await expect(spa.getByRole("heading", { name: "Another page" })).toBeVisible();
  expect(await spa.locator("#root").getAttribute("data-document")).toBe(spaDocument);
  await expect
    .poll(async () => {
      const response = await operator.request.get(
        `${origin}/performance/report?groupBy=navigationType&groupBy=pageTemplate`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).report?.distributions.some(
        (row) =>
          row.group.navigationType === "soft-navigation" &&
          row.group.pageTemplate === "other" &&
          row.name !== "TTFB",
      );
    })
    .toBe(true);
  await spa.goto(origin);
  await spa.goBack({ waitUntil: "commit" });
  await expect.poll(() => spa.evaluate(() => window.softRouteRestored)).toBe(true);
  expect(await spa.locator("#root").getAttribute("data-document")).toBe(spaDocument);
  await expect
    .poll(async () => {
      const response = await operator.request.get(
        `${origin}/performance/report?groupBy=navigationType&groupBy=pageTemplate`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).report?.distributions.some(
        (row) =>
          row.group.navigationType === "back-forward-cache" &&
          row.group.pageTemplate === "other" &&
          row.name === "TTFB",
      );
    })
    .toBe(true);
  await spa.goBack({ waitUntil: "commit" });
  await expect(spa).toHaveURL(`${origin}/`);
  await expect(spa.getByRole("heading", { name: "Another page" })).toHaveCount(0);
  await expect(spa.getByRole("button", { name: "Open another page" })).toBeEnabled();
  expect(await spa.locator("#root").getAttribute("data-document")).toBe(spaDocument);
  await spa.goForward({ waitUntil: "commit" });
  await expect(spa).toHaveURL(`${origin}/other`);
  await expect(spa.getByRole("heading", { name: "Another page" })).toBeVisible();
  await spa.close();
  await operator.getByRole("button", { name: "Refresh report" }).click();
  await expect(
    operator.getByRole("cell", { name: "Same-document", exact: true }).first(),
  ).toBeVisible();

  const standardPage = await browser.newPage();
  await standardPage.addInitScript(() => {
    Object.defineProperty(globalThis, "PerformanceSoftNavigation", { value: undefined });
  });
  await standardPage.goto(origin);
  await standardPage.getByRole("button", { name: "Enable performance collection" }).click();
  await expect
    .poll(async () =>
      (await report()).report?.distributions
        .filter((row) => row.name === "TTFB" && row.population === "document")
        .map((row) => row.samplingPolicy)
        .sort(),
    )
    .toEqual(["consented-fixture-document", "consented-fixture-soft"]);
  const interaction = standardPage.getByRole("button", { name: "Refresh report" });
  await interaction.evaluate((button) => {
    button.addEventListener(
      "click",
      () => {
        // Create input latency above the PerformanceEventTiming observer threshold.
        const until = performance.now() + 80;
        while (performance.now() < until) {
          // Keep the browser's input task busy.
        }
      },
      { once: true },
    );
  });
  await interaction.click();
  await expect
    .poll(async () =>
      (await report()).report?.distributions.some(
        (row) =>
          row.name === "INP" &&
          row.samplingPolicy === "consented-fixture-document" &&
          row.p75 >= 40,
      ),
    )
    .toBe(true);
  await standardPage.close();

  const dropPage = await browser.newPage();
  let failedAttempts = 0;
  await dropPage.route("**/performance/ingest", (route) => {
    if (route.request().postDataJSON()?.observations.length && failedAttempts < 3) {
      failedAttempts++;
      return route.fulfill({ status: 503 });
    }
    return route.continue();
  });
  await dropPage.goto(origin);
  await dropPage.getByRole("button", { name: "Enable performance collection" }).click();
  await expect.poll(() => failedAttempts).toBe(3);
  await expect.poll(async () => (await report()).report?.coverage.dropped).toBeGreaterThan(0);
  await operator.getByRole("button", { name: "Refresh report" }).click();
  await expect(
    operator
      .getByText("Dropped observations reported by browsers")
      .locator("xpath=following-sibling::dd[1]"),
  ).toHaveText(/^[1-9][0-9]*$/);
  await dropPage.close();

  const expiredPage = await browser.newPage();
  let expiredSends = 0;
  await expiredPage.route("**/performance/ingest", (route) => {
    expiredSends++;
    return route.continue({
      headers: { ...route.request().headers(), "x-visit": "expired-visit" },
    });
  });
  await expiredPage.goto(origin);
  const deniedIngest = expiredPage.waitForResponse(`${origin}/performance/ingest`);
  await expiredPage.getByRole("button", { name: "Enable performance collection" }).click();
  expect((await deniedIngest).status()).toBe(403);
  await expect(
    expiredPage.getByRole("button", { name: "Performance collection expired" }),
  ).toBeDisabled();
  await expect(
    expiredPage.getByText("This visit has expired. Reload the page to enable collection."),
  ).toBeVisible();
  await expiredPage.evaluate(() => window.performanceFixture.flush());
  expect(expiredSends).toBe(1);
  await expiredPage.close();

  const concurrent = await browser.newPage();
  await concurrent.goto(origin);
  await concurrent.getByRole("button", { name: "Enable performance collection" }).click();
  await expect(
    concurrent.getByRole("button", { name: "Performance collection enabled" }),
  ).toBeDisabled();
  await expect
    .poll(() => concurrent.evaluate(() => window.performanceFixture?.status().queued))
    .toBe(0);
  await concurrent.evaluate(() => window.performanceFixture.stop());
  const statuses = await concurrent.evaluate(async () => {
    const { document: binding, visitProof } = document.getElementById("root").dataset;
    const startedAt = new Date(performance.timeOrigin).toISOString();
    const observedAt = new Date().toISOString();
    return Promise.all(
      [1, 2].map(async (revision) => {
        const response = await fetch("/performance/ingest", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Visit": visitProof },
          keepalive: true,
          body: JSON.stringify({
            observations: [
              {
                pageInstance: binding,
                metricId: "fcp",
                name: "FCP",
                navigationType: "navigate",
                startedAt,
                observedAt,
                value: revision * 100,
                revision: revision + 10,
              },
            ],
            coverage: { unsupported: null, dropped: 0 },
          }),
        });
        return response.status;
      }),
    );
  });
  expect(statuses).toEqual([204, 204]);
  await concurrent.close();

  for (const observations of [
    [
      { revision: 2, value: 100 },
      { revision: 1, value: 900 },
    ],
    [{ revision: 1, value: 300 }],
  ]) {
    const samplePage = await browser.newPage();
    try {
      await samplePage.goto(origin + "/other");
      const accepted = await samplePage.evaluate(async (revisions) => {
        const { document: binding, visitProof } = document.getElementById("root").dataset;
        const consent = await fetch("/performance/consent", {
          method: "POST",
          headers: { "X-Visit": visitProof, "X-Collection-Mode": "document" },
        });
        const received = await fetch("/performance/ingest", {
          method: "POST",
          headers: { "X-Visit": visitProof, "Content-Type": "application/json" },
          body: JSON.stringify({
            observations: revisions.map(({ revision, value }) => ({
              pageInstance: binding,
              metricId: "fcp",
              name: "FCP",
              navigationType: "navigate",
              startedAt: new Date(performance.timeOrigin).toISOString(),
              observedAt: new Date().toISOString(),
              revision,
              value,
            })),
            coverage: { unsupported: null, dropped: 0 },
          }),
        });
        return [consent.status, received.status];
      }, observations);
      expect(accepted).toEqual([204, 204]);
    } finally {
      await samplePage.close();
    }
  }

  const exactResponse = await operator.request.get(
    origin + "/performance/report?groupBy=pageTemplate",
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  expect(exactResponse.status()).toBe(200);
  const exactReport = await exactResponse.json();
  expect(
    exactReport.report.distributions.filter(
      (row) =>
        row.group.pageTemplate === "other" &&
        row.name === "FCP" &&
        row.samplingPolicy === "consented-fixture-document",
    ),
  ).toMatchObject([{ count: 2, p50: 200, p75: 250 }]);
  await expect(grouping).toHaveValue("pageTemplate");
  await expect(refresh).toHaveAttribute("aria-disabled", "false");
  const exactKeyboardReport = operator.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/performance/report" && url.searchParams.get("groupBy") === "pageTemplate"
    );
  });
  await refresh.focus();
  await operator.keyboard.press("Enter");
  expect((await exactKeyboardReport).status()).toBe(200);
  const exactRow = operator
    .getByRole("row")
    .filter({ has: operator.getByRole("cell", { name: "other", exact: true }) })
    .filter({ has: operator.getByRole("rowheader", { name: "FCP (ms)", exact: true }) })
    .filter({ hasText: "consented-fixture-document" });
  const columnIndex = await operator
    .getByRole("columnheader", { name: "p75", exact: true })
    .evaluate((header) => header.cellIndex);
  await expect(exactRow.locator("td, th").nth(columnIndex)).toHaveText("250");

  // The real registered source reports partial coverage; exercise the other renderer states explicitly.
  const groupedResponse = await operator.request.get(
    origin + "/performance/report?groupBy=pageTemplate",
    {
      headers: { Authorization: "Bearer " + token },
    },
  );
  expect(groupedResponse.status()).toBe(200);
  const groupedReport = await groupedResponse.json();
  const reportRoute = "**/performance/report?*";
  let releaseReady;
  const loading = new Promise((resolve) => {
    releaseReady = resolve;
  });
  await operator.route(reportRoute, async (route) => {
    await loading;
    await route.fulfill({ json: { ...groupedReport, kind: "ready" } });
  });
  try {
    await refresh.click();
    await expect(operator.getByRole("status")).toHaveText("Loading page performance…");
    await expect(refresh).toHaveAttribute("aria-disabled", "true");
  } finally {
    releaseReady();
  }
  await expect(operator.getByRole("status")).toHaveText(
    "Percentiles use the available browser samples.",
  );
  await expect(refresh).toHaveAttribute("aria-disabled", "false");
  await operator.unroute(reportRoute);

  await operator.route(reportRoute, (route) =>
    route.fulfill({
      json: {
        ...groupedReport,
        kind: "partial",
        report: {
          ...groupedReport.report,
          availability: "exact-method-unavailable",
          distributions: [],
          missing: [],
        },
      },
    }),
  );
  await refresh.click();
  await expect(operator.getByRole("status")).toHaveText(
    "The data source cannot compute exact percentiles.",
  );
  await expect(operator.getByRole("table")).toHaveCount(0);
  await expect(refresh).toHaveAttribute("aria-disabled", "false");
  await operator.unroute(reportRoute);

  await operator.route(reportRoute, (route) => route.fulfill({ status: 413 }));
  await refresh.click();
  await expect(operator.getByRole("alert")).toHaveText(
    "The report exceeds its limits. Choose a shorter period or fewer groups.",
  );
  await operator.unroute(reportRoute);

  expect(errors).toEqual([]);
} catch (error) {
  failures.push(error);
}

if (!interrupted) {
  for (const result of await cleanupFixture()) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Page performance verification failed");
  console.log(
    "Page performance: actual web-vitals callbacks, PostgreSQL publication, registered report, permission denial, explicit consent, soft navigation, reported drops, missing INP, keyboard, failure recovery, and desktop/mobile rendered.",
  );
}

function cleanupFixture() {
  return (cleanup ??= Promise.allSettled([
    browserLaunch?.then((started) => started.close()),
    stopFixture(),
  ]));
}

async function stopFixture() {
  if (server.connected) server.disconnect();
  let cleanupTimer;
  try {
    const result = await Promise.race([
      exited,
      new Promise((resolveTimeout) => {
        cleanupTimer = setTimeout(() => resolveTimeout(null), 30_000);
      }),
    ]);
    if (!result) {
      killFixtureGroup();
      await exited;
      throw new Error(`Page performance fixture did not shut down: ${logs}`);
    }
    if (result.error) throw result.error;
    if (result.code !== 0 || result.signal)
      throw new Error(`Page performance fixture exited ${result.code ?? result.signal}: ${logs}`);
  } finally {
    clearTimeout(cleanupTimer);
  }
}

function killFixtureGroup() {
  if (!server.pid) return;
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
