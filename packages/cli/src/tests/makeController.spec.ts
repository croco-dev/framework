import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildContractGraph } from "@croco/protocols-core";
import { afterEach, describe, expect, it } from "vitest";
import { createCrocoCommandRuntime, runWithCrocoCommandRuntime } from "../libs/cliRuntime.js";
import { generateController } from "../commands/makeController.js";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const protocolsRestEntry = path.resolve(testsDir, "../../../protocols-rest/src/index.ts");
const generatedModuleDirs: string[] = [];

afterEach(async () => {
  for (const dir of generatedModuleDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("generateController", () => {
  it.each(["api", "server", "backend"])("should generate in detected apps/%s", async (app) => {
    const cwd = await createWorkspace();
    await fs.rename(path.join(cwd, "apps", "api-server"), path.join(cwd, "apps", app));
    const result = await generateController("User", { cwd });
    const target = path.join(cwd, "apps", app, "src", "controllers", "UserController.ts");
    expect(result?.status).toBe("created");
    expect(result?.path).toBe(target);
    await expect(fs.access(target)).resolves.toBeUndefined();
    await expect(fs.access(path.join(cwd, "apps", "api-server"))).rejects.toThrow();
  });

  it("should distinguish a workspace without an API app", async () => {
    const cwd = await createWorkspace();
    await fs.rm(path.join(cwd, "apps", "api-server"), { recursive: true });
    const messages: string[] = [];
    const runtime = createCrocoCommandRuntime({ stdout: (message) => messages.push(message) });
    const result = await runWithCrocoCommandRuntime(runtime, () =>
      generateController("User", { cwd }),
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
      await expect(generateController("User", { cwd })).rejects.toThrow(
        `Missing dependencies in apps/${app}/package.json`,
      );
      await expect(
        fs.access(path.join(cwd, "apps", app, "src", "controllers", "UserController.ts")),
      ).rejects.toThrow();
    },
  );
  it("should create a controller file", async () => {
    const cwd = await createWorkspace();

    const result = await generateController("UserProfile", { cwd });
    const filePath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "controllers",
      "UserProfileController.ts",
    );
    const content = await fs.readFile(filePath, "utf-8");

    expect(result?.status).toBe("created");
    expect(result?.path).toBe(filePath);
    expect(content).toContain('@Controller("/user-profile")');
    expect(content).toContain("export class UserProfileController");
    expect(content).toContain("defineRouteContract");
    expect(content).toContain("createUserProfileRoute");
    expect(content).toContain("findAllUserProfileRoute");
    expect(content).toContain("findUserProfileByIdRoute");
    expect(content).toContain("updateUserProfileRoute");
    expect(content).toContain("deleteUserProfileRoute");
    expect(content).toContain("@Post(createUserProfileRoute)");
    expect(content).toContain("@Get(findAllUserProfileRoute)");
    expect(content).toContain("@Get(findUserProfileByIdRoute)");
    expect(content).toContain("@Put(updateUserProfileRoute)");
    expect(content).toContain("@Delete(deleteUserProfileRoute)");
    expect(content).toContain('@Param(findUserProfileByIdRoute, "id")');
    expect(content).toContain('@Param(updateUserProfileRoute, "id")');
    expect(content).toContain('@Param(deleteUserProfileRoute, "id")');
    expect(content).toContain("@Body(createUserProfileRoute)");
    expect(content).toContain("@Body(updateUserProfileRoute)");
    expect(content).toContain("problems: []");
    expect(content).toContain("RouteParam<typeof ");
    expect(content).toContain("RouteBody<typeof ");
    expect(content).toContain("RouteResponse<typeof ");
    expect(content).not.toContain("RouteContext");
  });

  it.each(["_2fa", "-2fa", "__-2fa", "_123", "___", "---"])(
    "should reject %s before creating a controller directory",
    async (name) => {
      const cwd = await createWorkspace();
      try {
        await expect(generateController(name, { cwd })).rejects.toMatchObject({
          code: "CROCO_CLI_NAME_INVALID",
        });
        await expect(fs.access(path.join(cwd, "apps", "api-server", "src"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["user-profile", "UserProfile", "user-profile"],
    ["User", "User", "user"],
    ["XMLParser", "XMLParser", "xml-parser"],
  ])("should preserve controller naming for %s", async (name, className, routeName) => {
    const cwd = await createWorkspace();
    try {
      const result = await generateController(name, { cwd });
      const target = path.join(
        cwd,
        "apps",
        "api-server",
        "src",
        "controllers",
        `${className}Controller.ts`,
      );
      expect(result).toMatchObject({ status: "created", name: className, path: target });
      const content = await fs.readFile(target, "utf-8");
      expect(content).toContain(`export class ${className}Controller {`);
      expect(content).toContain(`@Controller("/${routeName}")`);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("should throw for invalid names", async () => {
    const cwd = await createWorkspace();

    await expect(generateController("123User", { cwd })).rejects.toThrow("Invalid name: 123User");
  });

  it("should reject missing generated import dependencies before writing files", async () => {
    const cwd = await createWorkspace({ apiServerManifest: "{}" });
    const filePath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "controllers",
      "UserProfileController.ts",
    );

    await expect(generateController("UserProfile", { cwd })).rejects.toThrow(
      "Missing dependencies in apps/api-server/package.json for generated imports: @croco/protocols-rest, zod.",
    );
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  it("emits a controller that passes strict contract graph validation", async () => {
    const cwd = await createWorkspace({
      apiServerManifest: apiServerManifest([
        "@croco/protocols-rest",
        "@croco/transports-http",
        "zod",
      ]),
    });
    try {
      const result = await generateController("Invoice", { cwd });
      if (!result) throw new Error("controller was not generated");
      const InvoiceController = await importGeneratedController(result.path, "InvoiceController");

      const graph = buildContractGraph([InvoiceController], {
        strictProblemResponses: true,
        strictSchemas: true,
      });

      expect(
        graph.diagnostics.map(
          (diagnostic) =>
            `${diagnostic.severity.toUpperCase()} ${diagnostic.code} ${diagnostic.message}`,
        ),
      ).toEqual([]);
      expect(graph.controllers).toHaveLength(1);
      expect(graph.routes.map((route) => `${route.httpMethod} ${route.path}`)).toEqual([
        "POST /invoice",
        "GET /invoice",
        "GET /invoice/:id",
        "PUT /invoice/:id",
        "DELETE /invoice/:id",
      ]);

      const byMethodAndPath = new Map(
        graph.routes.map((route) => [`${route.httpMethod} ${route.path}`, route]),
      );

      for (const key of ["POST /invoice", "PUT /invoice/:id"]) {
        const route = byMethodAndPath.get(key);
        expect(route?.inputSchemas.body).toBe(route?.routeContract?.inputSchemas.body);
        expect(route?.params.some((param) => param.kind === "body")).toBe(true);
      }

      for (const key of ["GET /invoice/:id", "PUT /invoice/:id", "DELETE /invoice/:id"]) {
        const route = byMethodAndPath.get(key);
        const idParam = route?.params.find((param) => param.kind === "path" && param.name === "id");
        expect(idParam?.contractSchema).toBe(route?.routeContract?.inputSchemas.path);
        expect(idParam?.contractSchema).toBeTruthy();
      }

      for (const route of graph.routes) {
        expect(route.outputSchema).toBeTruthy();
        expect(route.outputSchema).toBe(route.routeContract?.outputSchema);
        expect(route.routeContract?.problemResponsesDeclared).toBe(true);
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("should not write files in dry-run mode", async () => {
    const cwd = await createWorkspace();
    const filePath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "controllers",
      "DryRunController.ts",
    );

    const result = await generateController("DryRun", { cwd, dryRun: true });

    expect(result?.status).toBe("skipped-dry-run");
    await expect(fs.access(filePath)).rejects.toThrow();
  });
});

async function createWorkspace(options: { apiServerManifest?: string } = {}): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "croco-cli-controller-"));

  await fs.mkdir(path.join(cwd, "apps", "api-server"), { recursive: true });
  await fs.writeFile(path.join(cwd, "pnpm-workspace.yaml"), "packages: []\n");
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "package.json"),
    options.apiServerManifest ??
      apiServerManifest(["@croco/protocols-rest", "@croco/transports-http", "zod"]),
  );

  return cwd;
}

function apiServerManifest(packageNames: readonly string[]): string {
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

async function importGeneratedController(
  sourcePath: string,
  exportName: string,
): Promise<new () => unknown> {
  const source = await fs.readFile(sourcePath, "utf-8");
  const moduleDir = await fs.mkdtemp(path.join(testsDir, ".generated-controller-"));
  generatedModuleDirs.push(moduleDir);
  const modulePath = path.join(moduleDir, path.basename(sourcePath));
  await fs.writeFile(
    modulePath,
    source.replace('"@croco/protocols-rest"', JSON.stringify(protocolsRestEntry)),
  );
  const module = (await import(pathToFileURL(modulePath).href)) as Record<
    string,
    new () => unknown
  >;
  const controller = module[exportName];
  if (!controller) throw new Error(`${exportName} was not exported from the generated controller`);
  return controller;
}
