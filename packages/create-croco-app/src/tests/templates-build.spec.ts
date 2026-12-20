import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { assert, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderHandlebars } from "../helpers/fs.js";
import { getSaasProviderPackageDependencyRange } from "../saas-provider-profiles.js";

const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../templates");
const FIXTURE_TEMPLATES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../test-fixtures",
  "templates",
);
const FIXTURE_TEMPLATE_NAMES = new Set(["container-fullstack", "ssr-lambda"]);

describe.each([
  {
    name: "SaaS",
    path: join(TEMPLATES_DIR, "saas/apps/api-server/src/inMemoryAdapters.ts"),
    exposeRepository: false,
  },
  {
    name: "quick-start-lambda",
    path: join(
      TEMPLATES_DIR,
      "../../../examples/quick-start-lambda/src/integrations/inMemoryMetering.ts",
    ),
    exposeRepository: true,
  },
])("$name in-memory meter repository replay", ({ path, exposeRepository }) => {
  it("keeps the first record per tenant, meter and idempotency key across overlapping batches", async () => {
    const exports: Record<string, unknown> = {};
    const source = readFileSync(path, "utf8");
    const compiled = transpileModule(
      exposeRepository ? `${source}\nexport { InMemoryMeterRepository };` : source,
      {
        compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
      },
    );
    runInNewContext(compiled.outputText, {
      exports,
      require: (specifier: string) => {
        if (specifier === "@croco/metering-core") return { MeterRepository: class {} };
        if (specifier === "@croco/execution-core" || specifier === "./problems") return {};
        throw new Error(`Unexpected adapter import: ${specifier}`);
      },
    });
    type RecordFixture = {
      id: string;
      tenantId: string;
      meterId: string;
      idempotencyKey: string;
      value: number;
      timestamp: Date;
    };
    const Repository = exports.InMemoryMeterRepository as new () => {
      readonly replayContract: string;
      readonly usageRecords: RecordFixture[];
      saveUsageRecords(records: RecordFixture[]): Promise<void>;
    };
    const repository = new Repository();
    const first: RecordFixture = {
      id: "first",
      tenantId: "tenant-1",
      meterId: "api_calls",
      idempotencyKey: "request-1",
      value: 2,
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    };
    const next = { ...first, id: "next", idempotencyKey: "request-2", value: 3 };
    const otherTenant = { ...first, id: "other-tenant", tenantId: "tenant-2" };
    const otherMeter = { ...first, id: "other-meter", meterId: "storage" };

    await repository.saveUsageRecords([first, first]);
    await Promise.all([
      repository.saveUsageRecords([{ ...first, id: "replay", value: 99 }, next]),
      repository.saveUsageRecords([next, otherTenant, otherMeter]),
    ]);

    expect(repository.replayContract).toBe("idempotent");
    expect(repository.usageRecords).toEqual([first, next, otherTenant, otherMeter]);
  });
});

describe.each(["lambda"] as const)("SaaS %s async host bootstrap", (entry) => {
  function loadEntry(createCrocoApp: ReturnType<typeof vi.fn>) {
    const host = vi.fn(async () => "response");
    const createHost = vi.fn(() => host);
    const exports: Record<string, unknown> = {};
    const source = readFileSync(
      templatePath("saas", "apps", "api-server", "src", `${entry}.ts`),
      "utf8",
    );
    const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } });
    runInNewContext(compiled.outputText, {
      exports,
      require: (specifier: string) => {
        if (specifier === "./app") return { createCrocoApp };
        if (specifier === "@croco/preset-lambda") return { createLambdaHost: createHost };
        if (specifier === "@croco/preset-cloudflare")
          return { createCloudflareWorkersHost: createHost };
        if (specifier === "@croco/telemetry-sdk-node")
          return { TELEMETRY_RUNTIME_TOKEN: Symbol("telemetry") };
        throw new Error(`Unexpected host entry import: ${specifier}`);
      },
    });
    const callback =
      entry === "lambda"
        ? (exports.handler as (...args: unknown[]) => Promise<unknown>)
        : (exports.default as { fetch: (...args: unknown[]) => Promise<unknown> }).fetch;
    return { callback, createHost, host };
  }

  it("waits for one asynchronous provider graph before dispatching concurrent requests", async () => {
    let resolveApp: (app: object) => void = () => undefined;
    const createCrocoApp = vi.fn(
      () =>
        new Promise<object>((resolve) => {
          resolveApp = resolve;
        }),
    );
    const { callback, createHost, host } = loadEntry(createCrocoApp);
    expect(createCrocoApp).not.toHaveBeenCalled();

    const first = callback("request", {}, {});
    const second = callback("request", {}, {});
    expect(createCrocoApp).toHaveBeenCalledOnce();
    expect(createCrocoApp).toHaveBeenCalledWith({
      hostPlatform: entry === "lambda" ? "lambda" : "cloudflare-workers",
    });
    expect(createHost).not.toHaveBeenCalled();
    resolveApp({
      getHono: () => ({}),
      applicationRuntime: {
        get: () => ({ forceFlush: vi.fn() }),
        bindHostCallback: (callback: unknown) => callback,
      },
    });
    await expect(Promise.all([first, second])).resolves.toEqual(["response", "response"]);
    expect(createHost).toHaveBeenCalledOnce();
    expect(host).toHaveBeenCalledTimes(2);
  });

  it("preserves and caches unsupported provider bootstrap failure without dispatch", async () => {
    const failure = Object.assign(new Error("Provider composition is documentation-only"), {
      code: "CROCO_SAAS_PROFILE_RUNTIME_UNAVAILABLE",
    });
    const createCrocoApp = vi.fn(async () => {
      throw failure;
    });
    const { callback, createHost } = loadEntry(createCrocoApp);

    await expect(callback("request", {}, {})).rejects.toBe(failure);
    await expect(callback("request", {}, {})).rejects.toBe(failure);
    expect(createCrocoApp).toHaveBeenCalledOnce();
    expect(createHost).not.toHaveBeenCalled();
  });
});
const GENERATED_API_DI_GRAPH_SCRIPT =
  "cross-env NODE_OPTIONS=--import=tsx croco di graph --module src/app.ts --bootstrap createCrocoApp --roots createCrocoDiGraphRoots --write ../../.croco/build/di-graph.manifest.json";
const GENERATED_SAAS_API_DI_GRAPH_SCRIPT =
  "pnpm di:generate && cross-env NODE_OPTIONS=--import=tsx croco di graph --module src/app.ts --bootstrap createCrocoDiGraphApplication --roots createCrocoDiGraphRoots --write ../../.croco/build/di-graph.manifest.json";
const ROOT_PACKAGE_JSON = join(TEMPLATES_DIR, "..", "..", "..", "package.json");
const REPOSITORY_ROOT = join(TEMPLATES_DIR, "..", "..", "..");

function templatePath(template: string, ...paths: string[]): string {
  const templatesDir = FIXTURE_TEMPLATE_NAMES.has(template) ? FIXTURE_TEMPLATES_DIR : TEMPLATES_DIR;

  return join(templatesDir, template, ...paths);
}

function checkFileExists(template: string, ...paths: string[]) {
  const fullPath = templatePath(template, ...paths);

  expect(existsSync(fullPath), `Missing: ${fullPath}`).toBe(true);
}

function checkDirectoryExists(template: string, ...paths: string[]) {
  const fullPath = templatePath(template, ...paths);

  expect(existsSync(fullPath), `Missing: ${fullPath}`).toBe(true);
  expect(statSync(fullPath).isDirectory(), `Not a directory: ${fullPath}`).toBe(true);
}

function checkFileContains(template: string, filePath: string[], pattern: string | RegExp) {
  const content = readFileSync(templatePath(template, ...filePath), "utf-8");

  expect(content).toMatch(pattern);
}

function checkFileDoesNotContain(template: string, filePath: string[], pattern: string | RegExp) {
  const content = readFileSync(templatePath(template, ...filePath), "utf-8");

  expect(content).not.toMatch(pattern);
}

function readJsonTemplate(template: string, ...paths: string[]): Record<string, unknown> {
  const content = readFileSync(templatePath(template, ...paths), "utf-8");

  return JSON.parse(content);
}

function checkConsoleWebManifestDependency(template: string, packageName: string) {
  const manifest = readJsonTemplate(template, "apps", "console-web", "package.json.hbs");
  const dependencyFields = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.peerDependencies,
    manifest.optionalDependencies,
  ];

  expect(
    dependencyFields.some(
      (dependencies) =>
        dependencies !== null && typeof dependencies === "object" && packageName in dependencies,
    ),
    `${template} apps/console-web/package.json.hbs should declare ${packageName}`,
  ).toBe(true);
}

function listPageFiles(template: string): string[] {
  const pagesDir = templatePath(template, "apps", "console-web", "pages");

  return readdirSync(pagesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).replace(`${pagesDir}/`, ""));
}

function checkSsrRouteComponent(template: string) {
  const routePath = ["apps", "console-web", "pages", "route.ts"];

  checkFileContains(template, routePath, /import Page from ["']\.\/index\/Page["'];/);
  checkFileContains(template, routePath, /type PageRouteDefinition/);
  checkFileContains(template, routePath, /component:\s*Page,/);
  checkFileContains(template, routePath, /satisfies PageRouteDefinition/);
  checkFileDoesNotContain(template, routePath, /import type \{ default as Page/);
  checkFileDoesNotContain(template, routePath, /component:\s*undefined/);
}

function checkSpaBeSplitStructure() {
  checkFileExists("spa-be-split", "sst.config.ts.hbs");
  checkFileExists("spa-be-split", "sst-env.d.ts");
  checkFileExists("spa-be-split", "apps", "api-server", "package.json.hbs");
  readJsonTemplate("spa-be-split", "apps", "api-server", "package.json.hbs");
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "app.ts"],
    /@croco\/transports-http/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "app.ts"],
    /globalFilters:\s*\[HttpExceptionFilter\]/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "node-application.ts"],
    /createCrocoApp/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "node-application.ts"],
    /TelemetryRuntime/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "node-application.ts"],
    /createNodeHost/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "node-application.ts"],
    /forceFlush\(\)[\s\S]*shutdown\(\)[\s\S]*disposeApplicationRuntime\(\)/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "tests", "node-lifecycle.spec.ts"],
    /preserves a host start failure[\s\S]*preserves a host close failure/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "lambda.ts"],
    /export const handler/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "lambda.ts"],
    /createLambdaHost\([\s\S]*flush:[\s\S]*flush\.outcome === "failed"[\s\S]*flush\.outcome === "unsupported"/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "app.ts"],
    /createApplicationRuntime/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "env.ts"],
    /InvalidEnvironmentProblem/,
  );
  checkFileDoesNotContain(
    "spa-be-split",
    ["apps", "api-server", "src", "env.ts"],
    /\b(?:metrics|logs)\s*:/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "problems.ts"],
    /ProblemCategory/,
  );
  checkFileContains("spa-be-split", ["apps", "api-server", "src", "users.ts"], /Repository/);
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "users.ts"],
    /KeyedRepositoryResult/,
  );
  checkFileContains("spa-be-split", ["apps", "api-server", "src", "users.ts"], /RetryTemplate/);
  checkFileContains("spa-be-split", ["apps", "api-server", "src", "users.ts"], /EventPublisher/);
  checkFileContains("spa-be-split", ["apps", "api-server", "src", "users.ts"], /InMemoryEventBus/);
  checkFileExists("spa-be-split", "apps", "console-web", "package.json.hbs");
  checkConsoleWebManifestDependency("spa-be-split", "@croco/frontend-vite");
  checkFileExists("spa-be-split", "apps", "console-web", "src", "main.tsx");
  checkFileExists("spa-be-split", "apps", "console-web", "vite.config.ts.hbs");
  checkFileExists("spa-be-split", "apps", "console-web", "vitest.config.ts");
  checkFileExists("spa-be-split", "apps", "console-web", "public", "mockServiceWorker.js");
  checkFileExists("spa-be-split", "apps", "console-web", "src", "tests", "ProblemNotice.spec.tsx");
  checkFileExists("spa-be-split", "apps", "console-web", "src", "test", "browser.ts");
  checkFileExists("spa-be-split", "apps", "console-web", "src", "test", "server.ts");
  checkFileExists("spa-be-split", "playwright.config.ts");
  checkFileExists("spa-be-split", "tests", "journeys", "create-user.spec.ts");
  checkFileExists("spa-be-split", "tests", "journeys", "problem-rendering.spec.ts");
  checkFileExists("spa-be-split", ".github", "workflows", "browser-tests.yml");
  checkFileContains(
    "spa-be-split",
    [".github", "workflows", "browser-tests.yml"],
    /contracts:[\s\S]*pnpm contract:verify[\s\S]*component:[\s\S]*needs: contracts[\s\S]*journey:[\s\S]*needs: contracts/,
  );
  checkFileContains(
    "spa-be-split",
    [".github", "workflows", "browser-tests.yml"],
    /permissions:\n  contents: read/,
  );
  checkFileContains(
    "spa-be-split",
    [".github", "workflows", "browser-tests.yml"],
    /actions\/checkout@[0-9a-f]{40}[\s\S]*persist-credentials: false/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "console-web", "src", "api", "client.ts"],
    /handleJsonResponse/,
  );

  for (const directory of ["service", "domain", "datasource", "feature", "page", "ui"]) {
    checkDirectoryExists("spa-be-split", "libs", "sample-domain", directory);
  }

  checkFileExists("spa-be-split", "libs", "shared", "provider-rpc", "package.json.hbs");
  checkFileExists("spa-be-split", "libs", "shared", "provider-rpc", "tsconfig.json.hbs");
  checkFileExists(
    "spa-be-split",
    "libs",
    "shared",
    "provider-rpc",
    "src",
    ".croco-rpc-codegen.json",
  );

  const rootPackageJson = readJsonTemplate("spa-be-split", "package.json.hbs");
  expect(rootPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      dev: "turbo dev",
      "dev:api": expect.any(String),
      "dev:web": expect.any(String),
      "dev:smoke": expect.stringMatching(/api-server dev:smoke[\s\S]*console-web dev:smoke/),
      "contract:check": expect.stringMatching(
        /croco-rpc-codegen[\s\S]*--check[\s\S]*--strict-schemas/,
      ),
      "contract:snapshot": expect.stringMatching(
        /^croco contracts check[\s\S]*--strict-schemas[\s\S]*--json --out contract-graph\.snapshot\.json$/,
      ),
      "contract:diff": expect.stringMatching(
        /^croco contracts diff --baseline contract-graph\.snapshot\.json[\s\S]*--controllers[\s\S]*--strict-schemas$/,
      ),
      "contract:coverage": expect.stringMatching(
        /^croco contracts check[\s\S]*--strict-schemas[\s\S]*--json --out contract-graph\.coverage\.json$/,
      ),
      "project-map:write": expect.stringMatching(
        /^croco project map[\s\S]*--out croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "project-map:check": expect.stringMatching(
        /^croco project map[\s\S]*--check --manifest croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "contract:verify": expect.stringMatching(
        /^pnpm contract:diff && pnpm contract:check && pnpm project-map:check && pnpm contract:openapi:check && pnpm contract:client:check$/,
      ),
      "ci:contracts": "pnpm contract:verify",
      "di:graph": "pnpm --filter {{scope}}/api-server di:graph",
      "di:check": "croco di check .croco/build/di-graph.manifest.json",
      "di:assert": "node scripts/assert-di-graph.mjs .croco/build/di-graph.manifest.json",
      doctor: "croco doctor --json",
      "di:verify": expect.stringMatching(
        /^pnpm di:check && pnpm di:assert && pnpm project-map:check && pnpm doctor$/,
      ),
      "contract:openapi": expect.stringMatching(
        /^pnpm contract:check &&[\s\S]*croco-openapi-spec[\s\S]*--strict-schemas[\s\S]*--manifest-bundle \.croco\/manifest$/,
      ),
      "contract:client": expect.stringMatching(
        /^pnpm contract:check &&[\s\S]*croco-rpc-codegen[\s\S]*--strict-schemas[\s\S]*--problem-runtime frontend-problems --manifest-bundle \.croco\/manifest[\s\S]*provider-rpc typecheck$/,
      ),
      "contract:openapi:check": expect.stringMatching(/croco-openapi-spec[\s\S]*--output-check$/),
      "test:browser:install": expect.stringContaining("console-web test:browser:install"),
      "test:component": expect.stringContaining("console-web test:component"),
      "test:journey": "playwright test",
      "test:ci": "pnpm test:component && pnpm test:journey",
      "contract:client:check": expect.stringMatching(
        /croco-rpc-codegen[\s\S]*--output-check[\s\S]*provider-rpc typecheck$/,
      ),
      codegen: "pnpm project-map:write && pnpm contract:openapi && pnpm contract:client",
      lint: "biome lint .",
      test: "turbo test",
    }),
    devDependencies: expect.objectContaining({
      "@croco/cli": "workspace:*",
      "@croco/openapi-spec": "workspace:*",
      "@croco/rpc-codegen": "workspace:*",
    }),
  });
  const apiPackageJson = readJsonTemplate("spa-be-split", "apps", "api-server", "package.json.hbs");
  expect(apiPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "di:graph": `pnpm di:generate && ${GENERATED_API_DI_GRAPH_SCRIPT}`,
      "di:generate": "tsx scripts/generate-di.ts",
      "dev:smoke": "pnpm di:generate && tsx src/dev-smoke.ts",
      test: "pnpm di:generate && vitest run",
    }),
    devDependencies: expect.objectContaining({
      "cross-env": "^10.1.0",
      vitest: expect.any(String),
    }),
    dependencies: expect.objectContaining({
      "@croco/events-core": "workspace:*",
      "@croco/events-inmemory": "workspace:*",
      "@croco/framework-module": "workspace:*",
      "@croco/preset-lambda": "workspace:*",
      "@croco/preset-node": "workspace:*",
      "@croco/problems-core": "workspace:*",
      "@croco/repository-core": "workspace:*",
      "@croco/retry-core": "workspace:*",
      "@croco/telemetry-api": "workspace:*",
      "@croco/telemetry-sdk-node": "workspace:*",
      zod: expect.any(String),
    }),
  });
  const consolePackageJson = readJsonTemplate(
    "spa-be-split",
    "apps",
    "console-web",
    "package.json.hbs",
  );
  expect(consolePackageJson).toMatchObject({
    dependencies: expect.objectContaining({
      "@croco/frontend-problems": "workspace:*",
      "{{scope}}/provider-rpc": "workspace:*",
    }),
  });
  const rpcPackageJson = readJsonTemplate(
    "spa-be-split",
    "libs",
    "shared",
    "provider-rpc",
    "package.json.hbs",
  );
  expect(rpcPackageJson).toMatchObject({
    main: "./src/index.ts",
    types: "./src/index.ts",
    scripts: expect.objectContaining({
      typecheck: "tsc --noEmit",
    }),
    dependencies: expect.objectContaining({
      "@croco/frontend-problems": "workspace:*",
      "@croco/problems-core": "workspace:*",
      "@tanstack/react-query": expect.any(String),
    }),
  });
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "tests", "app.spec.ts"],
    /createCrocoApp/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "tests", "app.spec.ts"],
    /starter\/user-not-found/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "app.ts"],
    /export function createCrocoApp/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "controllers", "UserController.ts"],
    /@Get\(getUserRoute\)/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "controllers", "UserController.ts"],
    /@Body\(createUserRoute\)/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "controllers", "UserController.ts"],
    /Promise<RouteResponse<typeof listUsersRoute>>/,
  );
  checkFileContains(
    "spa-be-split",
    ["apps", "api-server", "src", "controllers", "userSchemas.ts"],
    /defineRouteContract/,
  );
  checkFileExists("spa-be-split", "pnpm-workspace.yaml.hbs");
  checkFileContains("spa-be-split", ["README.md.hbs"], /운영형 앱 스타터/);
  checkFileContains("spa-be-split", ["README.md.hbs"], /비범위/);
  checkFileContains("spa-be-split", ["README.md.hbs"], /HttpExceptionFilter/);
  checkFileContains("spa-be-split", ["README.md.hbs"], /TelemetryRuntime\.forceFlush/);
}

function checkBlankLintContract() {
  const rootPackageJson = readJsonTemplate("blank", "package.json.hbs");

  expect(rootPackageJson).toMatchObject({
    scripts: expect.objectContaining({ lint: "biome lint ." }),
    devDependencies: expect.objectContaining({ "@biomejs/biome": "2.3.12" }),
  });
  expect(rootPackageJson.scripts).not.toHaveProperty("check");
  expect(rootPackageJson.scripts).not.toHaveProperty("check:write");
  checkFileExists("blank", "biome.json");
  checkFileContains("blank", ["README.md.hbs"], /pnpm lint/);
  checkFileDoesNotContain("blank", ["README.md.hbs"], /pnpm check/);
}

function checkAdminConsoleStructure() {
  checkFileExists("admin-console", "package.json.hbs");
  checkFileExists("admin-console", "README.md.hbs");
  checkFileExists("admin-console", "apps", "api-server", "src", "admin.ts");
  checkFileExists("admin-console", "apps", "api-server", "src", "app.ts.hbs");
  checkFileExists(
    "admin-console",
    "apps",
    "api-server",
    "src",
    "controllers",
    "AdminController.ts",
  );
  checkFileExists("admin-console", "apps", "api-server", "src", "controllers", "adminSchemas.ts");
  checkFileExists("admin-console", "apps", "api-server", "src", "tests", "AdminConsole.spec.ts");
  checkFileExists("admin-console", "apps", "console-web", "src", "App.tsx.hbs");
  checkFileExists("admin-console", "apps", "console-web", "src", "CreditOperationsDemo.tsx");
  checkFileExists(
    "admin-console",
    "apps",
    "api-server",
    "src",
    "tests",
    "CreditOperations.spec.ts",
  );
  checkFileExists("admin-console", "apps", "console-web", "src", "LifecycleAutomationDemo.tsx");
  checkFileExists("admin-console", "apps", "console-web", "src", "PlanReleaseDemo.tsx");
  checkFileExists("admin-console", "tests", "journeys", "plan-release.spec.ts");
  checkFileExists("admin-console", "apps", "console-web", "src", "TenantWorkspaceDemo.tsx");
  checkFileExists("admin-console", "apps", "console-web", "src", "WebhookReliabilityDemo.tsx");
  checkFileExists("admin-console", "apps", "console-web", "src", "EngagementOperationsDemo.tsx");
  checkFileExists("admin-console", "apps", "api-server", "src", "webhook-smoke.ts");

  const rootPackageJson = readJsonTemplate("admin-console", "package.json.hbs");
  expect(rootPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "admin:smoke": expect.stringMatching(/^pnpm contract:client/),
      "contract:coverage": expect.stringMatching(/contract-graph\.coverage\.json/),
      "project-map:write": expect.stringMatching(
        /croco project map[\s\S]*croco\.project-map\.json --manifest-bundle \.croco\/manifest/,
      ),
      "project-map:check": expect.stringMatching(
        /croco project map[\s\S]*--check[\s\S]*--manifest-bundle \.croco\/manifest/,
      ),
      "contract:verify": expect.stringMatching(
        /contract:diff[\s\S]*contract:openapi:check && pnpm contract:client:check/,
      ),
      "di:graph": "pnpm --filter {{scope}}/api-server di:graph",
      "di:check": "croco di check .croco/build/di-graph.manifest.json",
      "di:assert": "node scripts/assert-di-graph.mjs .croco/build/di-graph.manifest.json",
      doctor: "croco doctor --json",
      "di:verify": expect.stringMatching(
        /^pnpm di:check && pnpm di:assert && pnpm project-map:check && pnpm doctor$/,
      ),
      "contract:client": expect.stringMatching(
        /admin\.ts,users\.ts,problems\.ts[\s\S]*--strict-schemas[\s\S]*--problem-runtime frontend-problems --manifest-bundle \.croco\/manifest/,
      ),
      "contract:openapi:check": expect.stringMatching(/croco-openapi-spec[\s\S]*--output-check$/),
      "contract:client:check": expect.stringMatching(/croco-rpc-codegen[\s\S]*--output-check/),
      codegen: "pnpm project-map:write && pnpm contract:openapi && pnpm contract:client",
      typecheck: "pnpm contract:client && turbo typecheck",
      build: "pnpm contract:client && turbo build",
    }),
  });

  const apiPackageJson = readJsonTemplate(
    "admin-console",
    "apps",
    "api-server",
    "package.json.hbs",
  );
  expect(apiPackageJson).toMatchObject({
    dependencies: expect.objectContaining({
      "@croco/admin-core": "workspace:*",
      "@croco/credits-core": "workspace:*",
      "@croco/webhooks-core": "workspace:*",
    }),
    scripts: expect.objectContaining({
      "di:graph": `pnpm di:generate && ${GENERATED_API_DI_GRAPH_SCRIPT}`,
      "di:generate": "tsx scripts/generate-di.ts",
      "admin:smoke":
        "pnpm di:generate && tsx src/dev-smoke.ts && tsx src/webhook-smoke.ts && vitest run src/tests/CreditOperations.spec.ts",
    }),
    devDependencies: expect.objectContaining({
      "cross-env": "^10.1.0",
    }),
  });
  const consolePackageJson = readJsonTemplate(
    "admin-console",
    "apps",
    "console-web",
    "package.json.hbs",
  );
  expect(consolePackageJson).toMatchObject({
    dependencies: expect.objectContaining({
      "@croco/admin-core": "workspace:*",
      "@croco/admin-ops": "workspace:*",
      "@croco/admin-react": "workspace:*",
      "@croco/billing-core": "workspace:*",
      "@croco/events-core": "workspace:*",
    }),
    scripts: expect.objectContaining({
      "admin:smoke": "pnpm dev:smoke",
    }),
  });

  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "creditOperations.ts"],
    /InMemoryCreditLedgerStore/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "creditOperations.ts"],
    /reserveCredits/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "creditOperations.ts"],
    /commitCredits/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "creditOperations.ts"],
    /refundCredits/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "creditOperations.ts"],
    /eventPublicationFailed[\s\S]*retry-event-publication[\s\S]*change-input/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "CreditOperationsDemo.tsx"],
    /createCreditOperationsActionRequest\(pendingAction,[\s\S]*actorId,[\s\S]*reason,/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "tests", "CreditOperations.spec.ts"],
    /duplicate-conflict[\s\S]*change-input[\s\S]*stale-ledger-position[\s\S]*refresh-ledger/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "controllers", "AdminController.ts"],
    /@ProblemResponse/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "controllers", "adminSchemas.ts"],
    /admin-console\/user-not-found/,
  );
  checkFileContains("admin-console", ["apps", "console-web", "src", "App.tsx.hbs"], /adminClient/);
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "App.tsx.hbs"],
    /result\.error instanceof Error \? result\.error\.message : String\(result\.error\)/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "App.tsx.hbs"],
    /TenantWorkspaceDemo key=\{selectedTenantId\}/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "LifecycleAutomationDemo.tsx"],
    /demo-activate-customer-risk/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "PlanReleaseDemo.tsx"],
    /blocked-publish[\s\S]*corrected-publish[\s\S]*scheduled-publish/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "PlanReleaseDemo.tsx"],
    /credential-free-structural[\s\S]*remote-provider-preflight/,
  );
  checkFileContains(
    "admin-console",
    ["tests", "journeys", "plan-release.spec.ts"],
    /blocked-publish[\s\S]*Fake Stripe[\s\S]*corrected-publish[\s\S]*scheduled-publish/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "LifecycleAutomationDemo.tsx"],
    /cooldown-suppression/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "LifecycleAutomationDemo.tsx"],
    /at-risk-tenant/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "LifecycleAutomationDemo.tsx"],
    /paused-signal/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "TenantWorkspaceDemo.tsx"],
    /createInMemoryTenantBusinessSource/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "TenantWorkspaceDemo.tsx"],
    /Idempotency key/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "TenantWorkspaceDemo.tsx"],
    /createTenantWorkspaceSourceLoadingSnapshot/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "App.tsx.hbs"],
    /query: \{ tenantId: selectedTenantId \}/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "App.tsx.hbs"],
    /admin-console\/invite-failed/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "App.tsx.hbs"],
    /Probe Missing User/,
  );
  checkFileContains("admin-console", ["apps", "console-web", "src", "App.tsx.hbs"], /Operations/);
  checkFileContains("admin-console", ["README.md.hbs"], /operations timeline/);
  checkFileContains("admin-console", ["README.md.hbs"], /fake endpoint transport/);
  checkFileContains(
    "admin-console",
    ["apps", "api-server", "src", "webhook-smoke.ts"],
    /FakeOutboundWebhookTransport/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "WebhookReliabilityDemo.tsx"],
    /WebhookReliabilityConsole/,
  );
  checkFileContains(
    "admin-console",
    ["apps", "console-web", "src", "EngagementOperationsDemo.tsx"],
    /EngagementOperationsConsole/,
  );
  checkFileContains("admin-console", ["README.md.hbs"], /not a marketing landing page/);
}

function checkSsrLambdaStructure() {
  checkFileContains("ssr-lambda", ["README.md.hbs"], /@croco\/meta-vite/);
  checkFileDoesNotContain("ssr-lambda", ["README.md.hbs"], /Vike SSR/);
  checkFileExists("ssr-lambda", "apps", "api-server", "package.json.hbs");
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "package.json.hbs"],
    /@croco\/ratelimit-core/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /securityHeadersMiddleware\(\)/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /corsMiddleware\(\{ origins: \[process\.env\.WEB_ORIGIN \?\? "http:\/\/localhost:3000"\] \}\)/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /bodyLimitMiddleware\(\{ limit: mb\(1\) \}\)/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /rateLimitHttpMiddleware\(\{/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy\(\)/,
  );
  checkFileDoesNotContain(
    "ssr-lambda",
    ["apps", "api-server", "src", "app.ts"],
    /securityValidation:\s*"off"/,
  );
  checkFileContains(
    "ssr-lambda",
    ["apps", "api-server", "src", "lambda.ts"],
    /export { lambdaHandler as handler }/,
  );
  checkFileExists("ssr-lambda", "apps", "console-web", "package.json.hbs");
  checkConsoleWebManifestDependency("ssr-lambda", "@croco/meta-vite");

  const pageFiles = listPageFiles("ssr-lambda");
  expect(pageFiles).toContain("route.ts");
  expect(pageFiles).toContain(join("index", "Page.tsx"));
  checkFileContains(
    "ssr-lambda",
    ["apps", "console-web", "pages", "index", "Page.tsx"],
    /export default function \w+\(/,
  );
  checkSsrRouteComponent("ssr-lambda");
}

function checkWebMetaViteFullstackAddonStructure() {
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["pnpm-workspace.yaml.hbs"],
    /onlyBuiltDependencies:/,
  );
  checkFileContains("addons/web-meta-vite-fullstack", ["pnpm-workspace.yaml.hbs"], /- workerd/);
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /WEB_ORIGIN\?: string/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /createApplicationRuntime/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /applicationRuntime\.bindHostCallback\(createCloudflareWorkersHost\(app\)\)/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /corsMiddleware\(\{ origins: \[webOrigin\] \}\)/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /OPERATIONAL_RATE_LIMIT_BYPASS_PATHS/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /new Set\(\[\s*"\/health",\s*"\/health\/live",\s*"\/health\/ready",\s*"\/ready",?\s*\]\)/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /skip: \(ctx\) => OPERATIONAL_RATE_LIMIT_BYPASS_PATHS\.has\(ctx\.req\.path\)/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "src", "index.ts"],
    /createRuntimeAwareRateLimitClientIdentityPolicy\(\{\s*trustedProxyHeaders:\s*\["x-forwarded-for"\],?\s*\}\)/,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["ssr-worker", "src", "helpers", "apiFetch.ts"],
    /headers\.set\("X-Forwarded-For", request\.headers\.get\("cf-connecting-ip"\) \?\? ""\)/,
  );
  checkFileDoesNotContain(
    "addons/web-meta-vite-fullstack",
    ["ssr-worker", "src", "helpers", "apiFetch.ts"],
    /request\.headers\.get\("x-forwarded-for"\)/i,
  );
  checkFileDoesNotContain(
    "addons/web-meta-vite-fullstack",
    ["api-worker", "wrangler.toml.hbs"],
    /^\s*\[build\]\s*$/m,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["ssr-worker", "wrangler.toml.hbs"],
    /^\s*main\s*=\s*"dist\/index\.js"\s*$/m,
  );
  checkFileContains(
    "addons/web-meta-vite-fullstack",
    ["ssr-worker", "wrangler.toml.hbs"],
    /^\s*binding\s*=\s*"API_WORKER"\s*$/m,
  );
}

function checkContainerFullstackStructure() {
  checkFileContains("container-fullstack", ["README.md.hbs"], /@croco\/meta-vite/);
  checkFileDoesNotContain("container-fullstack", ["README.md.hbs"], /Vike SSR/);
  checkFileContains("container-fullstack", ["Dockerfile"], /^FROM /gm);
  const dockerfileContent = readFileSync(
    templatePath("container-fullstack", "Dockerfile"),
    "utf-8",
  );
  expect(dockerfileContent.match(/^FROM /gm)?.length ?? 0).toBeGreaterThanOrEqual(3);
  checkFileExists("container-fullstack", "docker-compose.yml");
  checkFileExists("container-fullstack", "apps", "api-server", "package.json.hbs");
  checkFileContains(
    "container-fullstack",
    ["apps", "api-server", "src", "index.ts"],
    /\b(listen|createCrocoApp)\(/,
  );
  checkFileExists("container-fullstack", "apps", "console-web", "package.json.hbs");
  checkConsoleWebManifestDependency("container-fullstack", "@croco/meta-vite");

  const pageFiles = listPageFiles("container-fullstack");
  expect(pageFiles).toContain("route.ts");
  checkFileContains(
    "container-fullstack",
    ["apps", "console-web", "pages", "route.ts"],
    /mode:\s*['"]ssr['"]/,
  );
  checkSsrRouteComponent("container-fullstack");
}

function checkSaasStructure() {
  checkFileExists("saas", "package.json.hbs");
  checkFileExists("saas", "README.md.hbs");
  checkFileContains("saas", ["pnpm-workspace.yaml.hbs"], /saasCloudflare/);
  checkFileContains("saas", ["pnpm-workspace.yaml.hbs"], /- workerd/);
  checkFileExists("saas", "apps", "api-server", "package.json.hbs");
  checkFileContains(
    "saas",
    ["apps", "api-server", "tsup.config.ts"],
    /crocoPlugin\(\{ di: diOptions \}\)/,
  );
  checkFileContains("saas", ["apps", "api-server", "di.config.ts"], /moduleProviders/);
  checkFileExists("saas", "apps", "api-server", "scripts", "generate-di.ts");
  checkFileExists("saas", "apps", "api-server", "wrangler.toml.hbs");
  checkFileExists("saas", "apps", "api-server", "vitest.config.ts");
  checkFileExists("saas", "apps", "api-server", "src", "saasDemo.ts");
  checkFileExists("saas", "apps", "api-server", "src", "app.ts");
  checkFileExists("saas", "apps", "api-server", "src", "applicationModule.ts");
  checkFileExists("saas", "apps", "api-server", "src", "bootstrapLogger.ts");
  checkFileExists("saas", "apps", "api-server", "src", "compositionRoot.ts");
  checkFileExists("saas", "apps", "api-server", "src", "providerProfiles.ts");
  checkFileExists("saas", "apps", "api-server", "src", "provider-profile-check.ts");
  checkFileExists("saas", "apps", "api-server", "src", "provider-profile-env.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "saasSmokeContract.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "operational-failure-drills.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "scenario.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "usage-recover.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "FileBillableUsageJournal.ts");
  checkFileExists("saas", "apps", "api-server", "src", "inMemoryAdapters.ts");
  checkFileExists("saas", "apps", "api-server", "src", "controllers", "SaasController.ts");
  checkFileExists("saas", "apps", "api-server", "src", "controllers", "OperationsController.ts");
  checkFileExists("saas", "apps", "api-server", "src", "controllers", "JobsController.ts");
  checkFileExists("saas", "apps", "api-server", "src", "tests", "SaasDemo.spec.ts");
  checkFileExists("saas", "apps", "api-server", "src", "tests", "FileBillableUsageJournal.spec.ts");
  checkFileExists("saas", "apps", "api-server", "src", "demo", "ops-smoke.ts");
  checkFileExists("saas", "libs", "shared", "provider-rpc", "package.json.hbs");
  checkFileExists("saas", "libs", "shared", "provider-rpc", "src", ".croco-rpc-codegen.json");

  const rootPackageJson = readJsonTemplate("saas", "package.json.hbs");
  expect(rootPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "contract:snapshot": expect.stringMatching(
        /^croco contracts check[\s\S]*--strict-schemas[\s\S]*--json --out contract-graph\.snapshot\.json$/,
      ),
      "contract:diff": expect.stringMatching(
        /^croco contracts diff --baseline contract-graph\.snapshot\.json[\s\S]*--controllers[\s\S]*--strict-schemas$/,
      ),
      "contract:coverage": expect.stringMatching(
        /^croco contracts check[\s\S]*--strict-schemas[\s\S]*--json --out contract-graph\.coverage\.json$/,
      ),
      "project-map:write": expect.stringMatching(
        /^croco project map[\s\S]*--runtime-policy croco-runtime-policy\.manifest\.json[\s\S]*--provider-profile croco-saas-profile\.manifest\.json[\s\S]*--out croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "project-map:check": expect.stringMatching(
        /^croco project map[\s\S]*--runtime-policy croco-runtime-policy\.manifest\.json[\s\S]*--provider-profile croco-saas-profile\.manifest\.json[\s\S]*--check --manifest croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "contract:verify": expect.stringMatching(
        /^pnpm contract:check && pnpm contract:diff && pnpm project-map:check && pnpm contract:openapi:check && pnpm contract:client:check && pnpm --filter \{\{scope\}\}\/provider-rpc typecheck$/,
      ),
      "ci:contracts": "pnpm contract:verify",
      "di:graph": "pnpm --filter {{scope}}/api-server di:graph",
      "di:check": "croco di check .croco/build/di-graph.manifest.json",
      "di:assert": "node scripts/assert-di-graph.mjs .croco/build/di-graph.manifest.json",
      doctor: "croco doctor --json",
      "di:verify": expect.stringMatching(
        /^pnpm di:check && pnpm di:assert && pnpm project-map:check && pnpm doctor$/,
      ),
      "contract:client": expect.stringMatching(
        /^croco-rpc-codegen[\s\S]*--strict-schemas[\s\S]*--out[\s\S]*--manifest-bundle \.croco\/manifest$/,
      ),
      "contract:openapi": expect.stringMatching(
        /^pnpm contract:check && croco-openapi-spec[\s\S]*--strict-schemas[\s\S]*--out openapi\.json[\s\S]*--manifest-bundle \.croco\/manifest$/,
      ),
      "contract:openapi:check": expect.stringMatching(/croco-openapi-spec[\s\S]*--output-check$/),
      "contract:client:check": expect.stringMatching(/^croco-rpc-codegen[\s\S]*--output-check$/),
      codegen: "pnpm project-map:write && pnpm contract:openapi && pnpm contract:client",
      "demo:seed": expect.any(String),
      "profile:check": "pnpm --filter {{scope}}/api-server profile:check",
      "architecture-policy:check": "croco architecture-policy check --manifest croco.arch.json",
      "runtime-policy:check":
        "croco runtime-policy check --manifest croco-runtime-policy.manifest.json",
      "profile:smoke:real": "pnpm --filter {{scope}}/api-server profile:smoke:real",
      "demo:smoke": expect.stringMatching(
        /profile:check[\s\S]*architecture-policy:check[\s\S]*runtime-policy:check[\s\S]*contract:check[\s\S]*api-server demo:smoke[\s\S]*api-server ops:smoke[\s\S]*api-server jobs:smoke/,
      ),
      "demo:scenario":
        "pnpm exec croco generate usage-dashboard --no-page && pnpm --filter {{scope}}/api-server demo:scenario",
      "ops:smoke": "pnpm --filter {{scope}}/api-server ops:smoke",
      "jobs:smoke": "pnpm --filter {{scope}}/api-server jobs:smoke",
      "failure-drill:smoke": "pnpm --filter {{scope}}/api-server failure-drill:smoke",
      "failure-drill:integration": "pnpm --filter {{scope}}/api-server failure-drill:integration",
      "build:api": "pnpm --filter {{scope}}/api-server build",
      typecheck: "turbo typecheck",
      build: "turbo build",
      test: "turbo test",
    }),
    devDependencies: expect.objectContaining({
      "@croco/cli": "workspace:*",
      "@croco/openapi-spec": "workspace:*",
      "@croco/rpc-codegen": "workspace:*",
    }),
  });
  expect(Object.values(rootPackageJson.scripts ?? {})).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/(?:^|\s)[A-Z][A-Z0-9_]*=/)]),
  );
  expect(Object.values(rootPackageJson.scripts ?? {})).not.toEqual(
    expect.arrayContaining([expect.stringContaining("./node_modules/")]),
  );

  const apiPackageJson = readJsonTemplate("saas", "apps", "api-server", "package.json.hbs");
  expect(apiPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "di:graph": GENERATED_SAAS_API_DI_GRAPH_SCRIPT,
      build: "pnpm di:generate && tsup --config tsup.config.ts",
      dev: expect.stringContaining("tsup --config tsup.config.ts --watch"),
      "demo:seed": "pnpm di:generate && tsx src/demo/seed.ts",
      "demo:smoke": "pnpm di:generate && tsx src/demo/smoke.ts",
      "demo:scenario": "pnpm di:generate && tsx src/demo/scenario.ts",
      "demo:usage-recover": "tsx src/demo/usage-recover.ts",
      "ops:smoke": "pnpm di:generate && tsx src/demo/ops-smoke.ts",
      "jobs:smoke": "pnpm di:generate && tsx src/demo/jobs-smoke.ts",
      "failure-drill:smoke": "pnpm di:generate && tsx src/demo/failure-drill-smoke.ts",
      "failure-drill:integration":
        "pnpm di:generate && tsx src/provider-profile-check.ts --mode=real-provider",
      "profile:check": "pnpm di:generate && tsx src/provider-profile-check.ts --mode=manifest",
      "profile:smoke:real":
        "pnpm di:generate && tsx src/provider-profile-check.ts --mode=real-provider",
      test: "pnpm di:generate && vitest run",
    }),
    dependencies: expect.objectContaining({
      "@croco/tenant-core": "workspace:*",
      "@croco/auth-core": "workspace:*",
      "@croco/access-core": "workspace:*",
      "@croco/billing-core": "workspace:*",
      "@croco/idempotency-core": "workspace:*",
      "@croco/metering-core": "workspace:*",
      "@croco/entitlements-core": "workspace:*",
      "@croco/execution-core": "workspace:*",
      "@croco/health-core": "workspace:*",
      "@croco/framework-context": "workspace:*",
      "@croco/lifecycle-core": "workspace:*",
      "@croco/diagnostics-core": "workspace:*",
      "@croco/ai-usage": "workspace:*",
      "@croco/problems-core": "workspace:*",
      "@croco/protocols-core": "workspace:*",
      "@croco/protocols-rest": "workspace:*",
      "@croco/ratelimit-core": "workspace:*",
      "@croco/repository-core": "workspace:*",
      "@croco/telemetry-api": "workspace:*",
      "@croco/telemetry-sdk-node": "workspace:*",
      "@croco/transports-http": "workspace:*",
    }),
    devDependencies: expect.objectContaining({
      "@croco/cli": "workspace:*",
      "@croco/esbuild-plugin": "workspace:*",
      "@croco/testing": "workspace:*",
      "@croco/webhooks-core": "workspace:*",
      "cross-env": "^10.1.0",
    }),
  });
  expect(apiPackageJson.dependencies).not.toHaveProperty("@croco/testing");
  expect(apiPackageJson.devDependencies).not.toHaveProperty("@croco/protocols-core");
  const rpcPackageJson = readJsonTemplate(
    "saas",
    "libs",
    "shared",
    "provider-rpc",
    "package.json.hbs",
  );
  expect(rpcPackageJson).toMatchObject({
    main: "./src/index.ts",
    types: "./src/index.ts",
    dependencies: expect.objectContaining({
      "@croco/problems-core": "workspace:*",
    }),
  });
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "index.ts"],
    /createCrocoApp\(\{ profileMode: "production", hostPlatform: "node" \}\)/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "compositionRoot.ts"],
    /createGeneratedSaasApplicationDefinition/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "index.ts"], /createNodeHost/);
  checkFileContains("saas", ["apps", "api-server", "src", "lambda.ts"], /createLambdaHost/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "worker.ts"],
    /createWorkerApplication\(env\)/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "workerBootstrap.ts.hbs"],
    /createCloudflareWorkersHost/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "index.ts"],
    /applicationRuntime\.get\(TELEMETRY_RUNTIME_TOKEN\)/,
  );
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "index.ts"],
    /\b(?:metrics|logs)\s*:/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /runSaasDemoFlow/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /runContractFuzz/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /runContractRuntimeDifferential/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /CONTRACT_TEST_PROFILES\[profile\]\.numRuns/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /applicationRuntime: nodeApp\.applicationRuntime/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "app.ts"], /runtime\.bindHostCallback/);
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "app.ts"],
    /function bindRuntimeCallback/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /already been disposed/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /const activeScopeIds = getRuntimeContainerScopeIds\(\)/,
  );
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /Container\.reset\(\)/,
  );
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /RuntimeContainer\.remove\(/,
  );
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /status: "not-a-job-status"/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /evidenceKey\(platform, evidenceId\)/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /setTimeout\(\(\) => \{\s*evidence\.waitUntilWorkCompleted = true;/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /"x-croco-lifecycle-observation": "true"/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "tests", "ContractFuzz.spec.ts"],
    /evidence\.shutdownOutcome = await observeRuntimeShutdown\(runtime\)/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /EntitlementManager/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /generateAiText/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /AiUsageIngestService/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /BillingService/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /SeatLimitChecker/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "providerProfiles.ts"],
    /generatedSaasProviderProfileManifest/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "providerProfiles.ts"],
    /composition\.executable[\s\S]*"documentation-only"/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "providerProfiles.ts"],
    /SaasProviderProfileMismatchProblem/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-check.ts"],
    /assertRealProviderEnv/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-env.ts"],
    /CROCO_SAAS_PROFILE_ENV_MISSING/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-check.ts"],
    /CROCO_SAAS_PROFILE_PACKAGE_MISSING/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-check.ts"],
    /generatedTenantModelManifest/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-check.ts"],
    /CROCO_TENANT_MODEL_COMPATIBILITY_FAILED/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "provider-profile-check.ts"],
    /croco-tenant-model\.manifest\.json/,
  );
  checkFileContains("saas", ["README.md.hbs"], /SAAS_DEMO_ENDPOINTS_ENABLED=true pnpm --filter/);
  checkFileContains("saas", ["README.md.hbs"], /croco-saas-profile\.manifest\.json/);
  checkFileContains("saas", ["README.md.hbs"], /croco-tenant-model\.manifest\.json/);
  checkFileContains("saas", ["README.md.hbs"], /tenant-model-playbook\.md/);
  checkFileContains("saas", ["README.md.hbs"], /pnpm demo:scenario/);
  checkFileContains("saas", ["README.md.hbs"], /ci-reports\/saas-golden-path\/scenario\.json/);
  checkFileContains("saas", ["README.md.hbs"], /ci-reports\/failure-drills\/operational\.json/);
  checkFileContains("saas", ["README.md.hbs"], /@croco\/billing-polar/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /seedDefaultSaasRuntime/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /reserveWebhook/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "saasDemo.ts"],
    /WebhookAlreadyProcessedProblem/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "scenario.ts"],
    /UsageDashboardRuntime/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "scenario.ts"],
    /createUsageDashboardService/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "scenario.ts"],
    /croco\.saas-golden-path\.scenario\/v1/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "demo", "scenario.ts"], /lifecycle/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "scenario.ts"],
    /quotaFailureCode/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "controllers", "schemas.ts"],
    /lifecycle/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /billing-sync/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /LifecycleRuleEvaluator/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /cs\.follow_up/);
  checkFileContains("saas", ["apps", "api-server", "src", "saasDemo.ts"], /EventBusStats/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "applicationModule.ts"],
    /MODULE_CONTRIBUTION_KINDS\.diagnosticsProvider/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "applicationModule.ts"],
    /rateLimitHttpMiddleware/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "applicationModule.ts"],
    /clientIdentity: createRuntimeAwareRateLimitClientIdentityPolicy\(\)/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "applicationModule.ts"],
    /OPERATIONAL_RATE_LIMIT_BYPASS_PATHS/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "controllers", "schemas.ts"],
    /\/diagnostics/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "controllers", "JobsController.ts"],
    /\/ops\/jobs/,
  );
  checkFileContains("saas", ["apps", "api-server", "src", "demo", "ops-smoke.ts"], /runOpsCheck/);
  checkFileContains("saas", ["apps", "api-server", "src", "demo", "jobs-smoke.ts"], /runJobsList/);
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "jobs-smoke.ts"],
    /@croco\/cli\/jobs/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "jobs-smoke.ts"],
    /replayExecution\.idempotencyKey/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "failure-drill-smoke.ts"],
    /createFailureDrillCatalog/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "failure-drill-smoke.ts"],
    /assertSaasSmokeContract/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "failure-drill-smoke.ts"],
    /ai-usage\/quota-exceeded/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "failure-drill-smoke.ts"],
    /runGeneratedOperationalFailureDrills/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "failure-drill-smoke.ts"],
    /createScenarioRuntime[\s\S]*DemoBillingGateway[\s\S]*saas-checkout-response-loss[\s\S]*checkoutCreationCount/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "operational-failure-drills.ts"],
    /provider-environment-missing[\s\S]*telemetry-exporter-unavailable[\s\S]*di-provider-missing[\s\S]*di-scope-mismatch[\s\S]*route-validation-failure[\s\S]*rate-limit-exhausted[\s\S]*auth-verifier-unavailable[\s\S]*webhook-signature-invalid/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "operational-failure-drills.ts"],
    /flush\.outcome !== "failed"/,
  );
  checkFileDoesNotContain(
    "saas",
    ["apps", "api-server", "src", "demo", "operational-failure-drills.ts"],
    /process\.env\.TELEMETRY_ENABLED/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "operational-failure-drills.ts"],
    /disposeApplicationRuntime/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "app.ts"],
    /createGracefulShutdownController[\s\S]*onShutdown: \(\) => disposeRuntime\(\)[\s\S]*shutdownMiddleware: gracefulShutdown\.middleware[\s\S]*disposeRuntime = \(\) => runtime\.dispose\(\)/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "ops-smoke.ts"],
    /@croco\/cli\/ops/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "ops-smoke.ts"],
    /finally[\s\S]*disposeApplicationRuntime/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "jobs-smoke.ts"],
    /finally[\s\S]*disposeApplicationRuntime/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "demo", "ops-smoke.ts"],
    /Expected unauthenticated diagnostics to return 403/,
  );
}

function checkAiSaasStructure() {
  checkFileExists("ai-saas", "package.json.hbs");
  checkFileExists("ai-saas", "README.md.hbs");
  checkFileExists("ai-saas", "apps", "api-server", "package.json.hbs");
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "tsup.config.ts"],
    /crocoPlugin\(\{ di: diOptions \}\)/,
  );
  checkFileContains("ai-saas", ["apps", "api-server", "di.config.ts.hbs"], /moduleProviders/);
  checkFileExists("ai-saas", "apps", "api-server", "src", "aiSaas.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "aiProblems.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "controllers", "AiController.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "controllers", "aiSchemas.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "demo", "ai-smoke.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "demo", "aiSmokeContract.ts");
  checkFileExists("ai-saas", "apps", "api-server", "src", "tests", "AiSaas.spec.ts");

  const rootPackageJson = readJsonTemplate("ai-saas", "package.json.hbs");
  expect(rootPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "ai:smoke": "pnpm --filter {{scope}}/api-server ai:smoke",
      "demo:smoke": expect.stringMatching(/api-server ai:smoke$/),
      "demo:scenario":
        "pnpm exec croco generate usage-dashboard --no-page && pnpm --filter {{scope}}/api-server demo:scenario",
      "jobs:smoke": "pnpm --filter {{scope}}/api-server jobs:smoke",
      "failure-drill:smoke": "pnpm --filter {{scope}}/api-server failure-drill:smoke",
      "failure-drill:integration": "pnpm --filter {{scope}}/api-server failure-drill:integration",
      "contract:coverage": expect.stringMatching(
        /--strict-schemas[\s\S]*contract-graph\.coverage\.json/,
      ),
      "project-map:write": expect.stringMatching(
        /^croco project map[\s\S]*--out croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "project-map:check": expect.stringMatching(
        /^croco project map[\s\S]*--check --manifest croco\.project-map\.json --manifest-bundle \.croco\/manifest$/,
      ),
      "contract:verify": expect.stringMatching(
        /^pnpm contract:diff[\s\S]*contract:openapi:check && pnpm contract:client:check/,
      ),
      "ci:contracts": "pnpm contract:verify",
      "di:graph": "pnpm --filter {{scope}}/api-server di:graph",
      "di:check": "croco di check .croco/build/di-graph.manifest.json",
      "di:assert": "node scripts/assert-di-graph.mjs .croco/build/di-graph.manifest.json",
      doctor: "croco doctor --json",
      "di:verify": expect.stringMatching(
        /^pnpm di:check && pnpm di:assert && pnpm project-map:check && pnpm doctor$/,
      ),
      "contract:openapi": expect.stringMatching(
        /--strict-schemas[\s\S]*AI SaaS API[\s\S]*--manifest-bundle \.croco\/manifest$/,
      ),
      "contract:openapi:check": expect.stringMatching(/croco-openapi-spec[\s\S]*--output-check$/),
      "contract:client:check": expect.stringMatching(/^croco-rpc-codegen[\s\S]*--output-check$/),
      codegen: "pnpm project-map:write && pnpm contract:openapi && pnpm contract:client",
    }),
  });
  expect(Object.values(rootPackageJson.scripts ?? {})).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/(?:^|\s)[A-Z][A-Z0-9_]*=/)]),
  );
  expect(Object.values(rootPackageJson.scripts ?? {})).not.toEqual(
    expect.arrayContaining([expect.stringContaining("./node_modules/")]),
  );

  const apiPackageJson = readJsonTemplate("ai-saas", "apps", "api-server", "package.json.hbs");
  expect(apiPackageJson).toMatchObject({
    scripts: expect.objectContaining({
      "di:graph": GENERATED_SAAS_API_DI_GRAPH_SCRIPT,
      build: "tsup --config tsup.config.ts",
      dev: expect.stringContaining("tsup --config tsup.config.ts --watch"),
      "ai:smoke": "pnpm di:generate && tsx src/demo/ai-smoke.ts",
      "demo:scenario": "pnpm di:generate && tsx src/demo/scenario.ts",
      "demo:usage-recover": "tsx src/demo/usage-recover.ts",
      "ops:smoke": "pnpm di:generate && tsx src/demo/ops-smoke.ts",
      "jobs:smoke": "pnpm di:generate && tsx src/demo/jobs-smoke.ts",
      "failure-drill:smoke": "pnpm di:generate && tsx src/demo/failure-drill-smoke.ts",
      "failure-drill:integration":
        "pnpm di:generate && tsx src/provider-profile-check.ts --mode=real-provider",
      test: "pnpm di:generate && vitest run",
    }),
    dependencies: expect.objectContaining({
      "@croco/billing-polar": "workspace:*",
      "@croco/framework-context": "workspace:*",
      "@croco/lifecycle-core": "workspace:*",
      "@croco/ai-usage": "workspace:*",
      "@croco/metering-core": "workspace:*",
      "@croco/protocols-core": "workspace:*",
      "@croco/telemetry-api": "workspace:*",
      "@croco/tenant-core": "workspace:*",
      openai: "6.44.0",
    }),
    devDependencies: expect.objectContaining({
      "@croco/esbuild-plugin": "workspace:*",
      "@croco/testing": "workspace:*",
      "@croco/webhooks-core": "workspace:*",
      "cross-env": "^10.1.0",
    }),
  });
  expect(apiPackageJson.dependencies).not.toHaveProperty("@croco/testing");
  expect(apiPackageJson.devDependencies).not.toHaveProperty("@croco/protocols-core");

  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "compositionRoot.ts.hbs"],
    /const AI_APPLICATION_CONTROLLERS = \[AiController\][\s\S]*\.\.\.AI_APPLICATION_CONTROLLERS[\s\S]*additionalControllers: AI_APPLICATION_CONTROLLERS/,
  );
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "tests", "AiSaas.spec.ts"],
    /try\s*\{\s*app = await createCrocoApp\(\{\s*profileMode: "zero-credential",\s*authProvider: createFixtureAuthProvider\(\[DEMO_MEMBER\]\),\s*\}\);[\s\S]*?\}\s*finally\s*\{\s*try\s*\{\s*await app\?\.disposeApplicationRuntime\(\);\s*\}\s*finally\s*\{\s*restoreEnvironment\(SAAS_DEMO_ENDPOINTS_ENABLED_ENV, previousDemo\);/,
  );
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "compositionRoot.ts.hbs"],
    /onRuntimeReset:[\s\S]*ctx\.set\(AI_SAAS_RUNTIME_TOKEN, aiRuntime\)[\s\S]*ctx\.get\(AI_SAAS_RUNTIME_STATE_TOKEN\)\.update\(aiRuntime\)/,
  );
  checkFileDoesNotContain(
    "ai-saas",
    ["apps", "api-server", "src", "controllers", "AiController.ts"],
    /defaultAiSaasRuntime|defaultSaasRuntime/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "app.ts"],
    /hostPlatform\?: ['"]node['"] \| ['"]lambda['"] \| ['"]cloudflare-workers['"]/,
  );
  checkFileContains(
    "saas",
    ["apps", "api-server", "src", "applicationModule.ts"],
    /pruneIntervalMs: 0/,
  );
  checkFileContains("ai-saas", ["apps", "api-server", "src", "aiSaas.ts"], /PROMPT_TOKENS/);
  checkFileContains("ai-saas", ["apps", "api-server", "src", "aiSaas.ts"], /COST_USD_NANOS/);
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "aiSaas.ts"],
    /await this\.readUsage\(tenantId, COST_USD_NANOS\)/,
  );
  checkFileDoesNotContain("ai-saas", ["apps", "api-server", "src", "aiSaas.ts"], /\bCOST_USD\b/);
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "aiSaas.ts"],
    /assertPreflightQuota\([\s\S]*await this\.readUsage\(tenantId, COST_USD_NANOS\)/,
  );
  checkFileContains("ai-saas", ["apps", "api-server", "src", "aiSaas.ts"], /buildAiIdempotencyKey/);
  checkFileContains(
    "ai-saas",
    ["apps", "api-server", "src", "demo", "aiSmokeContract.ts"],
    /rawPromptStored/,
  );
  checkFileContains("ai-saas", ["README.md.hbs"], /openai.*6\.44\.0/);
  checkFileContains("ai-saas", ["README.md.hbs"], /tenant-specific client resolver/);
  checkFileContains("ai-saas", ["README.md.hbs"], /does not survive process termination/);
}

describe("GraphQL addon templates", () => {
  it("preserves request and telemetry failures at the Lambda boundary", () => {
    checkFileContains(
      "addons/lambda",
      ["apps", "graphql-api", "src", "handler.ts"],
      /await telemetryReady;[\s\S]*runWithTelemetryFlush/,
    );
    checkFileContains(
      "addons/lambda",
      ["apps", "graphql-api", "src", "telemetryFlush.ts"],
      /new LambdaTelemetryBoundaryProblem\(operationOutcome\.error, flushFailure\)/,
    );
  });

  it("wires contract snapshot scripts into standalone and Next.js GraphQL apps", () => {
    const standalonePackageJson = readJsonTemplate(
      "addons/graphql-standalone",
      "apps",
      "graphql-api",
      "package.json.hbs",
    );
    expect(standalonePackageJson).toMatchObject({
      scripts: expect.objectContaining({
        build: "pnpm contract:check && tsup src/index.ts --format cjs --clean",
        "contract:check": "tsx src/graphql-contract.ts --check",
        "contract:snapshot": "tsx src/graphql-contract.ts --write",
        typecheck: "pnpm contract:check && tsc --noEmit",
      }),
      dependencies: expect.objectContaining({
        "@croco/protocols-graphql": "workspace:*",
      }),
    });
    checkFileExists(
      "addons/graphql-standalone",
      "apps",
      "graphql-api",
      "graphql-contract.snapshot.json",
    );
    checkFileContains(
      "addons/graphql-standalone",
      ["apps", "graphql-api", "src", "graphql-contract.ts"],
      /createGraphQLContractSnapshot/,
    );

    const nextjsPackageJson = readJsonTemplate(
      "addons/graphql-nextjs",
      "apps",
      "web",
      "package.json.hbs",
    );
    expect(nextjsPackageJson).toMatchObject({
      scripts: expect.objectContaining({
        build: "pnpm contract:check && next build --webpack",
        "contract:check": "tsx src/server/graphql-contract.ts --check",
        "contract:snapshot": "tsx src/server/graphql-contract.ts --write",
        typecheck: "pnpm contract:check && tsc --noEmit",
      }),
      dependencies: expect.objectContaining({
        "@croco/protocols-graphql": "workspace:*",
      }),
      devDependencies: expect.objectContaining({
        tsx: "^4.20.3",
      }),
    });
    const nextjsTsconfig = readJsonTemplate(
      "addons/graphql-nextjs",
      "apps",
      "web",
      "tsconfig.json.hbs",
    );
    expect(nextjsTsconfig).toMatchObject({
      compilerOptions: expect.objectContaining({
        jsx: "preserve",
        module: "esnext",
        moduleResolution: "bundler",
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      }),
    });
    checkFileExists("addons/graphql-nextjs", "apps", "web", "graphql-contract.snapshot.json");
    checkFileContains(
      "addons/graphql-nextjs",
      ["apps", "web", "src", "server", "graphql-contract.ts"],
      /diffGraphQLContractSnapshots/,
    );
  });
});

describe("Web Meta Vite fullstack addon templates", () => {
  it("keeps the API worker Wrangler build non-recursive", () => {
    checkWebMetaViteFullstackAddonStructure();
  });

  it.each([
    ["addons/web-meta-vite", ["package.json.hbs"]],
    ["addons/web-meta-vite-fullstack", ["ssr-worker", "package.json.hbs"]],
    ["container-fullstack", ["apps", "console-web", "package.json.hbs"]],
    ["ssr-lambda", ["apps", "console-web", "package.json.hbs"]],
  ])("requires patched Vite in the %s consumer", (template, manifestPath) => {
    const manifest = readJsonTemplate(template, ...manifestPath);

    expect(manifest.devDependencies).toMatchObject({ vite: "^6.4.3" });
  });
});

describe("Base preset README templates", () => {
  it("derives every generated Drizzle range from the workspace catalog", () => {
    const workspace = parseYaml(
      readFileSync(join(REPOSITORY_ROOT, "pnpm-workspace.yaml"), "utf8"),
    ) as {
      catalog?: Record<string, string>;
    };
    const packageManifest = JSON.parse(
      readFileSync(join(TEMPLATES_DIR, "..", "package.json"), "utf8"),
    ) as {
      crocoGeneratedAppDependencies?: Record<string, string>;
    };
    const catalogRange = workspace.catalog?.["drizzle-orm"];
    const metadataRange = packageManifest.crocoGeneratedAppDependencies?.["drizzle-orm"];

    expect(catalogRange).toEqual(expect.any(String));
    expect(metadataRange).toBe(catalogRange);

    const providerProfileSource = readFileSync(
      join(TEMPLATES_DIR, "..", "src", "saas-provider-profiles.ts"),
      "utf8",
    );
    const staticProviderRanges = providerProfileSource.match(
      /const SAAS_PROVIDER_THIRD_PARTY_PACKAGE_RANGES[^=]*= \{([\s\S]*?)\n\};/,
    )?.[1];

    expect(providerProfileSource).toContain("getGeneratedAppDependencyRange");
    expect(staticProviderRanges).toEqual(expect.any(String));
    expect(staticProviderRanges).not.toContain("drizzle-orm");
    expect(getSaasProviderPackageDependencyRange("drizzle-orm")).toBe(catalogRange);

    const template = templatePath(
      "base-ddd",
      "libs",
      "shared",
      "provider-database",
      "package.json.hbs",
    );
    const simulatedCatalogRange = "^999.0.0";
    const renderedManifest = JSON.parse(
      renderHandlebars(template, {
        drizzleOrmRange: simulatedCatalogRange,
        scope: "@test",
      }),
    ) as { dependencies?: Record<string, string> };

    expect(renderedManifest.dependencies?.["drizzle-orm"]).toBe(simulatedCatalogRange);
    expect(readFileSync(template, "utf8")).not.toContain(catalogRange);
  });

  it("documents the blank preset first-run loop", () => {
    checkBlankLintContract();
    checkFileExists("blank", "README.md.hbs");
    checkFileContains("blank", ["README.md.hbs"], /pnpm install/);
    checkFileContains("blank", ["README.md.hbs"], /pnpm dev/);
    checkFileContains("blank", ["README.md.hbs"], /pnpm typecheck/);
    checkFileContains("blank", ["README.md.hbs"], /expected success state/);
    checkFileContains("blank", ["README.md.hbs"], /Recovery/);
  });

  it("documents the shared DDD preset first-run loop", () => {
    checkFileExists("base-ddd", "README.md.hbs");
    checkFileContains("base-ddd", ["README.md.hbs"], /ddd-api/);
    checkFileContains("base-ddd", ["README.md.hbs"], /ddd-fullstack/);
    checkFileContains("base-ddd", ["README.md.hbs"], /legacy compatibility name/);
    checkFileContains("base-ddd", ["README.md.hbs"], /@croco\/meta-vite/);
    checkFileContains("base-ddd", ["README.md.hbs"], /pnpm install/);
    checkFileContains("base-ddd", ["README.md.hbs"], /pnpm dev/);
    checkFileContains("base-ddd", ["README.md.hbs"], /pnpm build/);
    checkFileContains("base-ddd", ["README.md.hbs"], /expected success state/);
    checkFileContains("base-ddd", ["README.md.hbs"], /Recovery/);
  });

  it("uses pnpm's supported build-script allowlist key in generated workspaces", () => {
    for (const template of ["blank", "ssr-lambda"]) {
      checkFileContains(template, ["pnpm-workspace.yaml"], /^onlyBuiltDependencies:/m);
      checkFileDoesNotContain(template, ["pnpm-workspace.yaml"], /^onlyBuiltDeps:/m);
    }
  });
});

describe("Generated secret placeholder helper", () => {
  it("matches the canonical create-croco-app helper", () => {
    const testsDir = dirname(fileURLToPath(import.meta.url));
    const canonicalHelper = readFileSync(
      join(testsDir, "..", "secret-placeholder-policy.ts"),
      "utf-8",
    );
    const generatedHelper = readFileSync(
      templatePath("saas", "apps", "api-server", "src", "secret-placeholder-policy.ts"),
      "utf-8",
    );

    expect(generatedHelper).toBe(canonicalHelper);
  });
});

describe.each(["spa-be-split", "saas", "ai-saas", "admin-console"])(
  "Shipped template: %s",
  (template) => {
    it("should have required structure", () => {
      if (template === "spa-be-split") {
        checkSpaBeSplitStructure();
        return;
      }

      if (template === "saas") {
        checkSaasStructure();
        return;
      }

      if (template === "ai-saas") {
        checkAiSaasStructure();
        return;
      }

      checkAdminConsoleStructure();
    });
  },
);

describe("Generated application DI bootstrap validation", () => {
  it("ships the official Croco Skill through the agent-rules addon", () => {
    checkFileExists("addons/agent-rules", ".agents/skills/croco/SKILL.md");
    checkFileExists("addons/agent-rules", ".agents/skills/croco/references/package-selection.md");
    checkFileExists("addons/agent-rules", ".agents/skills/croco/scripts/inspect-croco-project.mjs");
    checkFileContains("addons/agent-rules", ["AGENTS.md"], /\.agents\/skills\/croco\/SKILL\.md/);
    checkFileContains(
      "addons/agent-rules",
      [".agents", "skills", "croco", "SKILL.md"],
      /providerReplacements[\s\S]*Container\.set\(\)/,
    );
  });

  it("keeps production presets on one module-owned composition root", () => {
    checkFileExists("saas", "apps", "api-server", "src", "compositionRoot.ts");
    checkFileDoesNotContain(
      "saas",
      ["apps", "api-server", "src", "app.ts"],
      /Container\.set|const controllers|diagnosticsCollector\.getProviders/,
    );
    checkFileContains(
      "saas",
      ["apps", "api-server", "src", "compositionRoot.ts"],
      /createGeneratedSaasApplicationDefinition[\s\S]*applicationModules:[\s\S]*createSaasApplicationModule/,
    );
    checkFileContains(
      "saas",
      ["apps", "api-server", "src", "applicationModule.ts"],
      /defineCrocoModule[\s\S]*MODULE_CONTRIBUTION_KINDS\.httpController/,
    );
    checkFileExists("ai-saas", "apps", "api-server", "src", "compositionRoot.ts.hbs");
    checkFileDoesNotContain(
      "ai-saas",
      ["apps", "api-server", "src", "compositionRoot.ts.hbs"],
      /Container\.set/,
    );

    const canonicalExamplesRoot = join(
      TEMPLATES_DIR,
      "../../../examples/first-party-plugin-composition/src",
    );
    const canonicalExampleSources = readdirSync(canonicalExamplesRoot, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    expect(canonicalExampleSources).not.toMatch(
      /Container\.set|set(?:Auth|Billing|Metering|Storage|Task|Telemetry)\w*\(/,
    );
  });

  it("does not disable DI validation in shipped templates", () => {
    const files = readdirSync(TEMPLATES_DIR, { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );

    for (const file of files) {
      const fullPath = join(file.parentPath, file.name);
      const content = readFileSync(fullPath, "utf-8");

      expect(content, `DI validation disabled in ${fullPath}`).not.toMatch(
        /diValidation\s*:\s*["']off["']/,
      );
    }
  });

  it("keeps a deterministic missing-provider diagnostic fixture", () => {
    checkFileContains(
      "spa-be-split",
      ["apps", "api-server", "src", "tests", "app.spec.ts"],
      /code:\s*"transports-http\/di-missing-provider"/,
    );
  });
});

describe("Generated workspace dependency policy", () => {
  it("pins Turbo to the root supported toolchain when workspace scripts use it", () => {
    const rootManifest = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, "utf-8")) as {
      devDependencies: { turbo: string };
    };
    const templateManifests = [TEMPLATES_DIR, FIXTURE_TEMPLATES_DIR]
      .flatMap((templatesDir) =>
        readdirSync(templatesDir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name === "package.json.hbs")
          .map((entry) => join(entry.parentPath, entry.name)),
      )
      .map((manifestPath) => ({
        manifestPath,
        manifest: JSON.parse(readFileSync(manifestPath, "utf-8")) as {
          scripts?: Record<string, string>;
          devDependencies?: { turbo?: string };
        },
      }));

    const turboWorkspaceRoots = templateManifests.filter(({ manifest }) =>
      Object.values(manifest.scripts ?? {}).some((script) => /(?:^|\s)turbo(?:\s|$)/.test(script)),
    );
    const manifestsWithoutTurboScripts = templateManifests.filter(
      ({ manifest }) =>
        !Object.values(manifest.scripts ?? {}).some((script) =>
          /(?:^|\s)turbo(?:\s|$)/.test(script),
        ),
    );

    expect(turboWorkspaceRoots).not.toHaveLength(0);
    expect(
      manifestsWithoutTurboScripts.some(
        ({ manifest }) => manifest.devDependencies?.turbo === undefined,
      ),
    ).toBe(true);
    for (const { manifestPath, manifest } of turboWorkspaceRoots) {
      expect(manifest.devDependencies?.turbo, manifestPath).toBe(
        rootManifest.devDependencies.turbo,
      );
      expect(manifest.devDependencies?.turbo, manifestPath).not.toBe("latest");
    }
  });
});

describe.each(["ssr-lambda", "container-fullstack"])("Compatibility fixture: %s", (template) => {
  it("should have required structure", () => {
    if (template === "ssr-lambda") {
      checkSsrLambdaStructure();
      return;
    }

    checkContainerFullstackStructure();
  });
});

it("checks SaaS controller sources without loading unrelated domain modules", () => {
  const { scripts } = readJsonTemplate("saas", "package.json.hbs") as {
    scripts: Record<string, string>;
  };
  const controllersGlob =
    /^croco-rpc-codegen --controllers "([^"]+)" --check --strict-schemas --fail-on-diagnostics$/.exec(
      scripts["contract:check"],
    )?.[1];
  assert(controllersGlob, "Expected a strict SaaS contract:check script with a controller glob");

  const sources = [
    "controllers/InvoiceController.ts",
    "controllers/billing/monetization.ts",
    "domains/payment/PaymentController.ts",
    "domains/payment/PaymentService.ts",
    "domains/payment/PaymentService.spec.ts",
    "domains/payment/PaymentController.spec.ts",
    "domains/payment/index.ts",
  ];
  expect(
    sources.filter((source) => posix.matchesGlob(`apps/api-server/src/${source}`, controllersGlob)),
  ).toEqual([
    "controllers/InvoiceController.ts",
    "controllers/billing/monetization.ts",
    "domains/payment/PaymentController.ts",
  ]);
});

describe("generated workspace package manager", () => {
  it("pins every generated workspace to the repository pnpm release", () => {
    const repositoryPackageManager = JSON.parse(
      readFileSync(join(TEMPLATES_DIR, "../../../package.json"), "utf8"),
    ) as { readonly packageManager?: unknown };
    const repositoryPnpm = /^(pnpm@\d+\.\d+\.\d+)\+sha512\./.exec(
      String(repositoryPackageManager.packageManager),
    )?.[1];
    const templateManifests = [
      ...["admin-console", "ai-saas", "blank", "saas", "spa-be-split"].map((name) =>
        join(TEMPLATES_DIR, name, "package.json.hbs"),
      ),
      ...[...FIXTURE_TEMPLATE_NAMES].map((name) =>
        join(FIXTURE_TEMPLATES_DIR, name, "package.json.hbs"),
      ),
    ];

    expect(repositoryPnpm).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    for (const manifestPath of templateManifests) {
      expect(JSON.parse(readFileSync(manifestPath, "utf8")).packageManager, manifestPath).toBe(
        repositoryPnpm,
      );
    }
  });
});
