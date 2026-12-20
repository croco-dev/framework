import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildContractGraph } from "@croco/protocols-core";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { createCrocoCommandRuntime, runWithCrocoCommandRuntime } from "../libs/cliRuntime.js";
import { runCreateDomain } from "../commands/createDomain.js";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const protocolsRestEntry = path.resolve(testsDir, "../../../protocols-rest/src/index.ts");
const generatedModuleDirs: string[] = [];

afterEach(async () => {
  for (const dir of generatedModuleDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("runCreateDomain", () => {
  it.each(["api", "server", "backend"])("should generate in detected apps/%s", async (app) => {
    const cwd = await createWorkspace();
    await fs.rename(path.join(cwd, "apps", "api-server"), path.join(cwd, "apps", app));
    const result = await runCreateDomain("User", { cwd });
    expect(result?.files).toHaveLength(5);
    expect(result?.registration?.status).toBe("updated");
    expect(await fs.readFile(path.join(cwd, "apps", app, "src", "index.ts"), "utf-8")).toContain(
      "UserController",
    );
    await expect(
      fs.access(path.join(cwd, "apps", app, "src", "domains", "user", "UserController.ts")),
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(cwd, "apps", "api-server"))).rejects.toThrow();
  });

  it("should distinguish a workspace without an API app", async () => {
    const cwd = await createWorkspace();
    await fs.rm(path.join(cwd, "apps", "api-server"), { recursive: true });
    const messages: string[] = [];
    const runtime = createCrocoCommandRuntime({ stdout: (message) => messages.push(message) });
    const result = await runWithCrocoCommandRuntime(runtime, () =>
      runCreateDomain("User", { cwd }),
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
      await expect(runCreateDomain("User", { cwd })).rejects.toThrow(
        `Missing dependencies in apps/${app}/package.json`,
      );
      await expect(
        fs.access(path.join(cwd, "apps", app, "src", "domains/user", "UserController.ts")),
      ).rejects.toThrow();
    },
  );
  it("should create an API server domain file set and register its controller", async () => {
    const cwd = await createWorkspace();

    const result = await runCreateDomain("User", { cwd });
    const domainDir = path.join(cwd, "apps", "api-server", "src", "domains", "user");
    const controllerContent = await fs.readFile(path.join(domainDir, "UserController.ts"), "utf-8");
    const serviceContent = await fs.readFile(path.join(domainDir, "UserService.ts"), "utf-8");
    const repositoryContent = await fs.readFile(path.join(domainDir, "UserRepository.ts"), "utf-8");
    const entityContent = await fs.readFile(path.join(domainDir, "UserEntity.ts"), "utf-8");
    const barrelContent = await fs.readFile(path.join(domainDir, "index.ts"), "utf-8");
    const entryContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      "utf-8",
    );

    expect(result?.files.map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
      "created",
    ]);
    expect(result?.registration?.status).toBe("updated");
    expect(controllerContent).toContain('@Controller("/user")');
    expect(controllerContent).toContain("export class UserController");
    expect(controllerContent).toContain("defineRouteContract");
    expect(controllerContent).toContain("@Post(createUserRoute)");
    expect(controllerContent).toContain("@Get(findAllUserRoute)");
    expect(controllerContent).toContain("@Get(findUserByIdRoute)");
    expect(controllerContent).toContain("@Put(updateUserRoute)");
    expect(controllerContent).toContain("@Delete(deleteUserRoute)");
    expect(controllerContent).toContain('@Param(findUserByIdRoute, "id")');
    expect(controllerContent).toContain('@Param(updateUserRoute, "id")');
    expect(controllerContent).toContain('@Param(deleteUserRoute, "id")');
    expect(controllerContent).toContain("@Body(createUserRoute)");
    expect(controllerContent).toContain("@Body(updateUserRoute)");
    expect(controllerContent).toContain("problems: []");
    expect(controllerContent).toContain("RouteParam<typeof ");
    expect(controllerContent).toContain("RouteBody<typeof ");
    expect(controllerContent).toContain("RouteResponse<typeof ");
    expect(controllerContent).not.toContain("RouteContext");
    expect(serviceContent).toContain("export class UserService");
    expect(repositoryContent).toContain(
      'import type { KeyedRepositoryResult, Repository } from "@croco/repository-core";',
    );
    expect(repositoryContent).toContain('import type { UserEntity } from "./UserEntity";');
    expect(repositoryContent).toContain(
      "export class UserRepository implements Repository<UserEntity, string>",
    );
    expect(repositoryContent).toContain("async findById(id: string): Promise<UserEntity | null>");
    expect(repositoryContent).toContain(
      "Promise<ReadonlyArray<KeyedRepositoryResult<string, UserEntity>>>",
    );
    expect(repositoryContent).toContain("async save(entity: UserEntity): Promise<UserEntity>");
    expect(repositoryContent).toContain("async deleteById(id: string): Promise<void>");
    expect(repositoryContent).not.toContain("extends Repository");
    expect(entityContent).not.toContain("@croco/repository-core");
    expect(entityContent).not.toContain("@Entity()");
    expect(entityContent).toContain("export class UserEntity");
    expect(barrelContent).toContain('export { UserController } from "./UserController";');
    expect(entryContent).toContain(
      "import { UserController } from './domains/user/UserController';",
    );
    expect(entryContent).toContain("app.addControllers([UserController]);");
  });

  it("emits a domain controller that passes strict contract graph validation", async () => {
    const cwd = await createWorkspace();
    try {
      await runCreateDomain("Invoice", { cwd });
      const controllerPath = path.join(
        cwd,
        "apps",
        "api-server",
        "src",
        "domains",
        "invoice",
        "InvoiceController.ts",
      );
      const InvoiceController = await importGeneratedController(
        controllerPath,
        "InvoiceController",
      );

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

      for (const key of ["POST /invoice", "PUT /invoice/:id"]) {
        const route = graph.routes.find(
          (candidate) => `${candidate.httpMethod} ${candidate.path}` === key,
        );
        expect(route?.params.some((param) => param.kind === "body")).toBe(true);
        expect(route?.inputSchemas.body).toBe(route?.routeContract?.inputSchemas.body);
      }

      for (const key of ["GET /invoice/:id", "PUT /invoice/:id", "DELETE /invoice/:id"]) {
        const route = graph.routes.find(
          (candidate) => `${candidate.httpMethod} ${candidate.path}` === key,
        );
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

  it.each([
    "standalone",
    "referenced",
    "nested entrypoint",
    "root entrypoint",
    "generated entrypoint",
  ])(
    "typechecks the generated domain and controller registration in a %s NodeNext ESM app",
    async (project) => {
      const cwd = await createWorkspace();
      try {
        const appDir = path.join(cwd, "apps", "api-server");
        const manifestPath = path.join(appDir, "package.json");
        const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
        await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, type: "module" }));
        const entryPath = path.join(appDir, "src", "index.ts");
        const rootEntry = project === "root entrypoint";
        const nestedEntry = project === "nested entrypoint";
        const bootstrapPath = path.join(appDir, "src", "bootstrap", "index.ts");
        if (rootEntry) {
          await fs.writeFile(
            path.join(appDir, "server.ts"),
            'import "./src/index.js";\nexport { OrderRepository } from "./src/domains/order/index.js";\n',
          );
          const domainDir = path.join(appDir, "src", "domains", "order");
          await fs.mkdir(domainDir, { recursive: true });
          await fs.writeFile(path.join(domainDir, "index.ts"), "export const custom = true;");
        } else if (nestedEntry) {
          await fs.mkdir(path.dirname(bootstrapPath));
          await fs.writeFile(
            bootstrapPath,
            'import "../index.js";\nexport * from "../domains/order/index.js";\n',
          );
        }
        await fs.writeFile(
          entryPath,
          `import { createApp } from "@croco/transports-http";
export const app = createApp({ controllers: [] });
`,
        );
        const packageDir = fileURLToPath(new URL("../../../", import.meta.url));
        const appConfigPath = path.join(
          appDir,
          project === "standalone" ? "tsconfig.json" : "tsconfig.app.json",
        );
        if (project !== "standalone") {
          await fs.writeFile(
            path.join(appDir, "tsconfig.json"),
            JSON.stringify({
              files: [],
              references: [
                ...(nestedEntry ? [{ path: "./tsconfig.test.json" }] : []),
                { path: "./tsconfig.app.json" },
              ],
            }),
          );
        }
        await fs.writeFile(
          appConfigPath,
          JSON.stringify({
            compilerOptions: {
              module: "NodeNext",
              experimentalDecorators: true,
              lib: ["ESNext"],
              noEmit: true,
              skipLibCheck: true,
              strict: true,
              types: [],
              paths: {
                "@croco/repository-core": [
                  path.join(packageDir, "repository-core", "src", "libs", "Repository.ts"),
                ],
              },
            },
            ...(rootEntry
              ? { files: ["server.ts"] }
              : {
                  include: [
                    nestedEntry
                      ? "src/bootstrap"
                      : project === "generated entrypoint"
                        ? "src/domains/*/index.ts"
                        : "src",
                  ],
                }),
            ...(project === "referenced" ? { exclude: ["src/domains/*/index.ts"] } : {}),
          }),
        );
        const bundlerConfigPath = path.join(appDir, "tsconfig.test.json");
        if (nestedEntry) {
          await fs.writeFile(
            bundlerConfigPath,
            JSON.stringify({
              extends: "./tsconfig.app.json",
              compilerOptions: { module: "ESNext", moduleResolution: "Bundler" },
              include: ["src"],
            }),
          );
        }

        const result = await runCreateDomain("Order", { cwd, overwrite: rootEntry });

        expect(result?.registration?.status).toBe("updated");
        expectToTypecheck(appConfigPath);
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("should create files without registering the controller", async () => {
    const cwd = await createWorkspace();

    const result = await runCreateDomain("Order", { cwd, register: false });
    const controllerPath = path.join(
      cwd,
      "apps",
      "api-server",
      "src",
      "domains",
      "order",
      "OrderController.ts",
    );
    const entryContent = await fs.readFile(
      path.join(cwd, "apps", "api-server", "src", "index.ts"),
      "utf-8",
    );

    expect(result?.files.map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
      "created",
    ]);
    expect(result?.registration).toBeNull();
    await expect(fs.access(controllerPath)).resolves.toBeUndefined();
    expect(entryContent).not.toContain("OrderController");
  });

  it("should throw for invalid names", async () => {
    const cwd = await createWorkspace();

    await expect(runCreateDomain("123User", { cwd })).rejects.toThrow("Invalid name: 123User");
  });

  it("should reject missing generated import dependencies before writing files", async () => {
    const cwd = await createWorkspace({ apiServerManifest: "{}" });
    const domainDir = path.join(cwd, "apps", "api-server", "src", "domains", "user");

    await expect(runCreateDomain("User", { cwd })).rejects.toThrow(
      "Missing dependencies in apps/api-server/package.json for generated imports: @croco/protocols-rest, zod, @croco/framework-context, @croco/repository-core.",
    );
    await expect(fs.access(path.join(domainDir, "UserController.ts"))).rejects.toThrow();
    await expect(fs.access(path.join(domainDir, "UserService.ts"))).rejects.toThrow();
    await expect(fs.access(path.join(domainDir, "UserRepository.ts"))).rejects.toThrow();
  });

  it("registers the generated controller in the production-app application controller list", async () => {
    const cwd = await createProductionAppWorkspace();

    const result = await runCreateDomain("Invoice", { cwd });
    const appSource = await fs.readFile(path.join(cwd, "apps/api-server/src/app.ts"), "utf-8");

    expect(result?.registration).toMatchObject({ status: "updated" });
    expect(appSource).toMatch(/const controllers = \[[^\]]*InvoiceController/);
    expect(appSource).toMatch(
      /import \{ InvoiceController \} from ["']\.\/domains\/invoice\/InvoiceController["']/,
    );
  });

  it("ignores an unconnected controllers array and leaves the file untouched", async () => {
    const cwd = await createProductionAppWorkspace();
    const appPath = path.join(cwd, "apps/api-server/src/app.ts");
    await fs.writeFile(
      appPath,
      `const controllers = [UserController];
const other = [AdminController];
createApp({ controllers: other });
`,
    );

    const result = await runCreateDomain("Invoice", { cwd });
    const appSource = await fs.readFile(appPath, "utf-8");

    expect(result?.registration?.status).not.toBe("updated");
    expect(appSource).not.toContain("InvoiceController");
  });

  it("registers through a builder call that returns the controllers array", async () => {
    const cwd = await createProductionAppWorkspace();
    const appPath = path.join(cwd, "apps/api-server/src/app.ts");
    await fs.writeFile(
      appPath,
      `import { createApp } from "@croco/transports-http";
const controllers = [UserController];
function buildControllers(): unknown[] {
  return [...controllers];
}
const app = createApp({ controllers: buildControllers() });
app.listen({ port: 3000 });
`,
    );

    const result = await runCreateDomain("Invoice", { cwd });
    const appSource = await fs.readFile(appPath, "utf-8");

    expect(result?.registration).toMatchObject({ status: "updated" });
    expect(appSource).toMatch(/const controllers = \[[^\]]*InvoiceController/);
    expect(appSource).toMatch(
      /import \{ InvoiceController \} from ["']\.\/domains\/invoice\/InvoiceController["']/,
    );
  });

  it("ignores a builder whose own return does not use the controllers array", async () => {
    const cwd = await createProductionAppWorkspace();
    const appPath = path.join(cwd, "apps/api-server/src/app.ts");
    await fs.writeFile(
      appPath,
      `import { createApp } from "@croco/transports-http";
const controllers = [UserController];
const other = [AdminController];
function buildControllers(): unknown[] {
  function debug(): unknown[] {
    return [...controllers];
  }
  void debug;
  return [...other];
}
const app = createApp({ controllers: buildControllers() });
app.listen({ port: 3000 });
`,
    );

    const result = await runCreateDomain("Invoice", { cwd });
    const appSource = await fs.readFile(appPath, "utf-8");

    expect(result?.registration?.status).not.toBe("updated");
    expect(appSource).not.toContain("InvoiceController");
  });

  it("ignores a member call that cannot be resolved to a local builder", async () => {
    const cwd = await createProductionAppWorkspace();
    const appPath = path.join(cwd, "apps/api-server/src/app.ts");
    await fs.writeFile(
      appPath,
      `import { createApp } from "@croco/transports-http";
const controllers = [UserController];
function buildControllers(): unknown[] {
  return [...controllers];
}
const app = createApp({ controllers: factory.buildControllers() });
app.listen({ port: 3000 });
`,
    );

    const result = await runCreateDomain("Invoice", { cwd });
    const appSource = await fs.readFile(appPath, "utf-8");

    expect(result?.registration?.status).not.toBe("updated");
    expect(appSource).not.toContain("InvoiceController");
  });
});

function expectToTypecheck(configPath: string): void {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    },
  );
  if (!parsed) throw new Error(`Cannot read fixture config ${configPath}.`);
  // This fixture checks application-relative resolution; generated dependency contracts have their own tests.
  const packageTypes = path.join(path.dirname(configPath), "fixture-packages.d.ts");
  const declarations = `
declare module "zod" {
  export type ZodOutput<T> = T extends { readonly _output: infer Output } ? Output : never;
  export interface ZodObject<Shape = Record<string, unknown>> {
    readonly shape: Shape;
    readonly _output: { readonly [K in keyof Shape]: ZodOutput<Shape[K]> };
  }
  export interface ZodArray<T = unknown> {
    readonly element: T;
    readonly _output: ZodOutput<T>[];
  }
  export interface ZodString {
    readonly type: "string";
    readonly _output: string;
  }
  export const z: {
    object<Shape extends Record<string, unknown>>(shape: Shape): ZodObject<Shape>;
    array<T>(item: T): ZodArray<T>;
    string(): ZodString;
  };
}
declare module "@croco/framework-context" {
  export function Component(): ClassDecorator;
}
declare module "@croco/protocols-rest" {
  export enum HttpMethod {
    DELETE = "DELETE",
    GET = "GET",
    POST = "POST",
    PUT = "PUT",
  }
  export type RouteContractFixture = {
    readonly path: string;
    readonly params?: unknown;
    readonly body?: unknown;
    readonly response?: unknown;
    readonly problems?: readonly unknown[];
  };
  export function defineRouteContract<const TContract extends RouteContractFixture>(
    contract: TContract,
  ): TContract;
  export type RouteParam<TContract extends RouteContractFixture, Name extends string> = string;
  export type RouteBody<TContract extends RouteContractFixture> = Record<string, never>;
  export type RouteResponse<TContract extends RouteContractFixture> = TContract extends {
    readonly response: { readonly _output: infer Output };
  }
    ? Output
    : never;
  export function Controller(path: string): ClassDecorator;
  export function Get(path: string | RouteContractFixture): MethodDecorator;
  export function Post(path: string | RouteContractFixture): MethodDecorator;
  export function Put(path: string | RouteContractFixture): MethodDecorator;
  export function Delete(path: string | RouteContractFixture): MethodDecorator;
  export function Param(contract: RouteContractFixture, name: string): ParameterDecorator;
  export function Body(contract: RouteContractFixture): ParameterDecorator;
}
declare module "@croco/transports-http" {
  export type CrocoHttpContext = unknown;
  export function createApp(config: { controllers: unknown[] }): unknown;
}
`;
  const host = ts.createCompilerHost(parsed.options);
  host.readFile = (name) => (name === packageTypes ? declarations : ts.sys.readFile(name));
  const program = ts.createProgram([...parsed.fileNames, packageTypes], parsed.options, host);
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  expect(
    diagnostics.map(({ code, messageText }) => ({
      code,
      message: ts.flattenDiagnosticMessageText(messageText, "\n"),
    })),
  ).toEqual([]);
}

async function createWorkspace(options: { apiServerManifest?: string } = {}): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "croco-cli-domain-"));

  await fs.mkdir(path.join(cwd, "apps", "api-server", "src"), { recursive: true });
  await fs.writeFile(path.join(cwd, "pnpm-workspace.yaml"), "packages: []\n");
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "package.json"),
    options.apiServerManifest ??
      apiServerManifest([
        "@croco/protocols-rest",
        "@croco/transports-http",
        "@croco/repository-core",
        "@croco/framework-context",
        "zod",
      ]),
  );
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "src", "index.ts"),
    `import { createApp } from "@croco/transports-http";

const app = createApp();
app.listen({ port: 3000 });
`,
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

const spaBackendTemplateSrc = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../create-croco-app/templates/spa-be-split/apps/api-server/src",
);

async function createProductionAppWorkspace(): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "croco-cli-domain-spa-be-split-"));
  const src = path.join(cwd, "apps", "api-server", "src");
  await fs.mkdir(src, { recursive: true });
  await fs.writeFile(path.join(cwd, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n');
  await fs.writeFile(
    path.join(cwd, "apps", "api-server", "package.json"),
    JSON.stringify({
      dependencies: {
        "@croco/framework-context": "workspace:*",
        "@croco/protocols-rest": "workspace:*",
        "@croco/repository-core": "workspace:*",
        "@croco/transports-http": "workspace:*",
        zod: "^4.6.6",
      },
    }),
  );
  for (const file of ["index.ts", "app.ts"]) {
    await fs.copyFile(path.join(spaBackendTemplateSrc, file), path.join(src, file));
  }
  return cwd;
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
