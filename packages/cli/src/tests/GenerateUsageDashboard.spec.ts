import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCrocoCommandRuntime, runWithCrocoCommandRuntime } from "../libs/cliRuntime.js";
import { runGenerateUsageDashboard } from "../commands/generateUsageDashboard.js";
import { CLI_DIAGNOSTIC_CODES, CLI_LEGACY_DIAGNOSTIC_CODES } from "../libs/diagnosticCodes.js";

type GeneratedUsageDashboardService = {
  getSnapshot(tenantIdInput: string | null | undefined): Promise<unknown>;
};

type GeneratedServiceModule = {
  resolveOverageState(options: {
    usage: number;
    quota: number | null;
    overagePolicy: "BLOCK" | "WARN" | "ALLOW_WITH_OVERAGE" | null;
    allowOverQuota: boolean;
  }): string;
  UsageDashboardService: new (dependencies: {
    readonly tenantStore: { findById(id: string): Promise<unknown> };
    readonly billingService: { getSubscription(tenantId: string): Promise<unknown> };
    readonly meterRegistry: { getByTenant(tenantId: string): Promise<readonly unknown[]> };
    readonly meteringService: { getUsage(options: unknown): Promise<number> };
    readonly entitlementManager: { check(tenantId: string, featureKey: string): Promise<unknown> };
    readonly usageBillingReadModel?: {
      getSnapshot(tenantId: string, meterIds: readonly string[]): Promise<unknown>;
    };
  }) => GeneratedUsageDashboardService;
};

type UsageDashboardRequest = (options: {
  readonly user?: unknown;
  readonly tenantId: string;
}) => Promise<Response>;

describe("GenerateUsageDashboard", () => {
  it.each(["api", "server", "backend"])("should generate in detected apps/%s", async (app) => {
    const cwd = await createWorkspace();
    await fs.rename(path.join(cwd, "apps", "api-server"), path.join(cwd, "apps", app));
    const result = await runGenerateUsageDashboard({ cwd, page: false });
    expect(result?.api.files).toHaveLength(6);
    expect(result?.api.registration.status).toBe("updated");
    expect(await fs.readFile(path.join(cwd, "apps", app, "src", "app.ts"), "utf-8")).toContain(
      "UsageDashboardController",
    );
    const runtime = await fs.readFile(
      path.join(cwd, "apps", app, "src", "usage-dashboard", "UsageDashboardRuntime.ts"),
      "utf-8",
    );
    expect(runtime).toContain(`apps/${app}/src/saasDemo.ts failed to load`);
    await expect(fs.access(path.join(cwd, "apps", "api-server"))).rejects.toThrow();
  });

  it("should distinguish a missing workspace from a missing API app", async () => {
    const cwd = await createWorkspace();
    await fs.rm(path.join(cwd, "pnpm-workspace.yaml"));
    const messages: string[] = [];
    const runtime = createCrocoCommandRuntime({ stdout: (message) => messages.push(message) });
    const result = await runWithCrocoCommandRuntime(runtime, () =>
      runGenerateUsageDashboard({ cwd }),
    );
    expect(result).toBeNull();
    expect(messages).toEqual(["No Croco workspace detected. Run from a Croco project."]);
    await expect(
      fs.access(path.join(cwd, "apps", "api-server", "src", "usage-dashboard")),
    ).rejects.toThrow();
  });

  it("should distinguish a workspace without an API app", async () => {
    const cwd = await createWorkspace();
    await fs.rm(path.join(cwd, "apps", "api-server"), { recursive: true });
    const messages: string[] = [];
    const runtime = createCrocoCommandRuntime({ stdout: (message) => messages.push(message) });
    const result = await runWithCrocoCommandRuntime(runtime, () =>
      runGenerateUsageDashboard({ cwd, page: false }),
    );
    expect(result).toBeNull();
    expect(messages).toEqual([
      "No API server app detected in apps/ (checked api-server, api, server, backend).",
    ]);
    await expect(fs.access(path.join(cwd, "apps", "api-server"))).rejects.toThrow();
  });

  it.each(["api", "server", "backend"])(
    "should validate the detected apps/%s manifest before writing",
    async (app) => {
      const cwd = await createWorkspace({ apiServerManifest: "{}" });
      await fs.rename(path.join(cwd, "apps", "api-server"), path.join(cwd, "apps", app));
      await expect(runGenerateUsageDashboard({ cwd, page: false })).rejects.toThrow(
        `Missing dependencies in apps/${app}/package.json`,
      );
      await expect(
        fs.access(
          path.join(cwd, "apps", app, "src", "usage-dashboard", "UsageDashboardRuntime.ts"),
        ),
      ).rejects.toThrow();
    },
  );
  it("should create a usage dashboard API and console page", async () => {
    const cwd = await createWorkspace();

    const result = await runGenerateUsageDashboard({ cwd });
    const usageDir = path.join(cwd, "apps", "api-server", "src", "usage-dashboard");
    const controllerPath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "controllers",
      "UsageDashboardController.ts",
    );
    const serviceContent = await fs.readFile(
      path.join(usageDir, "UsageDashboardService.ts"),
      "utf-8",
    );
    const problemsContent = await fs.readFile(
      path.join(usageDir, "UsageDashboardProblems.ts"),
      "utf-8",
    );
    const controllerContent = await fs.readFile(controllerPath, "utf-8");
    const appContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "app.ts"),
      "utf-8",
    );
    const pageContent = await fs.readFile(
      path.join(cwd, "apps", "console-web", "pages", "usage", "Page.tsx"),
      "utf-8",
    );
    const runtimeContent = await fs.readFile(
      path.join(usageDir, "UsageDashboardRuntime.ts"),
      "utf-8",
    );
    const routeContent = await fs.readFile(
      path.join(cwd, "apps", "console-web", "pages", "usage", "route.ts"),
      "utf-8",
    );

    expect(result?.api.files.map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
      "created",
      "created",
    ]);
    expect(result?.api.registration.status).toBe("updated");
    expect(result?.page?.files.map((file) => file.status)).toEqual(["created", "created"]);
    expect(controllerContent).toContain('import { Component } from "@croco/framework-context";');
    expect(controllerContent).toContain("@Component()");
    expect(readGeneratedUsageDashboardRoute(controllerContent)).toEqual({
      controllerPath: "/ops",
      contractPath: "/ops/usage",
      methodDecorator: "usageDashboardSnapshotRoute",
      resolvedMethodPath: "/usage",
    });
    expect(controllerContent).toContain('import { ProblemCategory } from "@croco/problems-core";');
    expect(controllerContent).toContain("@ResponseSchema(usageDashboardSnapshotSchema)");
    expect(controllerContent).toContain("const usageDashboardSnapshotSchema = z.object");
    expect(controllerContent).toContain('await import("../usage-dashboard/UsageDashboardRuntime")');
    expect(controllerContent).toContain('const tenantId = ctx.header("x-tenant-id");');
    expect(controllerContent).toContain('throw new RequestValidationProblem("query", [');
    expect(controllerContent).toContain(
      '{ path: "tenantId", message: "Expected a single query value" },',
    );
    expect(controllerContent).toContain("return queryTenantId;");
    expect(controllerContent).not.toContain("queryTenantId[0]");
    expect(controllerContent).toContain("const values = (Array.isArray(value) ? value : [value])");
    expect(controllerContent).toContain(
      "@UseGuards(UsageDashboardAuthGuard, UsageDashboardRolesGuard)\nexport class UsageDashboardController {",
    );
    expect(controllerContent).toContain('@Get(usageDashboardSnapshotRoute)\n  @Roles("admin")\n');
    assertGeneratedQueryHelpersTypecheck(controllerContent);
    expect(serviceContent).toContain("export type UsageDashboardSnapshot");
    expect(serviceContent).toContain("export type UsageDashboardBillingDeliverySnapshot");
    expect(serviceContent).toContain("readonly planVersionRef: string | null;");
    expect(serviceContent).toContain(
      "readonly billingDelivery: UsageDashboardBillingDeliverySnapshot | null;",
    );
    expect(serviceContent).toContain("return await readModel.getSnapshot(tenantId, meterIds)");
    expect(serviceContent).toContain(".filter(isRequiredBillingMeter)");
    expect(serviceContent).toContain("planVersionRef: readPlanVersionRef(subscription)");
    expect(serviceContent).toContain('return "billing" in meter && meter.billing === "required";');
    expect(serviceContent).toContain('!("planVersionRef" in subscription)');
    expect(serviceContent).toContain('"near_quota"');
    expect(serviceContent).toContain("resolveOverageState");
    expect(serviceContent).toContain("return await this.dependencies.meterRegistry.getByTenant");
    expect(serviceContent).toContain('period: "billing_cycle"');
    expect(serviceContent).not.toContain("externalCustomerId");
    expect(serviceContent).not.toContain("externalSubscriptionId");
    expect(problemsContent).toContain("UsageDashboardTenantRequiredProblem");
    expect(problemsContent).toContain("UsageDashboardProviderUnavailableProblem");
    expect(problemsContent).toContain(
      'import { Problem, ProblemCategory } from "@croco/problems-core";',
    );
    expect(problemsContent).toContain(
      'import type { ProblemDetails, ProblemOptions } from "@croco/problems-core";',
    );
    expect(problemsContent).not.toContain("type ProblemDetails, type ProblemOptions");
    expect(problemsContent).toContain(CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable);
    expect(problemsContent).toContain(
      CLI_LEGACY_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
    );
    expect(problemsContent).toContain("type UsageDashboardProblemJson = ProblemDetails");
    expect(problemsContent).toContain("options?: ProblemOptions");
    expect(problemsContent).toContain("toJSON(): UsageDashboardProblemJson");
    expect(problemsContent).toContain("return { ...super.toJSON(), legacyCode: this.legacyCode };");
    expect(problemsContent).not.toContain("usageDashboardProblemMetadata");
    expect(runtimeContent).toContain("formatRuntimeImportError(error)");
    expect(runtimeContent).toContain("{ cause: error }");
    expect(appContent).toContain(
      "import { UsageDashboardController } from './controllers/UsageDashboardController';",
    );
    expect(appContent).toContain("controllers: [OperationsController, UsageDashboardController]");
    expect(pageContent).toContain("const API_PATH = '/ops/usage';");
    expect(pageContent).toContain("credentials: 'same-origin'");
    expect(pageContent).toContain("Sign in with an admin account to view tenant usage.");
    expect(pageContent).toContain("typeof window === 'undefined'");
    expect(pageContent).toContain("Loading usage");
    expect(pageContent).toContain("meter needs quota attention");
    expect(pageContent).toContain("<h2>Billing delivery</h2>");
    expect(pageContent).toContain("snapshot.billingDelivery.retryCount");
    expect(pageContent).toContain("snapshot.billingDelivery.terminalFailureCount");
    expect(pageContent).toContain("snapshot.billingDelivery.oldestPendingAgeMs");
    expect(pageContent).toContain("snapshot.billingDelivery.recoveryCommand");
    expect(routeContent).toContain("path: '/usage'");
  }, 30_000);

  it("should support API-only workspaces", async () => {
    const cwd = await createWorkspace({ consoleWeb: false });

    const result = await runGenerateUsageDashboard({ cwd });

    expect(result?.api.files.map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
      "created",
      "created",
    ]);
    expect(result?.page).toBeNull();
    await expect(
      fs.access(path.join(cwd, "apps", "console-web", "pages", "usage", "Page.tsx")),
    ).rejects.toThrow();
  });

  it("registers in app.ts when the server entrypoint only starts the app", async () => {
    const cwd = await createWorkspace();
    await fs.writeFile(
      path.join(cwd, "apps", "api-server", "src", "app.ts"),
      `import { createApp } from '@croco/transports-http';
import { OperationsController } from './controllers/OperationsController';

const controllers = [OperationsController];

export function createCrocoDiGraphRoots() {
  return controllers;
}

export function createCrocoApp() {
  return createApp({
    controllers,
  });
}
`,
    );
    await fs.writeFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      `import { createCrocoApp } from './app';

const app = createCrocoApp();
await app.listen(3000);
`,
    );

    const result = await runGenerateUsageDashboard({ cwd, page: false });
    const appContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "app.ts"),
      "utf-8",
    );
    const indexContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      "utf-8",
    );

    expect(result?.api.registration.status).toBe("updated");
    expect(appContent).toContain(
      "import { UsageDashboardController } from './controllers/UsageDashboardController';",
    );
    expect(appContent).toContain(
      "const controllers = [OperationsController, UsageDashboardController];",
    );
    expect(indexContent).not.toContain("addControllers");
  });

  it("registers in the canonical application module when present", async () => {
    const cwd = await createWorkspace();
    const appPath = path.join(cwd, "apps", "api-server", "src", "app.ts");
    const applicationModulePath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "applicationModule.ts",
    );
    await fs.writeFile(
      appPath,
      `import { createApp } from '@croco/transports-http';

export function createCrocoApp(runtime: unknown) {
  return createApp(createHttpAppConfig(runtime));
}
`,
    );
    await fs.writeFile(
      applicationModulePath,
      `import { OperationsController } from './controllers/OperationsController';

export const SAAS_APPLICATION_CONTROLLERS = [OperationsController];
`,
    );

    const result = await runGenerateUsageDashboard({ cwd, page: false });
    const appContent = await fs.readFile(appPath, "utf-8");
    const applicationModuleContent = await fs.readFile(applicationModulePath, "utf-8");

    expect(result?.api.registration.status).toBe("updated");
    expect(appContent).not.toContain("UsageDashboardController");
    expect(applicationModuleContent).toContain(
      "import { UsageDashboardController } from './controllers/UsageDashboardController';",
    );
    expect(applicationModuleContent).toContain(
      "export const SAAS_APPLICATION_CONTROLLERS = [OperationsController, UsageDashboardController];",
    );
  });

  it("falls back to index.ts when app.ts only exposes DI graph roots", async () => {
    const cwd = await createWorkspace();
    await fs.writeFile(
      path.join(cwd, "apps", "api-server", "src", "applicationModule.ts"),
      `export { SAAS_APPLICATION_CONTROLLERS } from './compositionRoot';
`,
    );
    await fs.writeFile(
      path.join(cwd, "apps", "api-server", "src", "app.ts"),
      `import { OperationsController } from './controllers/OperationsController';

const controllers = [OperationsController];

export function createCrocoDiGraphRoots() {
  return controllers;
}
`,
    );
    await fs.writeFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      `import { createApp } from '@croco/transports-http';
import { OperationsController } from './controllers/OperationsController';

const app = createApp({
  controllers: [OperationsController],
});

await app.listen(3000);
`,
    );

    const result = await runGenerateUsageDashboard({ cwd, page: false });
    const appContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "app.ts"),
      "utf-8",
    );
    const indexContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      "utf-8",
    );

    expect(result?.api.registration.status).toBe("updated");
    expect(appContent).not.toContain("UsageDashboardController");
    expect(indexContent).toContain(
      "import { UsageDashboardController } from './controllers/UsageDashboardController';",
    );
    expect(indexContent).toContain("controllers: [OperationsController, UsageDashboardController]");
  });

  it("should respect no-page mode when console web exists", async () => {
    const cwd = await createWorkspace();

    const result = await runGenerateUsageDashboard({ cwd, page: false });

    expect(result?.page).toBeNull();
    await expect(
      fs.access(path.join(cwd, "apps", "console-web", "pages", "usage", "Page.tsx")),
    ).rejects.toThrow();
  });

  it("should not write files in dry-run mode", async () => {
    const cwd = await createWorkspace();

    const result = await runGenerateUsageDashboard({ cwd, dryRun: true });

    expect(result?.api.files.map((file) => file.status)).toEqual([
      "skipped-dry-run",
      "skipped-dry-run",
      "skipped-dry-run",
      "skipped-dry-run",
      "skipped-dry-run",
      "skipped-dry-run",
    ]);
    expect(result?.page?.files.map((file) => file.status)).toEqual([
      "skipped-dry-run",
      "skipped-dry-run",
    ]);
    await expect(
      fs.access(
        path.join(cwd, "apps", "api-server", "src", "controllers", "UsageDashboardController.ts"),
      ),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(cwd, "apps", "console-web", "pages", "usage", "Page.tsx")),
    ).rejects.toThrow();
    expect(await readApiEntry(cwd)).not.toContain("UsageDashboardController");
  });

  it("should skip then overwrite existing generated files", async () => {
    const cwd = await createWorkspace();

    await runGenerateUsageDashboard({ cwd });
    const skipped = await runGenerateUsageDashboard({ cwd });
    const overwritten = await runGenerateUsageDashboard({ cwd, overwrite: true });

    expect(skipped?.api.files.map((file) => file.status)).toEqual([
      "exists-no-overwrite",
      "exists-no-overwrite",
      "exists-no-overwrite",
      "exists-no-overwrite",
      "exists-no-overwrite",
      "exists-no-overwrite",
    ]);
    expect(skipped?.page?.files.map((file) => file.status)).toEqual([
      "exists-no-overwrite",
      "exists-no-overwrite",
    ]);
    expect(overwritten?.api.files.map((file) => file.status)).toEqual([
      "overwritten",
      "overwritten",
      "overwritten",
      "overwritten",
      "overwritten",
      "overwritten",
    ]);
    expect(overwritten?.api.registration.status).toBe("updated-idempotent");
  }, 60_000);

  it("should apply custom route paths", async () => {
    const cwd = await createWorkspace();

    await runGenerateUsageDashboard({
      cwd,
      apiPath: "/admin/tenants/usage",
      pagePath: "/admin/usage",
    });
    const controllerContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "controllers", "UsageDashboardController.ts"),
      "utf-8",
    );
    const routeContent = await fs.readFile(
      path.join(cwd, "apps", "console-web", "pages", "usage", "route.ts"),
      "utf-8",
    );

    expect(readGeneratedUsageDashboardRoute(controllerContent)).toEqual({
      controllerPath: "/admin/tenants",
      contractPath: "/admin/tenants/usage",
      methodDecorator: "usageDashboardSnapshotRoute",
      resolvedMethodPath: "/usage",
    });
    expect(routeContent).toContain("path: '/admin/usage'");
  });

  describe("generated route access", () => {
    let cwd!: string;
    let requestUsage!: UsageDashboardRequest;
    let readUsageProblemResponses!: () => readonly { code: string; status: number }[];
    let createUsageDashboardService!: () => Promise<GeneratedUsageDashboardService>;
    let meteringFailure!: Error;
    let meteringRejection!: { reason: string };

    beforeAll(async () => {
      cwd = await createWorkspace({
        consoleWeb: false,
        tempPrefix: path.join(process.cwd(), ".usage-dashboard-access-"),
      });
      await runGenerateUsageDashboard({ cwd });
      await linkWorkspacePackages(cwd, ["auth-core", "protocols-rest", "transports-http"]);
      const apiSrc = path.join(cwd, "apps", "api-server", "src");
      await fs.writeFile(path.join(apiSrc, "saasDemo.ts"), usageDashboardRuntimeFixture());
      await fs.writeFile(path.join(apiSrc, "usageDashboardHarness.ts"), usageDashboardHarness());
      ({
        requestUsage,
        readUsageProblemResponses,
        createUsageDashboardService,
        meteringFailure,
        meteringRejection,
      } = await importGeneratedModule<{
        requestUsage: UsageDashboardRequest;
        readUsageProblemResponses: () => readonly { code: string; status: number }[];
        createUsageDashboardService: () => Promise<GeneratedUsageDashboardService>;
        meteringFailure: Error;
        meteringRejection: { reason: string };
      }>(path.join(apiSrc, "usageDashboardHarness.ts")));
    }, 60_000);

    afterAll(async () => {
      await fs.rm(cwd, { force: true, recursive: true });
    });

    it("rejects requests without an authenticated user", async () => {
      const response = await requestUsage({ user: null, tenantId: "tenant_globex" });
      const body = await response.text();

      expect(response.status).toBe(401);
      expect(JSON.parse(body)).toMatchObject({ code: "UNAUTHORIZED" });
      expect(body).not.toContain("tenant_globex");
    });

    it("rejects requests when no auth provider is wired", async () => {
      const response = await requestUsage({ tenantId: "tenant_globex" });

      expect(response.status).toBe(401);
    });

    it("rejects authenticated users without the admin role", async () => {
      const response = await requestUsage({
        user: { id: "user_member", tenantId: "tenant_acme", roles: ["member"], permissions: [] },
        tenantId: "tenant_globex",
      });

      const body = await response.text();

      expect(response.status).toBe(403);
      expect(JSON.parse(body)).toMatchObject({ code: "FORBIDDEN" });
      expect(body).not.toContain("tenant_globex");
    });

    it("returns the selected tenant snapshot to admins", async () => {
      const response = await requestUsage({
        user: { id: "user_admin", roles: ["admin"], permissions: [] },
        tenantId: "tenant_globex",
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        tenantId: "tenant_globex",
        subscriptionStatus: "none",
        meters: [{ meterId: "requests", usage: 7 }],
      });
    });

    it.each(["synchronous", "asynchronous", "non_error"])(
      "returns the declared Problem for a metering failure (%s)",
      async (failure) => {
        const response = await requestUsage({
          user: { id: "user_admin", roles: ["admin"], permissions: [] },
          tenantId: `tenant_${failure}`,
        });

        expect(response.status).toBe(500);
        const body = await response.text();
        expect(JSON.parse(body)).toMatchObject({
          code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
          status: 500,
        });
        expect(body).not.toContain("metering backend failure");
      },
    );

    it("preserves the cause of a metering rejection for service callers", async () => {
      const service = await createUsageDashboardService();

      const problem = service.getSnapshot("tenant_asynchronous");
      await expect(problem).rejects.toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
      });
      const error = (await problem.catch((cause: unknown) => cause)) as Error;
      expect(error.cause).toBe(meteringFailure);
    });

    it("preserves a non-Error rejection value for service callers", async () => {
      const service = await createUsageDashboardService();

      const problem = service.getSnapshot("tenant_non_error");
      await expect(problem).rejects.toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
      });
      const error = (await problem.catch((cause: unknown) => cause)) as Error;
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).cause).toBe(meteringRejection);
    });

    it("declares the guard rejections in the route contract", () => {
      expect(readUsageProblemResponses()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "UNAUTHORIZED", status: 401 }),
          expect.objectContaining({ code: "FORBIDDEN", status: 403 }),
        ]),
      );
    });
  });

  it("rejects invalid route paths with a stable diagnostic code", async () => {
    const cwd = await createWorkspace();

    await expect(runGenerateUsageDashboard({ cwd, apiPath: " " })).rejects.toMatchObject({
      code: CLI_DIAGNOSTIC_CODES.usageDashboardInvalidRoutePath,
    });
  });

  it("should reject missing generated API dependencies before writing files", async () => {
    const cwd = await createWorkspace({ apiServerManifest: "{}" });

    await expect(runGenerateUsageDashboard({ cwd })).rejects.toThrow(
      "Missing dependencies in apps/api-server/package.json for generated imports: @croco/problems-core, @croco/billing-core, @croco/entitlements-core, @croco/metering-core, @croco/tenant-core, @croco/auth-core, @croco/framework-context, @croco/protocols-rest, @croco/transports-http, zod.",
    );
    await expect(
      fs.access(
        path.join(cwd, "apps", "api-server", "src", "controllers", "UsageDashboardController.ts"),
      ),
    ).rejects.toThrow();
  });

  it("should distinguish zero quota, unlimited quota and invalid quota in generated overage states", async () => {
    const cwd = await createWorkspace({
      consoleWeb: false,
      tempPrefix: path.join(process.cwd(), ".usage-dashboard-quota-"),
    });

    try {
      await runGenerateUsageDashboard({ cwd });
      const { resolveOverageState } = await importGeneratedModule<GeneratedServiceModule>(
        path.join(cwd, "apps", "api-server", "src", "usage-dashboard", "UsageDashboardService.ts"),
      );
      const cases = [
        {
          usage: 1,
          quota: 0,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "over_quota_blocked",
        },
        {
          usage: 1,
          quota: 0,
          overagePolicy: "WARN",
          allowOverQuota: false,
          expected: "over_quota_warn",
        },
        {
          usage: 1,
          quota: 0,
          overagePolicy: "ALLOW_WITH_OVERAGE",
          allowOverQuota: false,
          expected: "overage_allowed",
        },
        {
          usage: 1,
          quota: 0,
          overagePolicy: null,
          allowOverQuota: true,
          expected: "overage_allowed",
        },
        {
          usage: 1,
          quota: 0,
          overagePolicy: null,
          allowOverQuota: false,
          expected: "over_quota_blocked",
        },
        {
          usage: 0,
          quota: 0,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "within_quota",
        },
        {
          usage: 17,
          quota: null,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "within_quota",
        },
        {
          usage: 7,
          quota: 10,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "within_quota",
        },
        {
          usage: 8,
          quota: 10,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "near_quota",
        },
        {
          usage: 10,
          quota: 10,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "near_quota",
        },
        {
          usage: 11,
          quota: 10,
          overagePolicy: "BLOCK",
          allowOverQuota: false,
          expected: "over_quota_blocked",
        },
      ] as const;
      for (const { expected, ...options } of cases) {
        expect(resolveOverageState(options), JSON.stringify(options)).toBe(expected);
      }
      for (const quota of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() =>
          resolveOverageState({ usage: 1, quota, overagePolicy: "BLOCK", allowOverQuota: false }),
        ).toThrow(
          expect.objectContaining({ code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable }),
        );
      }
    } finally {
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });

  it("should preserve zero quota policy states in generated meter and entitlement snapshots", async () => {
    const cwd = await createWorkspace({
      consoleWeb: false,
      tempPrefix: path.join(process.cwd(), ".usage-dashboard-quota-snapshot-"),
    });

    try {
      await runGenerateUsageDashboard({ cwd });
      const { UsageDashboardService } = await importGeneratedModule<GeneratedServiceModule>(
        path.join(cwd, "apps", "api-server", "src", "usage-dashboard", "UsageDashboardService.ts"),
      );
      let featureQuota = 0;
      const service = new UsageDashboardService({
        tenantStore: {
          async findById() {
            return { id: "tenant_acme", settings: { features: [] } };
          },
        },
        billingService: {
          async getSubscription() {
            return null;
          },
        },
        meterRegistry: {
          async getByTenant() {
            return [
              { meterId: "blocked", quota: 0 },
              { meterId: "warned", quota: 25, metadata: { featureKey: "warned" } },
              { meterId: "allowed", quota: 0, allowOverQuota: true },
              { meterId: "unlimited" },
            ];
          },
        },
        meteringService: {
          async getUsage() {
            return 3;
          },
        },
        entitlementManager: {
          async check() {
            return {
              granted: true,
              type: "quota",
              usage: 3,
              quota: featureQuota,
              overagePolicy: "WARN",
            };
          },
        },
      });
      await expect(service.getSnapshot("tenant_acme")).resolves.toMatchObject({
        meters: [
          {
            meterId: "blocked",
            quota: 0,
            remaining: 0,
            percentUsed: null,
            overageState: "over_quota_blocked",
          },
          {
            meterId: "warned",
            quota: 0,
            remaining: 0,
            percentUsed: null,
            overageState: "over_quota_warn",
          },
          { meterId: "allowed", quota: 0, overageState: "overage_allowed" },
          {
            meterId: "unlimited",
            quota: null,
            remaining: null,
            percentUsed: null,
            overageState: "within_quota",
          },
        ],
        features: [{ featureKey: "warned", quota: 0, overageState: "over_quota_warn" }],
      });
      featureQuota = -1;
      await expect(service.getSnapshot("tenant_acme")).rejects.toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
      });
    } finally {
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });

  it("should wrap async meter registry failures in generated provider problems", async () => {
    const cwd = await createWorkspace({
      consoleWeb: false,
      tempPrefix: path.join(process.cwd(), ".usage-dashboard-runtime-"),
    });

    try {
      await runGenerateUsageDashboard({ cwd });
      const usageDir = path.join(cwd, "apps", "api-server", "src", "usage-dashboard");
      const { UsageDashboardService } = await importGeneratedModule<GeneratedServiceModule>(
        path.join(usageDir, "UsageDashboardService.ts"),
      );
      const service = new UsageDashboardService({
        tenantStore: {
          async findById() {
            return {
              id: "tenant_acme",
              slug: "acme",
              name: "Acme",
              status: "trial",
              settings: { features: [] },
            };
          },
        },
        billingService: {
          async getSubscription() {
            return null;
          },
        },
        meterRegistry: {
          async getByTenant() {
            throw new Error("registry down");
          },
        },
        meteringService: {
          async getUsage() {
            return 0;
          },
        },
        entitlementManager: {
          async check(_tenantId: string, featureKey: string) {
            return {
              featureKey,
              granted: false,
              type: "boolean",
            };
          },
        },
      });

      let caught: unknown;
      try {
        await service.getSnapshot("tenant_acme");
      } catch (error) {
        caught = error;
      }

      expect(caught).toMatchObject({
        name: "UsageDashboardProviderUnavailableProblem",
        code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
        legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
        detail: expect.stringContaining("meter registry is unavailable: registry down"),
      });
      expect(typeof (caught as { toJSON?: unknown }).toJSON).toBe("function");
      expect((caught as { toJSON: () => unknown }).toJSON()).toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
        status: 500,
        legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.usageDashboardProviderUnavailable,
      });
    } finally {
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });

  it("should expose version-pinned provider delivery drift from an optional read model", async () => {
    const cwd = await createWorkspace({
      consoleWeb: false,
      tempPrefix: path.join(process.cwd(), ".usage-dashboard-delivery-"),
    });

    try {
      await runGenerateUsageDashboard({ cwd });
      const usageDir = path.join(cwd, "apps", "api-server", "src", "usage-dashboard");
      const { UsageDashboardService } = await importGeneratedModule<GeneratedServiceModule>(
        path.join(usageDir, "UsageDashboardService.ts"),
      );
      const billingDelivery = {
        localUsage: 110,
        providerAcceptedUsage: 80,
        usageDrift: 30,
        backlogCount: 1,
        oldestPendingAgeMs: 1_000,
        retryCount: 1,
        terminalFailureCount: 0,
        recoveryCommand: "pnpm demo:scenario",
      };
      let receivedMeterIds: readonly string[] = [];
      const service = new UsageDashboardService({
        tenantStore: {
          async findById() {
            return {
              id: "tenant_acme",
              slug: "acme",
              name: "Acme",
              status: "trial",
              settings: { features: [] },
            };
          },
        },
        billingService: {
          async getSubscription() {
            return {
              planId: "team",
              planVersionRef: "team@v1",
              status: "active",
              currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
            };
          },
        },
        meterRegistry: {
          async getByTenant() {
            return [
              {
                tenantId: "tenant_acme",
                meterId: "api_requests",
                type: "COUNT",
                billing: "required",
                quota: 100,
                allowOverQuota: true,
                metadata: { unit: "request" },
              },
              {
                tenantId: "tenant_acme",
                meterId: "internal_events",
                type: "COUNT",
                quota: 1_000,
                allowOverQuota: true,
                metadata: { unit: "event" },
              },
            ];
          },
        },
        meteringService: {
          async getUsage() {
            return 110;
          },
        },
        entitlementManager: {
          async check(_tenantId: string, featureKey: string) {
            return { featureKey, granted: false, type: "boolean" };
          },
        },
        usageBillingReadModel: {
          async getSnapshot(_tenantId: string, meterIds: readonly string[]) {
            receivedMeterIds = meterIds;
            return billingDelivery;
          },
        },
      });

      await expect(service.getSnapshot("tenant_acme")).resolves.toMatchObject({
        planVersionRef: "team@v1",
        billingDelivery,
      });
      expect(receivedMeterIds).toEqual(["api_requests"]);
    } finally {
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });
});

async function createWorkspace(
  options: {
    apiServerManifest?: string;
    consoleWeb?: boolean;
    tempPrefix?: string;
  } = {},
): Promise<string> {
  const { consoleWeb = true } = options;
  const cwd = await fs.mkdtemp(
    options.tempPrefix ?? path.join(os.tmpdir(), "croco-cli-usage-dashboard-"),
  );

  await fs.mkdir(path.join(cwd, "apps", "api-server", "src", "controllers"), {
    recursive: true,
  });
  await fs.writeFile(path.join(cwd, "pnpm-workspace.yaml"), "packages: []\n");
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "package.json"),
    options.apiServerManifest ??
      packageManifest([
        "@croco/auth-core",
        "@croco/billing-core",
        "@croco/entitlements-core",
        "@croco/framework-context",
        "@croco/metering-core",
        "@croco/problems-core",
        "@croco/protocols-rest",
        "@croco/tenant-core",
        "@croco/transports-http",
        "zod",
      ]),
  );
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "src", "app.ts"),
    `import { createApp } from '@croco/transports-http';
import { OperationsController } from './controllers/OperationsController';

export function createCrocoApp() {
  return createApp({
    controllers: [OperationsController],
  });
}
`,
  );

  if (consoleWeb) {
    await fs.mkdir(path.join(cwd, "apps", "console-web"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "apps", "console-web", "package.json"),
      packageManifest(["@croco/meta-vite", "react"]),
    );
  }

  return cwd;
}

async function readApiEntry(cwd: string): Promise<string> {
  return fs.readFile(path.join(cwd, "apps", "api-server", "src", "app.ts"), "utf-8");
}

function readGeneratedUsageDashboardRoute(controllerContent: string): {
  readonly controllerPath: string;
  readonly contractPath: string;
  readonly methodDecorator: string;
  readonly resolvedMethodPath: string;
} {
  const controllerPath = readStringCapture(
    controllerContent,
    /@Controller\("([^"]+)"\)/,
    "controller path",
  );
  const contractPath = readStringCapture(
    controllerContent,
    /const usageDashboardSnapshotRoute = defineRouteContract\(\{[\s\S]*?path: "([^"]+)"/,
    "usage dashboard contract path",
  );
  const methodDecorator = readStringCapture(
    controllerContent,
    /@Get\(([A-Za-z0-9_]+)\)/,
    "usage dashboard method decorator",
  );

  return {
    controllerPath,
    contractPath,
    methodDecorator,
    resolvedMethodPath: resolveControllerRelativeRoutePath(controllerPath, contractPath),
  };
}

function readStringCapture(content: string, pattern: RegExp, label: string): string {
  const value = pattern.exec(content)?.[1];

  if (!value) {
    throw new Error(`Could not read generated ${label}.`);
  }

  return value;
}

function resolveControllerRelativeRoutePath(controllerPath: string, routePath: string): string {
  if (controllerPath === "") {
    return routePath === "/" ? "" : routePath;
  }

  if (routePath === controllerPath) {
    return "";
  }

  if (routePath.startsWith(`${controllerPath}/`)) {
    return routePath.slice(controllerPath.length);
  }

  return routePath;
}

function packageManifest(packageNames: readonly string[]): string {
  return JSON.stringify(
    {
      dependencies: Object.fromEntries(
        packageNames.map((packageName) => [packageName, "workspace:*"]),
      ),
    },
    null,
    2,
  );
}

function assertGeneratedQueryHelpersTypecheck(controllerContent: string): void {
  const helpersStart = controllerContent.indexOf("function readTenantId");
  expect(helpersStart).toBeGreaterThanOrEqual(0);

  const source = `type CrocoHttpContext = {
  header(name: string): string | undefined;
  query(name: string): string | string[] | undefined;
};

declare class RequestValidationProblem {
  constructor(source: "query", issues: Array<{ path: string; message: string }>);
}

${controllerContent.slice(helpersStart)}`;
  const fileName = path.join(process.cwd(), "generated-usage-dashboard-query-helpers.ts");
  const compilerOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const getSourceFile = host.getSourceFile.bind(host);

  host.getSourceFile = (...args) => {
    const [requestedFileName, languageVersion] = args;

    if (requestedFileName === fileName) {
      return ts.createSourceFile(fileName, source, languageVersion, true);
    }

    return getSourceFile(...args);
  };

  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([fileName], compilerOptions, host));
  expect(
    diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
  ).toEqual([]);
}

async function importGeneratedModule<T>(filePath: string): Promise<T> {
  return (await import(pathToFileURL(filePath).href)) as T;
}

// The generated app imports packages that @croco/cli does not depend on; link them the way the
// generated app's own workspace would.
async function linkWorkspacePackages(cwd: string, packageDirs: readonly string[]): Promise<void> {
  const scopeDir = path.join(cwd, "node_modules", "@croco");
  await fs.mkdir(scopeDir, { recursive: true });
  for (const packageDir of packageDirs) {
    await fs.symlink(
      fileURLToPath(new URL(`../../../${packageDir}`, import.meta.url)),
      path.join(scopeDir, packageDir),
      "dir",
    );
  }
}

function usageDashboardRuntimeFixture(): string {
  return `export const meteringFailure = new Error("metering backend failure");
export const meteringRejection = { reason: "metering backend failure" };

export const defaultSaasRuntime = {
  tenantStore: {
    async findById(id: string) {
      return { id, settings: { features: [] } };
    },
  },
  billingService: {
    async getSubscription() {
      return null;
    },
  },
  meterRegistry: {
    async getByTenant() {
      return [{ meterId: "requests", quota: 10 }];
    },
  },
  meteringService: {
    getUsage({ tenantId }: { tenantId: string }) {
      if (tenantId === "tenant_synchronous") {
        throw new Error("metering backend failure");
      }
      if (tenantId === "tenant_asynchronous") {
        return Promise.reject(meteringFailure);
      }
      if (tenantId === "tenant_non_error") {
        return Promise.reject(meteringRejection);
      }
      return Promise.resolve(7);
    },
  },
  entitlementManager: {
    async check(_tenantId: string, featureKey: string) {
      return { granted: true, featureKey, type: "boolean" };
    },
  },
};
`;
}

function usageDashboardHarness(): string {
  return `import { Container } from "@croco/framework-context";
import { buildContractGraph } from "@croco/protocols-core";
import { createApp } from "@croco/transports-http";
import { UsageDashboardController } from "./controllers/UsageDashboardController";
import { UsageDashboardAuthGuard } from "./usage-dashboard/UsageDashboardGuards";

export { createUsageDashboardService } from "./usage-dashboard/UsageDashboardRuntime";
export { meteringFailure, meteringRejection } from "./saasDemo";

export function readUsageProblemResponses() {
  return buildContractGraph([UsageDashboardController]).routes.flatMap((route) => route.problemResponses ?? []);
}

export async function requestUsage(options: { readonly user?: unknown; readonly tenantId: string }) {
  Container.reset();
  const authProvider = "user" in options ? { authenticate: async () => options.user } : undefined;
  Container.set(UsageDashboardAuthGuard, new UsageDashboardAuthGuard(authProvider));
  const app = createApp({ controllers: [UsageDashboardController], securityValidation: "off" });
  return app.fetch(
    new Request("http://localhost/ops/usage", { headers: { "x-tenant-id": options.tenantId } }),
  );
}
`;
}
