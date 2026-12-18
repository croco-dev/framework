import { defineConfig } from "@playwright/test";
import { cpSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupIsolatedBuildRoot } from "./playwright.global-teardown";

const isolatedBuildRoot = mkdtempSync(join(tmpdir(), "croco-docs-playwright-"));
process.env.CROCO_DOCS_PLAYWRIGHT_ROOT = isolatedBuildRoot;
process.once("exit", cleanupIsolatedBuildRoot);
cpSync(join(import.meta.dirname, "src"), join(isolatedBuildRoot, "src"), { recursive: true });
cpSync(join(import.meta.dirname, "public"), join(isolatedBuildRoot, "public"), { recursive: true });
symlinkSync(
  join(import.meta.dirname, "node_modules"),
  join(isolatedBuildRoot, "node_modules"),
  process.platform === "win32" ? "junction" : "dir",
);

export default defineConfig({
  globalTeardown: "./playwright.global-teardown.ts",
  outputDir: join(isolatedBuildRoot, "test-results"),
  testDir: "./e2e",
  use: {
    baseURL: "http://127.0.0.1:4321",
  },
  webServer: {
    // Astro 7's dev server compiles its app while syncing the ~7000 API pages and gives up after 60 seconds on
    // slower runners, so the site is built and served from the isolated root instead.
    command:
      "pnpm --workspace-root turbo run docs:api:model --env-mode=loose --output-logs=errors-only && pnpm exec astro build && pnpm exec astro preview --host 127.0.0.1 --port 4321",
    // Astro 7 may detach `astro preview` into the background; keep it in the foreground so Playwright stops it.
    env: { ASTRO_PREVIEW_BACKGROUND: "0", CROCO_DOCS_BUILD_ROOT: isolatedBuildRoot },
    reuseExistingServer: false,
    timeout: 900_000,
    url: "http://127.0.0.1:4321/en/",
  },
});
