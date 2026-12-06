const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");

const { chromium, expect } = createRequire(resolve(__dirname, "../../../docs/package.json"))(
  "@playwright/test",
);
const { build } = createRequire(require.resolve("tsup"))("esbuild");

const targetA = { label: "Target A", subject: { id: "a", verified: true }, episodeId: "episode" };
const targetB = { label: "Target B", subject: { id: "b", verified: true }, episodeId: "episode" };

async function main() {
  const props = JSON.parse(readFileSync(0, "utf8"));
  const scenario = process.argv[2];
  const evidenceDir = process.env.CROCO_ACTIVATION_PREVIEW_EVIDENCE;
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { act, createElement, Fragment, startTransition, useLayoutEffect, useState } from "react";
        import { flushSync } from "react-dom";
        import { createRoot } from "react-dom/client";
        import { ActivationGuideConsole } from "../libs/ActivationGuideConsole";

        const root = createRoot(document.querySelector("main"));
        const pending = [];
        window.requests = [];
        const onPreview = (request) => {
          window.requests.push(request);
          return new Promise((resolve, reject) => pending.push({ resolve, reject }));
        };
        window.renderGuide = (props) => {
          flushSync(() => root.render(createElement(ActivationGuideConsole, { ...props, onPreview })));
        };
        window.settlePreview = async (index, progress) => {
          window.IS_REACT_ACT_ENVIRONMENT = true;
          try {
            await act(async () => {
              if (typeof progress === "number") {
                pending[index].resolve({ progress, threshold: 10, status: "in_progress" });
              } else {
                pending[index].reject(new Error(progress));
              }
            });
          } finally {
            window.IS_REACT_ACT_ENVIRONMENT = false;
          }
        };

        let transitionArmed = false;
        function YieldDuringTransition() {
          if (!transitionArmed) return null;
          transitionArmed = false;
          queueMicrotask(() => {
            window.commits.push("original request resolved");
            pending[0].resolve({ progress: 7, threshold: 10, status: "in_progress" });
          });
          // Exhaust this render slice before React reaches the console.
          const deadline = performance.now() + 60;
          while (performance.now() < deadline) {}
          return null;
        }

        function ConcurrentHost({ props, first, second }) {
          const [target, setTarget] = useState(first);
          window.switchConcurrently = () => startTransition(() => setTarget(second));
          useLayoutEffect(() => {
            window.commits.push([
              target.label,
              document.querySelector("[role=status]")?.textContent ?? null,
            ]);
            if (target === second) setTarget(first);
          }, [target]);
          return createElement(
            Fragment,
            null,
            target === second ? createElement(YieldDuringTransition) : null,
            createElement(ActivationGuideConsole, { ...props, targets: [target], onPreview }),
          );
        }
        window.renderConcurrentGuide = ({ props, first, second }) => {
          window.commits = [];
          transitionArmed = true;
          flushSync(() => root.render(createElement(ConcurrentHost, { props, first, second })));
        };
      `,
      resolveDir: __dirname,
    },
    bundle: true,
    write: false,
    define: { "process.env.NODE_ENV": '"development"' },
  });

  const browser = await chromium.launch();
  try {
    const viewport =
      scenario === "selection" ? { width: 390, height: 840 } : { width: 1100, height: 900 };
    const page = await browser.newPage({
      viewport,
      ...(evidenceDir ? { recordVideo: { dir: evidenceDir, size: viewport } } : {}),
    });
    page.setDefaultTimeout(3_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type())) errors.push(message.text());
    });
    await page.setContent("<main></main>");
    await page.addScriptTag({ content: outputFiles[0].text });

    const render = (targets, changes = {}) =>
      page.evaluate((next) => window.renderGuide(next), { ...props, targets, ...changes });
    const settle = (index, progress) =>
      page.evaluate(
        ([requestIndex, result]) => window.settlePreview(requestIndex, result),
        [index, progress],
      );
    const target = page.getByRole("combobox", { name: "Target", exact: true });
    const preview = page.getByRole("button", { name: "Preview", exact: true });
    const status = page.getByRole("status");

    if (scenario === "replacement") {
      await render([targetA]);
      await preview.click();
      await settle(0, 7);
      await expect(status).toHaveText("7 of 10 · in_progress", { timeout: 1_000 });

      await render([targetB]);
      await expect(target.locator("option:checked")).toHaveText("Target B", { timeout: 1_000 });
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await preview.click();
      await settle(1, 2);
      await expect(status).toHaveText("2 of 10 · in_progress", { timeout: 1_000 });

      const nextEpisode = { ...targetB, episodeId: "next-episode" };
      await render([nextEpisode]);
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await preview.click();
      await settle(2, 5);
      await expect(status).toHaveText("5 of 10 · in_progress", { timeout: 1_000 });
      assert.equal(await page.evaluate(() => window.requests[2].episodeId), "next-episode");
    } else if (scenario === "selection") {
      await render([targetA, targetB]);
      await target.selectOption({ label: "Target B" });
      await preview.press("Enter");
      await settle(0, 2);
      const renamed = { ...targetB, label: "Renamed target B" };
      await render([renamed, targetA]);
      await expect(target.locator("option:checked")).toHaveText(renamed.label, { timeout: 1_000 });
      await expect(status).toHaveText("2 of 10 · in_progress", { timeout: 1_000 });

      const alias = { ...targetB, label: "Another label for target B" };
      await render([renamed, alias, targetA]);
      await target.selectOption({ label: alias.label });
      await expect(target.locator("option:checked")).toHaveText(alias.label, { timeout: 1_000 });
      await render([targetA, { ...alias }, renamed]);
      await expect(target.locator("option:checked")).toHaveText(alias.label, { timeout: 1_000 });
      await expect(status).toHaveText("2 of 10 · in_progress", { timeout: 1_000 });

      await render([targetA]);
      await expect(target.locator("option:checked")).toHaveText("Target A", { timeout: 1_000 });
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await render([]);
      await expect(target).toHaveCount(0, { timeout: 1_000 });
      await expect(preview).toBeDisabled({ timeout: 1_000 });
      await expect(page.getByText("No verified preview targets")).toBeVisible({ timeout: 1_000 });
    } else if (scenario === "concurrent") {
      await page.evaluate((input) => window.renderConcurrentGuide(input), {
        props,
        first: targetA,
        second: targetB,
      });
      await preview.click();
      await expect(preview).toBeDisabled({ timeout: 1_000 });
      await page.evaluate(() => window.switchConcurrently());
      await expect
        .poll(() => page.evaluate(() => window.commits), { timeout: 2_000 })
        .toEqual([
          ["Target A", null],
          "original request resolved",
          ["Target B", null],
          ["Target A", null],
        ]);
      await expect(preview).toBeEnabled({ timeout: 1_000 });
    } else {
      await render([targetA]);
      await preview.click();
      await expect(preview).toBeDisabled({ timeout: 1_000 });
      await render([targetB]);
      await expect(preview).toBeEnabled({ timeout: 1_000 });
      await preview.click();
      await render([targetA]);
      await preview.click();
      await render([targetB]);
      await render([targetA]);
      await preview.click();
      await settle(0, 7);
      await settle(1, "Superseded target failed");
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await expect(preview).toBeDisabled({ timeout: 1_000 });
      await settle(3, 3);
      await expect(status).toHaveText("3 of 10 · in_progress", { timeout: 1_000 });
      await settle(2, "Superseded attempt for the same target failed");
      await expect(status).toHaveText("3 of 10 · in_progress", { timeout: 1_000 });

      await preview.click();
      const asOf = "2026-09-29T00:00:00Z";
      await render([targetA], { asOf });
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await expect(preview).toBeEnabled({ timeout: 1_000 });
      await preview.click();
      await settle(4, 8);
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await expect(preview).toBeDisabled({ timeout: 1_000 });
      await settle(5, "Current preview failed");
      await expect(status).toHaveText("Current preview failed", { timeout: 1_000 });
      await expect(preview).toBeEnabled({ timeout: 1_000 });
      await preview.click();
      await settle(6, 4);
      await expect(status).toHaveText("4 of 10 · in_progress", { timeout: 1_000 });
      assert.equal(await page.evaluate(() => window.requests[6].asOf), asOf);

      await preview.click();
      const access = {
        ...props.access,
        scope: { ...props.access.scope, tenantId: "other-tenant" },
      };
      await render([targetA], { asOf, access });
      await settle(7, 9);
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await preview.click();
      await settle(8, 5);
      await expect(status).toHaveText("5 of 10 · in_progress", { timeout: 1_000 });

      const definition = { ...props.definition, version: "v2" };
      await render([targetA], { asOf, access, definition });
      await expect(status).toHaveCount(0, { timeout: 1_000 });
      await expect(preview).toBeEnabled({ timeout: 1_000 });
    }

    assert.deepEqual(
      await page.evaluate(() => window.requests.map((request) => request.subject.id)),
      {
        replacement: ["a", "b", "b"],
        selection: ["b"],
        concurrent: ["a"],
        "in-flight": ["a", "b", "a", "a", "a", "a", "a", "a", "a"],
      }[scenario],
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    assert.deepEqual(errors, []);
    if (evidenceDir)
      await page.screenshot({ path: resolve(evidenceDir, `${scenario}.png`), fullPage: true });
    await page.close();
    if (evidenceDir) await page.video().saveAs(resolve(evidenceDir, `${scenario}.webm`));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
