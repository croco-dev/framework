const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const { chromium, expect } = createRequire(resolve(__dirname, "../../../docs/package.json"))(
  "@playwright/test",
);
const { build } = createRequire(require.resolve("tsup"))("esbuild");

async function main() {
  const state = JSON.parse(readFileSync(0, "utf8"));
  const experiment = state.kind === "ready";
  const { outputFiles } = await build({
    stdin: {
      resolveDir: __dirname,
      contents: `
        import { act, createElement } from "react";
        import { flushSync } from "react-dom";
        import { createRoot } from "react-dom/client";
        import { ExperimentConsole } from "../libs/ExperimentConsole";
        import { EnrichmentReviewConsole } from "../libs/EnrichmentReviewConsole";
        const root = createRoot(document.querySelector("main"));
        const state = ${JSON.stringify(state)};
        const pending = [];
        window.calls = [];
        function request(id) {
          window.calls.push(id);
          return new Promise((resolve, reject) => pending.push({ resolve, reject }));
        }
        window.renderOptions = (ids, revision) => flushSync(() => root.render(state.snapshot
          ? createElement(ExperimentConsole, {
              state: { ...state, snapshot: { ...state.snapshot, samples: ids.map(id => ({ id, label: 'Sample ' + id })) } },
              onPreview: request,
            })
          : createElement(EnrichmentReviewConsole, {
              scopeKey: 'shop', state: revision === undefined ? state : {
                ...state, page: { ...state.page, revision, items: state.page.items.map(item => ({
                  ...item, original: null, availability: 'raw-expired',
                })) },
              },
              canClassify: true, canExport: true, canReview: true,
              definitions: ids.map(version => ({ version, labels: [{ id: 'help', label: 'Support' }] })),
              onClassify: (_, version) => request(version),
              onReview: ({ version, labelId }) => request('review:' + version + ':' + labelId),
              onExport: ({ version }) => request('export:' + version),
              onLoad: offset => request('load:' + offset),
            })));
        window.finish = async ({ failed, index, revision }) => {
          const [call] = pending.splice(index, 1);
          window.IS_REACT_ACT_ENVIRONMENT = true;
          try {
            await act(async () => {
              if (failed) call.reject(new Error('Old request failed'));
              else call.resolve(state.snapshot
                ? { status: 'evaluated', value: revision, reason: 'sample result' }
                : { ...state.page, revision });
            });
          } finally {
            window.IS_REACT_ACT_ENVIRONMENT = false;
          }
        };
      `,
    },
    bundle: true,
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"development"' },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.route("http://localhost/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<main></main>" }),
    );
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: outputFiles[0].text });
    const render = (...ids) => page.evaluate((options) => window.renderOptions(options), ids);
    const replacePage = (revision) =>
      page.evaluate((value) => window.renderOptions(["b"], value), revision);
    const finish = (failed, index = 0, revision = 99) =>
      page.evaluate((response) => window.finish(response), { failed, index, revision });
    const select = page.getByLabel(experiment ? "Server-owned sample" : "Definition version");
    const action = page.getByRole("button", {
      name: experiment ? "Preview sample" : /^Classify with/,
    });
    const result = page.getByText(experiment ? /99 · sample result/ : /Revision 99/);
    const approve = page.getByRole("button", { name: "Approve label" });
    const exportLabels = page.getByRole("button", { name: "Export reviewed labels" });
    await render();
    await expect(action).toBeDisabled();
    if (!experiment) {
      await page.getByLabel("Audit reason").fill("Reviewed");
      await expect(approve).toHaveCount(0);
      await expect(exportLabels).toBeDisabled();
    }
    await render("a", "b");
    await expect(select).toHaveValue("a");
    await expect(action).toBeEnabled();
    await action.click();
    assert.deepEqual(await page.evaluate(() => window.calls), ["a"]);
    await render("b");
    if (experiment) {
      await expect(action).toBeEnabled();
      await action.click();
      await finish(false, 1);
      await expect(result).toBeVisible();
      await finish(false, 0, 42);
    } else {
      await expect(action).toBeDisabled();
      await finish(false, 0, 42);
      await expect(page.getByText(/Revision 42/)).toHaveCount(0);
      await expect(action).toBeDisabled();
      await finish(false);
      await expect(action).toBeEnabled();
    }
    await expect(result).toBeVisible();
    await render("a", "b");
    await expect(select).toHaveValue("b");
    await select.selectOption("a");
    await render("b", "a");
    await expect(select).toHaveValue("a");
    await action.click();
    await render();
    await render("a");
    await finish(false, 0, 73);
    await expect(page.getByText(experiment ? /73 · sample result/ : /Revision 73/)).toHaveCount(0);
    const reload = page.getByRole("button", { name: "Reload", exact: true });
    if (!experiment) {
      await replacePage(98);
      await expect(action).toBeDisabled();
      await expect(reload).toBeDisabled();
      await finish(false, 0, 98);
      await expect(page.getByText(/Revision 98/)).toBeVisible();
      await expect(page.getByText("Original input")).toHaveCount(0);
      await expect(exportLabels).toBeEnabled();
      await render("a");
    }
    await action.click();
    await render();
    await render("a");
    await finish(true);
    if (!experiment) {
      await expect(action).toBeDisabled();
      await finish(true);
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(action).toBeDisabled();
      await expect(exportLabels).toBeDisabled();
      await reload.click();
      await replacePage(100);
      await expect(reload).toBeDisabled();
      await finish(false, 0, 100);
      await expect(page.getByText(/Revision 100/)).toBeVisible();
      await expect(page.getByText("Original input")).toHaveCount(0);
      await expect(exportLabels).toBeEnabled();
    }
    await expect(page.getByRole("alert")).toHaveCount(0);
    await render("c");
    await expect(select).toHaveValue("c");
    await action.click();
    const calls = await page.evaluate(() => window.calls);
    assert.deepEqual(
      calls,
      experiment
        ? ["a", "b", "a", "a", "c"]
        : ["a", "load:0", "a", "load:0", "a", "load:0", "load:0", "c"],
    );
    await finish(false);
    await expect(result).toBeVisible();
    if (experiment) {
      await render("c", "d");
      await action.click();
      await finish(true);
      await select.selectOption("d");
      await expect(page.getByRole("alert")).toHaveText("Old request failed");
      await render("c");
      await expect(select).toHaveValue("c");
      await expect(page.getByRole("alert")).toHaveText("Old request failed");
      await action.click();
      await finish(false);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(result).toBeVisible();
    } else {
      await page.getByLabel("Review evidence").fill("Source verified");
      await approve.click();
      await render("d");
      await finish(false, 0, 45);
      await expect(result).toBeVisible();
      await finish(false, 0, 103);
      await expect(page.getByText(/Revision 103/)).toBeVisible();
      await exportLabels.click();
      await render("e");
      await finish(false);
      await finish(false, 0, 104);
      await exportLabels.click();
      await finish(false);
      await render("f");
      await finish(true);
      await expect(page.getByText(/Revision 104/)).toBeVisible();
      await finish(false, 0, 105);
      await expect(page.getByText(/Revision 105/)).toBeVisible();
      await expect(page.getByLabel("Exported reviewed labels")).toHaveCount(0);
      await page.getByRole("button", { name: "Next page" }).click();
      await finish(false, 0, 100);
      await page.getByLabel("Review evidence").fill("Second page verified");
      await approve.click();
      await finish(false, 0, 101);
      await render("g");
      await finish(true);
      await expect(page.getByText(/Revision 100/)).toBeVisible();
      await expect(action).toBeDisabled();
      await replacePage(105);
      await finish(false, 0, 106);
      await expect(page.getByText(/Revision 105/)).toBeVisible();
      await expect(page.getByText("Original input")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "First page" })).toHaveCount(0);
      await expect(exportLabels).toBeDisabled();
      await reload.click();
      await finish(false, 0, 107);
      await expect(page.getByText(/Revision 107/)).toBeVisible();
      await expect(action).toBeEnabled();
      assert.deepEqual(await page.evaluate(() => window.calls.slice(8)), [
        "review:c:help",
        "load:0",
        "export:d",
        "load:0",
        "export:e",
        "load:0",
        "load:0",
        "load:20",
        "review:f:help",
        "load:20",
        "load:20",
        "load:0",
      ]);
    }
    await render();
    await expect(action).toBeDisabled();
    if (experiment) await expect(result).toHaveCount(0);
    else await expect(page.getByRole("button", { name: "Export reviewed labels" })).toBeDisabled();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
