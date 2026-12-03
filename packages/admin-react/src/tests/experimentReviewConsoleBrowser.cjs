const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");

const { chromium } = createRequire(resolve(__dirname, "../../../docs/package.json"))(
  "@playwright/test",
);
const { build } = createRequire(require.resolve("tsup"))("esbuild");

async function main() {
  const fixtures = JSON.parse(readFileSync(0, "utf8"));
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { flushSync } from "react-dom";
        import { createRoot } from "react-dom/client";
        import { ExperimentReviewConsole } from "../libs/ExperimentReviewConsole";

        const root = createRoot(document.querySelector("main"));
        window.renderReview = (snapshot) => {
          const state = {
            kind: "ready",
            snapshot: { ...snapshot, generatedAt: new Date(snapshot.generatedAt) },
            grantedPermissions: ["experiments:read"],
            actions: [],
          };
          flushSync(() => root.render(createElement(ExperimentReviewConsole, { state })));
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
    for (const { snapshot, reorderedSnapshot, rows: expectedRows } of fixtures) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (["warning", "error"].includes(message.type())) errors.push(message.text());
      });
      await page.setContent("<main></main>");
      await page.addScriptTag({ content: outputFiles[0].text });
      await page.evaluate((initial) => window.renderReview(initial), snapshot);

      const rows = page.getByRole("region", { name: "Slices", exact: true }).getByRole("listitem");
      assert.deepEqual(await rows.allTextContents(), expectedRows);
      await rows.evaluateAll((elements) => {
        window.originalRows = elements;
      });

      const reversed = reorderedSnapshot ?? {
        ...snapshot,
        slices: { ...snapshot.slices, cells: snapshot.slices.cells.toReversed() },
      };
      await page.evaluate((next) => window.renderReview(next), reversed);
      assert.deepEqual(await rows.allTextContents(), expectedRows.toReversed());
      assert.equal(
        await rows.evaluateAll((elements) =>
          elements.every((row, index) => row === window.originalRows[elements.length - index - 1]),
        ),
        true,
        "Each slice must retain its DOM node after reordering",
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
