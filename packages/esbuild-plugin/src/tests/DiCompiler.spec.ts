import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import * as esbuild from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DiCompilerError,
  compileDiGraph,
  createDiPackageDescriptor,
  writeDiGraph,
  writeDiPackageDescriptor,
} from "../libs/DiCompiler";

const TEMP_DIR = path.join(__dirname, "di-compiler-temp");

function writeProject(files: Readonly<Record<string, string>>): void {
  writeProjectAt(TEMP_DIR, files);
}

function writeProjectAt(projectDir: string, files: Readonly<Record<string, string>>): void {
  const repositoryRoot = path.resolve(__dirname, "../../../..");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        // These compiler fixtures use Node services, not browser DOM declarations.
        lib: ["ES2022"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        experimentalDecorators: true,
        strict: true,
        baseUrl: repositoryRoot,
        paths: {
          "@croco/framework-context": ["packages/framework-context/src/index.ts"],
          "@croco/protocols-rest": ["packages/protocols-rest/src/index.ts"],
          "@croco/protocols-graphql": [
            "packages/protocols-graphql/src/libs/decorators/GraphQLResolver.ts",
          ],
        },
      },
    }),
  );
  for (const [fileName, contents] of Object.entries(files)) {
    const filePath = path.join(projectDir, fileName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
  }
}

describe("compileDiGraph", () => {
  it("preserves graph output when the same compiler project is relocated", () => {
    const roots = [path.join(TEMP_DIR, "original"), path.join(TEMP_DIR, "relocated")];
    const results = roots.map((baseDir) => {
      writeProjectAt(baseDir, {
        "src/Service.ts":
          'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
      });
      const configFile = path.join(baseDir, "tsconfig.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
        compilerOptions: Record<string, unknown>;
      };
      Object.assign(config.compilerOptions, {
        rootDir: "src",
        outDir: "dist",
        typeRoots: ["./types"],
      });
      fs.writeFileSync(configFile, JSON.stringify(config));
      return compileDiGraph({ baseDir, graphId: "relocatable" });
    });
    expect(results[0]?.manifest.inputHash).toBe(results[1]?.manifest.inputHash);
    expect(results[0]?.code).toBe(results[1]?.code);
    expect(results[0]?.manifest).toEqual(results[1]?.manifest);
  });

  const binding = (target: string, options: { multiple?: boolean; override?: boolean } = {}) => ({
    token: { moduleSpecifier: "./src/Service.ts", exportName: "SERVICE" },
    useExisting: { moduleSpecifier: "./src/Service.ts", exportName: target },
    ...options,
  });

  function writeBindingFixture(injection = "Inject", parameterType = "Service", extra = ""): void {
    writeProject({
      "src/Service.ts": `
      import { Component, Token, Inject, InjectMany, InjectOptional } from "@croco/framework-context";
      export const SERVICE = new Token<Service>("service");
      @Component() export class Service { value = "ok"; }
      @Component() export class Other { value = "other"; }
      @Component() export class Consumer { constructor(@${injection}(SERVICE) readonly value: ${parameterType}) {} }
      ${extra}
    `,
    });
  }

  it("validates explicit bindings, ambiguity, overrides, many and optional injection before generation", () => {
    writeBindingFixture();
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(
      "No scanned provider or explicit binding",
    );
    expect(() => compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Missing")] })).toThrow(
      "references missing provider",
    );
    expect(() =>
      compileDiGraph({
        baseDir: TEMP_DIR,
        bindings: [binding("Service", { multiple: true }), binding("Other", { multiple: true })],
      }),
    ).toThrow("ambiguous");
    expect(
      compileDiGraph({
        baseDir: TEMP_DIR,
        bindings: [binding("Service"), binding("Other", { override: true })],
      }).manifest.providers.filter((provider) => provider.stereotype === "binding"),
    ).toHaveLength(1);
    writeBindingFixture("InjectMany", "readonly Service[]");
    expect(
      compileDiGraph({
        baseDir: TEMP_DIR,
        bindings: [binding("Service", { multiple: true }), binding("Other", { multiple: true })],
      }).code,
    ).toContain("resolver.getMany(");
    writeBindingFixture("InjectOptional", "Service | undefined");
    expect(compileDiGraph({ baseDir: TEMP_DIR }).code).toContain("resolver.getOptional(");
  }, 30_000);

  it("carries module ownership and rejects private access and duplicate ownership", () => {
    writeBindingFixture("InjectOptional", "Service | undefined");
    const service = "app:src/Service#Service";
    const consumer = "app:src/Service#Consumer";
    const token = "app:src/Service#SERVICE";
    const modules = [
      { id: "library", providers: [service, token], exports: [token] },
      { id: "app", providers: [consumer], imports: ["library"] },
    ];
    const result = compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Service")], modules });
    expect(result.manifest.modules).toEqual(modules);
    expect(result.code).toContain('moduleName: "library"');
    let privateAccessError: unknown;
    try {
      compileDiGraph({
        baseDir: TEMP_DIR,
        bindings: [binding("Service")],
        modules: [{ ...modules[0]!, exports: [] }, modules[1]!],
      });
    } catch (error) {
      privateAccessError = error;
    }
    expect(privateAccessError).toBeInstanceOf(DiCompilerError);
    expect((privateAccessError as DiCompilerError).diagnostics[0]).toMatchObject({
      file: "src/Service.ts",
      line: 6,
      message: expect.stringContaining("private provider"),
    });
    expect(() =>
      compileDiGraph({
        baseDir: TEMP_DIR,
        modules: [
          { id: "one", providers: [service] },
          { id: "two", providers: [service] },
        ],
      }),
    ).toThrow("duplicate module ownership");
  });

  function moduleFactoryFixture() {
    writeBindingFixture();
    const token = { moduleSpecifier: "./src/Service.ts", exportName: "SERVICE" };
    const service = { moduleSpecifier: "./src/Service.ts", exportName: "Service" };
    const moduleProvider = { token, moduleId: "library", scope: "singleton" as const };
    const modules = [
      {
        id: "library",
        providers: ["app:src/Service#SERVICE"],
        exports: ["app:src/Service#SERVICE"],
      },
      { id: "app", providers: ["app:src/Service#Consumer"], imports: ["library"] },
    ];
    const options = { baseDir: TEMP_DIR, modules, moduleProviders: [moduleProvider] };
    return { token, service, moduleProvider, modules, options };
  }

  it("emits module factory ownership without generating its provider", () => {
    const { options } = moduleFactoryFixture();
    const result = compileDiGraph(options);
    expect(
      result.manifest.providers.find((provider) => provider.stereotype === "module-provider"),
    ).toMatchObject({
      tokenId: "app:src/Service#SERVICE",
      moduleName: "library",
      scope: "singleton",
      source: { file: "src/Service.ts" },
      dependencies: [],
    });
    expect(result.code).toContain("moduleProviders: [");
    expect(result.code.match(/tokenId: "app:src\/Service#SERVICE"/g)).toHaveLength(2);
  });

  it("preserves the input hash across repeated module factory compilation", () => {
    const { options } = moduleFactoryFixture();
    const result = compileDiGraph(options);
    expect(compileDiGraph(options).manifest.inputHash).toBe(result.manifest.inputHash);
  });

  it("keeps generated providers within the selected factory module", () => {
    const { options, modules } = moduleFactoryFixture();
    const soleModule = compileDiGraph({ ...options, modules: [modules[0]!] });
    expect(
      soleModule.manifest.providers.every((provider) => provider.moduleName === "library"),
    ).toBe(true);
    expect(soleModule.code).toContain('moduleName: "library"');
  });

  it("rejects access to private module factory providers", () => {
    const { options, modules } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({ ...options, modules: [{ ...modules[0]!, exports: [] }, modules[1]!] }),
    ).toThrow("private provider");
  });

  it("rejects module factory providers without an owner", () => {
    const { options, moduleProvider } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({ ...options, moduleProviders: [{ ...moduleProvider, moduleId: "unknown" }] }),
    ).toThrow("must be owned");
  });

  it("rejects duplicate module factory providers", () => {
    const { options, moduleProvider } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({ ...options, moduleProviders: [moduleProvider, moduleProvider] }),
    ).toThrow("declared by both");
  });

  it("rejects a binding that duplicates a module factory provider", () => {
    const { options } = moduleFactoryFixture();
    expect(() => compileDiGraph({ ...options, bindings: [binding("Service")] })).toThrow(
      "declared by both",
    );
  });

  it("rejects module factory tokens without an exported runtime value", () => {
    const { options, moduleProvider, token } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [{ ...moduleProvider, token: { ...token, exportName: "Missing" } }],
      }),
    ).toThrow("exported runtime value");
  });

  it("rejects unresolved module factory token modules", () => {
    const { options, moduleProvider, token } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [
          { ...moduleProvider, token: { ...token, moduleSpecifier: "missing-package" } },
        ],
      }),
    ).toThrow("Cannot resolve");
  });

  it("rejects non-singleton module factory providers", () => {
    const { options, moduleProvider } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [
          { ...moduleProvider, scope: "request" } as unknown as typeof moduleProvider,
        ],
      }),
    ).toThrow("must use singleton scope");
  });

  it("rejects module factory dependency cycles", () => {
    const { options, moduleProvider, token } = moduleFactoryFixture();
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [{ ...moduleProvider, dependencies: [{ token }] }],
      }),
    ).toThrow("cycle");
  });

  it("includes module factory dependencies in its input hash", () => {
    const { options, moduleProvider, service } = moduleFactoryFixture();
    const result = compileDiGraph(options);
    expect(
      compileDiGraph({
        ...options,
        moduleProviders: [{ ...moduleProvider, dependencies: [{ token: service }] }],
      }).manifest.inputHash,
    ).not.toBe(result.manifest.inputHash);
  });

  it("distinguishes required and optional missing module factory dependencies", () => {
    const { options, moduleProvider, token } = moduleFactoryFixture();
    writeBindingFixture(
      "Inject",
      "Service",
      'export const MISSING = new Token<Service>("missing");',
    );
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [
          { ...moduleProvider, dependencies: [{ token: { ...token, exportName: "MISSING" } }] },
        ],
      }),
    ).toThrow("No provider matches dependency");
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [
          {
            ...moduleProvider,
            dependencies: [{ token: { ...token, exportName: "MISSING" }, optional: true }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects request scope captured by a singleton module factory", () => {
    const { options, moduleProvider, service } = moduleFactoryFixture();
    writeProject({
      "src/Service.ts": `import { Component, Token } from "@croco/framework-context";
        export const SERVICE = new Token<Service>("service");
        @Component({ scope: "request" }) export class Service { value = "request"; }
        @Component() export class Consumer {}`,
    });
    expect(() =>
      compileDiGraph({
        ...options,
        moduleProviders: [{ ...moduleProvider, dependencies: [{ token: service }] }],
      }),
    ).toThrow("cannot capture request");
  });

  it("reads scope only from the Croco decorator", () => {
    writeProject({
      "src/Service.ts": `import { Component } from "@croco/framework-context"; function Other(options: object): ClassDecorator { return () => {}; } @Other({scope: "request"}) @Component() export class Service {}`,
    });
    expect(compileDiGraph({ baseDir: TEMP_DIR }).manifest.providers[0]?.scope).toBe("singleton");
  });

  it.each(['{scope: "invalid"}', "options", "{...options}"])(
    "rejects dynamic scope options (%s)",
    (options) => {
      writeProject({
        "src/Service.ts": `import { Component } from "@croco/framework-context"; const options = {scope: "request"}; @Component(${options}) export class Service {}`,
      });
      expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow("must be static");
    },
    30_000,
  );

  it("rejects computed scope accessors and provider inheritance", () => {
    writeProject({
      "src/Service.ts": `import { Component } from "@croco/framework-context"; @Component({ get scope(): "request" { return "request"; } }) export class Service {}`,
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrowError(
      expect.objectContaining<Partial<DiCompilerError>>({
        diagnostics: [expect.objectContaining({ code: "CROCO_DI_COMPILE_002" })],
      }),
    );
    writeProject({
      "src/Service.ts": `import { Component } from "@croco/framework-context"; class Base { constructor(value: string) {} } @Component() export class Service extends Base {}`,
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(
      "Inherited providers are not supported",
    );
  }, 30_000);

  it("hashes source implementation changes", () => {
    writeBindingFixture("InjectOptional", "Service | undefined");
    const first = compileDiGraph({ baseDir: TEMP_DIR }).manifest.inputHash;
    const file = path.join(TEMP_DIR, "src/Service.ts");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace('value = "ok"', 'value = "changed"'),
    );
    expect(compileDiGraph({ baseDir: TEMP_DIR }).manifest.inputHash).not.toBe(first);
  }, 30_000);

  it("hashes optional and many binding flags", () => {
    writeBindingFixture("InjectOptional", "Service | undefined");
    const optional = compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Service")] }).manifest
      .inputHash;
    writeBindingFixture("InjectMany", "readonly Service[]");
    expect(
      compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Service")] }).manifest.inputHash,
    ).not.toBe(optional);
  }, 30_000);

  it("semantically verifies constructor injection binding token types", () => {
    writeBindingFixture("Inject", "number");
    expect(() => compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Service")] })).toThrow(
      "not assignable",
    );
  }, 30_000);

  it("semantically verifies property injection binding token types", () => {
    writeBindingFixture(
      "Inject",
      "Service",
      "@Component() export class Invalid { @Inject(SERVICE) value!: number; }",
    );
    expect(() => compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Service")] })).toThrow(
      "not assignable",
    );
  }, 30_000);

  it("rejects bindings to providers with missing dependencies", () => {
    writeBindingFixture("Inject", "Service", "@Component() export class Invalid { amount = 1; }");
    expect(() => compileDiGraph({ baseDir: TEMP_DIR, bindings: [binding("Invalid")] })).toThrow(
      "missing",
    );
  }, 30_000);

  it("discovers task handler components with method task metadata", () => {
    writeProject({
      "src/Handler.ts": `import { Component } from "@croco/framework-context"; import { Task } from "@croco/tasks-core"; @Component() export class Handler { @Task({ name: "fixture.task" }) async run(): Promise<void> {} }`,
    });
    expect(compileDiGraph({ baseDir: TEMP_DIR }).manifest.providers[0]?.exportName).toBe("Handler");
  });

  it("applies class overrides before lifetime validation and watches empty nested directories", () => {
    writeProject({
      "src/Service.ts": `import { Component } from "@croco/framework-context"; @Component({scope: "request"}) export class Service { value = "request"; } @Component() export class Replacement { value = "singleton"; } @Component() export class Consumer { constructor(readonly service: Service) {} }`,
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow("cannot capture request");
    const nested = path.join(TEMP_DIR, "src/empty/nested");
    fs.mkdirSync(nested, { recursive: true });
    const result = compileDiGraph({
      baseDir: TEMP_DIR,
      bindings: [
        {
          token: { moduleSpecifier: "./src/Service.ts", exportName: "Service" },
          useExisting: { moduleSpecifier: "./src/Service.ts", exportName: "Replacement" },
          override: true,
        },
      ],
    });
    expect(
      result.manifest.providers.find((provider) => provider.exportName === "Service")?.scope,
    ).toBe("singleton");
    expect(result.watchDirs).toContain(nested);
  });
  beforeEach(() => {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  });

  afterEach(() => {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  });

  it("keeps the graph and hash when tsconfig selection leaves input discovery to DI", () => {
    writeProject({
      "src/Service.ts":
        'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
    });
    const options = { baseDir: TEMP_DIR };
    const direct = compileDiGraph(options);
    expect(direct.watchFiles).toContain(path.join(TEMP_DIR, "tsconfig.json"));
    const config = JSON.parse(fs.readFileSync(path.join(TEMP_DIR, "tsconfig.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    fs.writeFileSync(
      path.join(TEMP_DIR, "tsconfig.empty-files.json"),
      JSON.stringify({ ...config, files: [] }),
    );
    fs.writeFileSync(
      path.join(TEMP_DIR, "jsconfig.json"),
      JSON.stringify({ extends: "./tsconfig.json", include: ["empty/**/*.ts"] }),
    );
    fs.writeFileSync(
      path.join(TEMP_DIR, "tsconfig.repeated-options.json"),
      '{"extends":"./tsconfig.json","compilerOptions":{"target":"ES2019"},"compilerOptions":{"strict":true}}',
    );

    expect(direct.manifest.providers).toMatchObject([{ exportName: "Service" }]);
    for (const tsconfig of [
      "tsconfig.empty-files.json",
      "jsconfig.json",
      "tsconfig.repeated-options.json",
    ]) {
      const result = compileDiGraph({ ...options, tsconfig });
      expect(result.manifest).toEqual(direct.manifest);
      expect(result.code).toBe(direct.code);
      expect(result.watchFiles).toContain(path.join(TEMP_DIR, tsconfig));
    }
  });

  it.each([
    {
      config: '{"extends":"./missing-parent.json"}',
      file: "tsconfig.di.json",
      line: 1,
      message: /TS5083: Cannot read file '.*missing-parent\.json'/u,
    },
    {
      config: '{"extends":"./tsconfig.base.json"}',
      file: "tsconfig.base.json",
      line: 2,
      message: /TS6046: Argument for '--module' option/u,
    },
    {
      config: '{\n  "extends": false\n}',
      file: "tsconfig.di.json",
      line: 2,
      message: /TS5024: Compiler option 'extends' requires/u,
    },
    {
      config: '{\n  "extends": "./malformed-parent.json"',
      file: "tsconfig.di.json",
      line: 2,
      message: /TS1005: '\}' expected/u,
    },
  ])(
    "reports the TypeScript diagnostic while reading $config",
    ({ config, file, line, message }) => {
      writeProject({
        "src/Service.ts":
          'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
        "tsconfig.di.json": config,
        "tsconfig.base.json": '{\n  "compilerOptions": { "module": "invalid-value" }\n}',
        "malformed-parent.json": '{"include":[42]}',
      });

      expect(() => compileDiGraph({ baseDir: TEMP_DIR, tsconfig: "tsconfig.di.json" })).toThrow(
        expect.objectContaining({
          name: "DiCompilerError",
          diagnostics: [
            expect.objectContaining({
              code: "CROCO_DI_COMPILE_001",
              file,
              line,
              message: expect.stringMatching(message),
            }),
          ],
        }),
      );
    },
  );

  it("preserves protocol roles and request scope in either decorator order", async () => {
    writeProject({
      "src/Controllers.ts": `
        import { Component } from "@croco/framework-context";
        import { Controller, Get } from "@croco/protocols-rest";
        @Component({ scope: "request" })
        @Controller("/component-first")
        export class ComponentFirst {
          @Get("/") read() { return { order: "component-first" }; }
        }
        @Controller("/controller-first")
        @Component({ scope: "request" })
        export class ControllerFirst {
          @Get("/") read() { return { order: "controller-first" }; }
        }
        @Component() export class Service {}
        @Controller("/standalone") export class Standalone {}
      `,
    });
    const result = compileDiGraph({ baseDir: TEMP_DIR });
    writeDiGraph(result);
    fs.writeFileSync(
      path.join(TEMP_DIR, "runtime.ts"),
      `
      import { strict as assert } from "node:assert";
      import { Container } from "@croco/framework-context";
      import { createApp } from "@croco/transports-http";
      import { generatedDiGraph } from "./.croco/di.generated";
      const scope = Container.createScope();
      async function main() {
        try {
          await scope.run(async () => {
            Container.installGeneratedGraph(generatedDiGraph);
            const app = createApp({ controllers: [], securityValidation: "off" });
            for (const order of ["component-first", "controller-first"]) {
              const response = await app.fetch(new Request("http://localhost/" + order));
              assert.equal(response.status, 200, order);
              assert.deepEqual(await response.json(), { order });
            }
          });
        } finally { await scope.dispose(); }
      }
      main().catch(error => { console.error(error); process.exitCode = 1; });
    `,
    );
    const bundleFile = path.join(TEMP_DIR, "runtime.cjs");
    await esbuild.build({
      entryPoints: [path.join(TEMP_DIR, "runtime.ts")],
      outfile: bundleFile,
      alias: Object.fromEntries(
        ["framework-context", "protocols-rest", "transports-http"].map((name) => [
          `@croco/${name}`,
          path.resolve(__dirname, `../../../${name}/src/index.ts`),
        ]),
      ),
      bundle: true,
      format: "cjs",
      platform: "node",
      tsconfig: path.join(TEMP_DIR, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundleFile], { cwd: TEMP_DIR, stdio: "pipe" });
    for (const exportName of ["ComponentFirst", "ControllerFirst"]) {
      expect(
        result.manifest.providers.find((provider) => provider.exportName === exportName),
      ).toMatchObject({
        stereotype: "Controller",
        scope: "request",
      });
    }
    expect(result.code.match(/kind: "rest-controller"/g)).toHaveLength(3);
    expect(
      result.manifest.providers.find((provider) => provider.exportName === "Service"),
    ).toMatchObject({
      stereotype: "Component",
      scope: "singleton",
    });
    expect(
      result.manifest.providers.find((provider) => provider.exportName === "Standalone"),
    ).toMatchObject({
      stereotype: "Controller",
      scope: "singleton",
    });
  }, 30_000);

  it("keeps GraphQL resolver roles independent of Component order", () => {
    writeProject({
      "src/Resolvers.ts": `
        import { Component } from "@croco/framework-context";
        import { GraphQLResolver } from "@croco/protocols-graphql";
        class User {}
        @Component({ scope: "request" }) @GraphQLResolver(User)
        export class ComponentFirst {}
        @GraphQLResolver(User) @Component({ scope: "request" })
        export class ResolverFirst {}
      `,
    });
    const result = compileDiGraph({ baseDir: TEMP_DIR });
    expect(
      result.manifest.providers.map((provider) => ({
        name: provider.exportName,
        stereotype: provider.stereotype,
        scope: provider.scope,
      })),
    ).toEqual([
      { name: "ComponentFirst", stereotype: "GraphQLResolver", scope: "request" },
      { name: "ResolverFirst", stereotype: "GraphQLResolver", scope: "request" },
    ]);
    expect(result.code.match(/kind: "graphql-resolver"/g)).toHaveLength(2);
  });

  it("compiles GraphQL object type references without treating them as scope options", async () => {
    writeProject({
      "src/User.ts": 'export class User { id = "user-37"; }',
      "src/Resolvers.ts": `
        import { GraphQLResolver } from "@croco/protocols-graphql";
        import { User as UserType } from "./User";
        import * as Types from "./User";
        export class LocalUser { static readonly scope = "request"; }
        @GraphQLResolver(LocalUser) export class LocalResolver {}
        @GraphQLResolver(UserType) export class UserResolver {}
        @GraphQLResolver(Types.User) export class NamespacedResolver {}
        @GraphQLResolver() export class PlainResolver {}
        @GraphQLResolver({ scope: "request" }) export class RequestResolver {}
      `,
    });
    const result = compileDiGraph({ baseDir: TEMP_DIR });
    expect(
      result.manifest.providers.map(({ exportName, stereotype, scope }) => ({
        exportName,
        stereotype,
        scope,
      })),
    ).toEqual([
      { exportName: "LocalResolver", stereotype: "GraphQLResolver", scope: "singleton" },
      { exportName: "NamespacedResolver", stereotype: "GraphQLResolver", scope: "singleton" },
      { exportName: "PlainResolver", stereotype: "GraphQLResolver", scope: "singleton" },
      { exportName: "RequestResolver", stereotype: "GraphQLResolver", scope: "request" },
      { exportName: "UserResolver", stereotype: "GraphQLResolver", scope: "singleton" },
    ]);
    writeDiGraph(result);
    const graphqlRequire = createRequire(
      path.resolve(__dirname, "../../../protocols-graphql/package.json"),
    );
    const entry = path.join(TEMP_DIR, "runtime.ts");
    fs.writeFileSync(
      entry,
      `
      import { strict as assert } from "node:assert";
      import { Container } from "@croco/framework-context";
      import { getMetadataStorage } from ${JSON.stringify(graphqlRequire.resolve("type-graphql"))};
      import { generatedDiGraph } from "./.croco/di.generated";
      import { User } from "./src/User";
      import { LocalUser, LocalResolver, UserResolver, NamespacedResolver, PlainResolver } from "./src/Resolvers";
      const scope = Container.createScope();
      scope.run(() => {
        Container.installGeneratedGraph(generatedDiGraph);
        for (const [resolver, objectType] of [
          [LocalResolver, LocalUser], [UserResolver, User], [NamespacedResolver, User],
        ]) {
          assert.ok(Container.get(resolver) instanceof resolver);
          assert.equal(Container.get(resolver), Container.get(resolver));
          const metadata = getMetadataStorage().resolverClasses.find(({ target }) => target === resolver);
          assert.equal(metadata?.getObjectType(), objectType);
        }
        assert.ok(Container.get(PlainResolver) instanceof PlainResolver);
      });
      scope.dispose();
    `,
    );
    const bundle = path.join(TEMP_DIR, "runtime.cjs");
    await esbuild.build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      platform: "node",
      tsconfig: path.join(TEMP_DIR, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundle], { cwd: TEMP_DIR, stdio: "pipe" });
  }, 30_000);

  it.each(['{ scope: "invalid" }', "options", "{ ...options }", "() => User", "42"])(
    "rejects invalid GraphQL resolver scope options (%s)",
    (options) => {
      writeProject({
        "src/Resolver.ts": `
          import { GraphQLResolver } from "@croco/protocols-graphql";
          class User {}
          const options = { scope: "request" };
          @GraphQLResolver(${options}) export class UserResolver {}
        `,
      });
      expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrowError(
        expect.objectContaining({
          diagnostics: [
            expect.objectContaining({ code: "CROCO_DI_COMPILE_002", file: "src/Resolver.ts" }),
          ],
        }),
      );
    },
  );

  it.each([
    '@Controller("/conflict") @GraphQLResolver()',
    '@GraphQLResolver() @Controller("/conflict")',
  ])("rejects conflicting protocol roles with a source diagnostic: %s", (decorators) => {
    writeProject({
      "src/Conflict.ts": `import { Controller } from "@croco/protocols-rest";
import { GraphQLResolver } from "@croco/protocols-graphql";
${decorators}
export class Conflict {}`,
    });
    let failure: unknown;
    try {
      compileDiGraph({ baseDir: TEMP_DIR });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DiCompilerError);
    expect((failure as DiCompilerError).diagnostics).toEqual([
      expect.objectContaining({
        code: "CROCO_DI_COMPILE_002",
        file: "src/Conflict.ts",
        line: 3,
        message: expect.stringContaining("Controller, GraphQLResolver"),
      }),
    ]);
  });

  it("discovers unimported decorated providers and generates explicit factories", async () => {
    writeProject({
      "src/PricingService.ts": `
        import { Component } from "@croco/framework-context";
        @Component({ scope: "request" })
        export class PricingService {}
      `,
      "src/CheckoutService.ts": `
        import { Component } from "@croco/framework-context";
        import { PricingService } from "./PricingService";
        @Component({ scope: "request" })
        export class CheckoutService {
          constructor(readonly pricing: PricingService) {}
        }
      `,
      "src/index.ts": "export const bootstrap = true;",
    });

    const result = compileDiGraph({ baseDir: TEMP_DIR, graphId: "checkout" });
    writeDiGraph(result);

    expect(result.manifest.providers.map((provider) => provider.exportName)).toEqual([
      "CheckoutService",
      "PricingService",
    ]);
    expect(result.code).toContain("new source0.CheckoutService(");
    expect(result.code).toContain("resolver.get(source1.PricingService)");
    expect(result.code).not.toContain("Container.installGeneratedGraph");
    const build = await esbuild.build({
      entryPoints: [result.outFile],
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
      external: ["@croco/framework-context"],
      tsconfig: path.join(TEMP_DIR, "tsconfig.json"),
    });
    expect(build.errors).toEqual([]);
  });

  it("generates usable factories for named provider exports", async () => {
    const cases = [
      ["export { Service };", "Service"],
      ["export { Service as PublicService };", "PublicService"],
      ["export { Service as Zebra, Service as Alpha };", "Alpha"],
      ["export type { Service as Alpha }; export { Service as PublicService };", "PublicService"],
      ["export default Service; export { Service as PublicService };", "PublicService"],
      ['export { Service as "public-service" };', "public-service"],
      ['export { Service as "public.service" };', "public.service"],
      ['export { Service as "", Service as PublicService };', ""],
    ] as const;
    const files: Record<string, string> = {};
    for (const [index, [exports, exportName]] of cases.entries()) {
      files[`src/Service${index}.ts`] = `
        import { Component } from "@croco/framework-context";
        @Component() class Service { value = "named-provider-${index}"; }
        @Component() export class LocalConsumer { constructor(readonly service: Service) {} }
        ${exports}
      `;
      files[`src/barrel${index}.ts`] =
        `export { ${JSON.stringify(exportName)} as ImportedService } from "./Service${index}";`;
      files[`src/Consumer${index}.ts`] = `
        import { Component, Inject } from "@croco/framework-context";
        import { ImportedService as Dependency } from "./barrel${index}";
        @Component() export class Consumer {
          constructor(readonly service: Dependency) {}
          @Inject(Dependency) property!: Dependency;
        }
      `;
    }
    files["src/defaultBarrel.ts"] = 'export { default } from "./Service4";';
    files["src/DefaultConsumer.ts"] = `
      import { Component, Inject } from "@croco/framework-context";
      import DirectDependency from "./Service4";
      import BarrelDependency from "./defaultBarrel";
      @Component() export class DefaultConsumer {
        constructor(readonly service: DirectDependency) {}
        @Inject(BarrelDependency) property!: BarrelDependency;
      }
    `;
    writeProject(files);
    const result = compileDiGraph({ baseDir: TEMP_DIR });
    const runtimeImports: string[] = [];
    const runtimeAssertions: string[] = [];
    for (const [index, [, exportName]] of cases.entries()) {
      const tokenId = `app:src/Service${index}#${exportName}`;
      expect(
        result.manifest.providers.find((provider) => provider.tokenId === tokenId),
      ).toMatchObject({ exportName });
      for (const [file, name, count] of [
        [`Consumer${index}`, "Consumer", 2],
        [`Service${index}`, "LocalConsumer", 1],
      ] as const) {
        const consumer = result.manifest.providers.find(
          (provider) => provider.tokenId === `app:src/${file}#${name}`,
        );
        expect(consumer?.dependencies).toHaveLength(count);
        expect(consumer?.dependencies.every((dependency) => dependency.tokenId === tokenId)).toBe(
          true,
        );
      }
      runtimeImports.push(`
        import { Consumer as Consumer${index} } from "./src/Consumer${index}";
        import { LocalConsumer as LocalConsumer${index} } from "./src/Service${index}";
      `);
      runtimeAssertions.push(`{
        const consumer = Container.get(Consumer${index});
        assert.equal(consumer.service.value, "named-provider-${index}");
        assert.equal(consumer.property, consumer.service);
        assert.equal(Container.get(LocalConsumer${index}).service, consumer.service);
      }`);
    }
    const defaultConsumer = result.manifest.providers.find(
      (provider) => provider.tokenId === "app:src/DefaultConsumer#DefaultConsumer",
    );
    expect(defaultConsumer?.dependencies).toHaveLength(2);
    expect(defaultConsumer?.dependencies.map((dependency) => dependency.tokenId)).toEqual([
      "app:src/Service4#PublicService",
      "app:src/Service4#PublicService",
    ]);
    runtimeImports.push('import { DefaultConsumer } from "./src/DefaultConsumer";');
    runtimeAssertions.push(`{
      const consumer = Container.get(DefaultConsumer);
      assert.equal(consumer.service.value, "named-provider-4");
      assert.equal(consumer.property, consumer.service);
      assert.equal(consumer.service, Container.get(Consumer4).service);
    }`);
    writeDiGraph(result);
    fs.writeFileSync(
      path.join(TEMP_DIR, "runtime.ts"),
      `
      import { strict as assert } from "node:assert";
      import { Container } from "@croco/framework-context";
      import { generatedDiGraph } from "./.croco/di.generated";
      ${runtimeImports.join("\n")}
      const scope = Container.createScope();
      scope.run(() => {
        Container.installGeneratedGraph(generatedDiGraph);
        ${runtimeAssertions.join("\n")}
      });
      scope.dispose();
    `,
    );
    const bundleFile = path.join(TEMP_DIR, "runtime.cjs");
    await esbuild.build({
      entryPoints: [path.join(TEMP_DIR, "runtime.ts")],
      outfile: bundleFile,
      alias: {
        "@croco/framework-context": path.resolve(
          __dirname,
          "../../../framework-context/src/index.ts",
        ),
      },
      bundle: true,
      format: "cjs",
      platform: "node",
      tsconfig: path.join(TEMP_DIR, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundleFile], { cwd: TEMP_DIR, stdio: "pipe" });
  });

  it.each([
    "@Component() class Service {}",
    "@Component() export default class Service {}",
    "@Component() class Service {} export { Service as default };",
    "@Component() class Service {} export type { Service };",
    "@Component() class Service {} export { type Service };",
    "@Component() class Service {} export const PublicService = Service;",
  ])("rejects providers without a named runtime export: %s", (declaration) => {
    writeProject({
      "src/Service.ts": `import { Component } from "@croco/framework-context"; ${declaration}`,
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(
      "Decorated providers must be named exports",
    );
  });

  it("preserves the declared name when additional aliases are exported", () => {
    writeProject({
      "src/Service.ts": `
      import { Component } from "@croco/framework-context";
      @Component() export class Service {}
      export { Service as Alpha };
    `,
    });
    expect(compileDiGraph({ baseDir: TEMP_DIR }).manifest.providers[0]?.tokenId).toBe(
      "app:src/Service#Service",
    );
  });

  it("uses symbol identity and ignores a user decorator with the same name", () => {
    writeProject({
      "src/Fake.ts": `
        function Component(): ClassDecorator { return () => undefined; }
        @Component()
        export class FakeService {}
      `,
      "src/Real.ts": `
        import { Component as CrocoComponent } from "@croco/framework-context";
        @CrocoComponent()
        export class RealService {}
      `,
    });

    const result = compileDiGraph({ baseDir: TEMP_DIR });

    expect(result.manifest.providers.map((provider) => provider.exportName)).toEqual([
      "RealService",
    ]);
  });

  it("generates factories for static tokens, lazy references, and injected properties", () => {
    writeProject({
      "src/Dependencies.ts": `
        import { Component, Token } from "@croco/framework-context";
        export const SETTINGS = new Token<{ region: string }>("SETTINGS");
        export const LABEL = new Token<string>("LABEL");
        @Component()
        export class Repository {}
        @Component()
        export class Settings { region = "test"; }
      `,
      "src/Service.ts": `
        import { Component, Inject, InjectOptional } from "@croco/framework-context";
        import { LABEL, Repository, SETTINGS } from "./Dependencies";
        @Component()
        export class Service {
          @Inject(() => Repository)
          repository!: Repository;
          constructor(
            @Inject(SETTINGS) readonly settings: { region: string },
            @InjectOptional(LABEL) readonly label: string = "default",
          ) {}
        }
      `,
    });

    const result = compileDiGraph({
      baseDir: TEMP_DIR,
      bindings: [
        {
          token: { moduleSpecifier: "./src/Dependencies.ts", exportName: "SETTINGS" },
          useExisting: { moduleSpecifier: "./src/Dependencies.ts", exportName: "Settings" },
        },
      ],
    });

    expect(result.code).toContain("resolver.get(source0.SETTINGS)");
    expect(result.code).toContain("resolver.getOptional(source0.LABEL)");
    expect(result.code).toContain('instance["repository"] = resolver.get(source0.Repository)');
    expect(
      result.manifest.providers.find((provider) => provider.exportName === "Service")?.dependencies,
    ).toEqual([
      expect.objectContaining({ reason: "explicit-token" }),
      expect.objectContaining({ optional: true, reason: "explicit-token" }),
      expect.objectContaining({ propertyKey: "repository", reason: "explicit-token" }),
    ]);
  });

  it("produces deterministic code and input hashes", () => {
    writeProject({
      "src/Service.ts": `
        import { Component } from "@croco/framework-context";
        @Component()
        export class Service {}
      `,
    });

    const first = compileDiGraph({ baseDir: TEMP_DIR });
    const second = compileDiGraph({ baseDir: TEMP_DIR });

    expect(second.code).toBe(first.code);
    expect(second.manifest).toEqual(first.manifest);
  }, 30_000);

  it("keeps the input hash stable when authored code imports generated graph output", () => {
    writeProject({
      "src/Service.ts":
        'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
      "src/app.ts":
        'import { generatedDiGraph } from "../.croco/di.generated"; export const graph = generatedDiGraph;',
    });

    const first = compileDiGraph({ baseDir: TEMP_DIR });
    writeDiGraph(first);
    const second = compileDiGraph({ baseDir: TEMP_DIR });

    expect(second.manifest.inputHash).toBe(first.manifest.inputHash);
    expect(second.code).toBe(first.code);
  }, 30_000);

  it("resolves constructor import aliases through re-exports", () => {
    writeProject({
      "src/Dependency.ts":
        'import { Component } from "@croco/framework-context"; @Component() export class Dependency {}',
      "src/barrel.ts": 'export { Dependency as PublicDependency } from "./Dependency";',
      "src/Consumer.ts":
        'import { Component } from "@croco/framework-context"; import { PublicDependency as Alias } from "./barrel"; @Component() export class Consumer { constructor(readonly dependency: Alias) {} }',
    });
    expect(
      compileDiGraph({ baseDir: TEMP_DIR }).manifest.providers.find(
        (provider) => provider.exportName === "Consumer",
      )?.dependencies[0]?.tokenId,
    ).toBe("app:src/Dependency#Dependency");
  });

  it("uses the same provider for named, aliased and namespace injection", async () => {
    const baseDir = path.join(TEMP_DIR, "original");
    const relocated = path.join(TEMP_DIR, "relocated");
    const files = {
      "src/Service.ts": `
        import { Component, Token } from "@croco/framework-context";
        @Component() export class Service { value = 37; }
        @Component() export class Replacement { value = 53; }
        @Component() export class DefaultReplacement { value = 71; }
        export const TOKEN = new Token<Service>("service");
        const privateToken = new Token<Service>("default-service");
        export { privateToken as default };
      `,
      "src/barrel.ts": `
        export { Service as PublicService, TOKEN as default } from "./Service";
        export * as Nested from "./Service";
      `,
      "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import DirectDefault, { Service } from "./Service";
        import { default as NamedToken, Nested as RenamedNamespace, PublicService as Alias } from "./barrel";
        import * as Services from "./barrel";

        @Component() export class Consumer {
          constructor(
            @Inject(Service) readonly named: Service,
            @Inject(Alias) readonly aliased: Alias,
            @Inject(Services.PublicService) readonly fromNamespace: Services.PublicService,
            @Inject(() => Services.Nested.Service) readonly nested: Services.Nested.Service,
            @Inject(RenamedNamespace.Service) readonly fromRenamedNamespace: Service,
            @Inject(NamedToken) readonly namedToken: Service,
            @Inject(Services.default) readonly namespaceToken: Service,
            @Inject(DirectDefault) readonly directDefault: Service,
            @Inject(Services.Nested.default) readonly namespaceDefault: Service,
          ) {}
        }
      `,
    };
    writeProjectAt(baseDir, files);
    writeProjectAt(relocated, files);

    const options = {
      graphId: "namespace-token",
      bindings: (
        [
          ["TOKEN", "Replacement"],
          ["default", "DefaultReplacement"],
        ] as const
      ).map(([exportName, replacement]) => ({
        token: { moduleSpecifier: "./src/Service.ts", exportName },
        useExisting: { moduleSpecifier: "./src/Service.ts", exportName: replacement },
      })),
    };
    const result = compileDiGraph({ ...options, baseDir });
    expect(
      result.manifest.providers
        .find(({ exportName }) => exportName === "Consumer")
        ?.dependencies.map(({ tokenId }) => tokenId),
    ).toEqual([
      "app:src/Service#Service",
      "app:src/Service#Service",
      "app:src/Service#Service",
      "app:src/Service#Service",
      "app:src/Service#Service",
      "app:src/Service#TOKEN",
      "app:src/Service#TOKEN",
      "app:src/Service#default",
      "app:src/Service#default",
    ]);
    const relocatedResult = compileDiGraph({ ...options, baseDir: relocated });
    expect(relocatedResult.manifest).toEqual(result.manifest);
    expect(relocatedResult.code).toBe(result.code);

    writeDiGraph(result);
    const entry = path.join(baseDir, "runtime.ts");
    fs.writeFileSync(
      entry,
      `
      import { strict as assert } from "node:assert";
      import { Container } from "@croco/framework-context";
      import { generatedDiGraph } from "./.croco/di.generated";
      import { Consumer } from "./src/Consumer";
      import { DefaultReplacement, Replacement, Service } from "./src/Service";
      const scope = Container.createScope();
      scope.run(() => {
        Container.installGeneratedGraph(generatedDiGraph);
        const consumer = Container.get(Consumer);
        const service = Container.get(Service);
        const replacement = Container.get(Replacement);
        const defaultReplacement = Container.get(DefaultReplacement);
        assert.equal(service.value, 37);
        assert.equal(replacement.value, 53);
        assert.equal(consumer.named, service);
        assert.equal(consumer.aliased, service);
        assert.equal(consumer.fromNamespace, service);
        assert.equal(consumer.nested, service);
        assert.equal(consumer.fromRenamedNamespace, service);
        assert.equal(consumer.namedToken, replacement);
        assert.equal(consumer.namespaceToken, replacement);
        assert.equal(consumer.directDefault, defaultReplacement);
        assert.equal(consumer.namespaceDefault, defaultReplacement);
      });
      scope.dispose();
    `,
    );
    const bundle = path.join(baseDir, "runtime.cjs");
    await esbuild.build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      platform: "node",
      tsconfig: path.join(baseDir, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundle], { cwd: baseDir, stdio: "pipe" });
  }, 30_000);

  it("keeps diagnostics for object properties, computed expressions and type-only namespace exports", () => {
    writeProject({
      "src/Service.ts":
        'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
      "src/type-barrel.ts": 'export type * as TypeOnly from "./Service";',
      "src/type-forward.ts": 'export { TypeOnly } from "./type-barrel";',
      "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import * as Services from "./Service";
        import { TypeOnly } from "./type-forward";
        const object = { Service: Services.Service };

        @Component() export class Consumer {
          constructor(
            @Inject(object.Service) readonly fromObject: Services.Service,
            @Inject(Services["Service"]) readonly computed: Services.Service,
            @Inject(TypeOnly.Service) readonly typeOnly: Services.Service,
          ) {}
        }
      `,
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrowError(
      expect.objectContaining<Partial<DiCompilerError>>({
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: "CROCO_DI_COMPILE_003",
            message: expect.stringContaining("app:src/Consumer#object.Service"),
          }),
          expect.objectContaining({
            code: "CROCO_DI_COMPILE_002",
            file: "src/Consumer.ts",
            message: expect.stringContaining("Parameter 1"),
          }),
          expect.objectContaining({
            code: "CROCO_DI_COMPILE_002",
            file: "src/Consumer.ts",
            message: expect.stringContaining("Parameter 2"),
          }),
        ]),
      }),
    );
  });

  it("uses the same provider and factory for tsconfig paths and relative imports", async () => {
    const results = ["./barrel", "@app/barrel", "@app/barrel"].map((specifier, index) => {
      const baseDir = path.join(TEMP_DIR, `app-${index}`);
      writeProjectAt(baseDir, {
        "src/Service.ts": `
          import { Component } from "@croco/framework-context";
          export interface Service { value: number; }
          @Component() export class Service { value = 37; }
        `,
        "src/barrel.ts": 'export { Service as PublicService } from "./Service";',
        "src/Consumer.ts": `
          import { Component, Inject } from "@croco/framework-context";
          import { PublicService as Service } from "${specifier}";
          @Component() export class Consumer {
            constructor(readonly inferred: Service, @Inject(Service) readonly explicit: Service) {}
          }
        `,
      });
      const configFile = path.join(baseDir, "tsconfig.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
        compilerOptions: { paths: Record<string, string[]> };
      };
      config.compilerOptions.paths["@app/*"] = [path.join(baseDir, "src/*")];
      fs.writeFileSync(configFile, JSON.stringify(config));
      return compileDiGraph({ baseDir, graphId: "path-alias-fixture" });
    });

    const [relative, aliased, relocated] = results;
    expect(
      aliased.manifest.providers
        .find(({ exportName }) => exportName === "Consumer")
        ?.dependencies.map(({ tokenId, reason }) => ({ tokenId, reason })),
    ).toEqual([
      { tokenId: "app:src/Service#Service", reason: "constructor-type" },
      { tokenId: "app:src/Service#Service", reason: "explicit-token" },
    ]);
    expect(
      relative.manifest.providers
        .find(({ exportName }) => exportName === "Consumer")
        ?.dependencies.map(({ tokenId }) => tokenId),
    ).toEqual(["app:src/Service#Service", "app:src/Service#Service"]);
    expect(relocated.manifest).toEqual(aliased.manifest);
    expect(relocated.code).toBe(aliased.code);

    const baseDir = path.join(TEMP_DIR, "app-1");
    expect(() =>
      compileDiGraph({
        baseDir,
        modules: [
          { id: "library", providers: ["app:src/Service#Service"] },
          { id: "app", providers: ["app:src/Consumer#Consumer"], imports: ["library"] },
        ],
      }),
    ).toThrow("private provider");

    writeDiGraph(aliased);
    const entry = path.join(baseDir, "runtime.ts");
    fs.writeFileSync(
      entry,
      `
      import { strict as assert } from "node:assert";
      import { Container } from "@croco/framework-context";
      import { generatedDiGraph } from "./.croco/di.generated";
      import { Consumer } from "./src/Consumer";
      import { Service } from "./src/Service";
      const scope = Container.createScope();
      scope.run(() => {
        Container.installGeneratedGraph(generatedDiGraph);
        const consumer = Container.get(Consumer);
        const service = Container.get(Service);
        assert.equal(service.value, 37);
        assert.equal(consumer.inferred, service);
        assert.equal(consumer.explicit, service);
      });
      scope.dispose();
    `,
    );
    const bundle = path.join(baseDir, "runtime.cjs");
    await esbuild.build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      platform: "node",
      tsconfig: path.join(baseDir, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundle], { cwd: baseDir, stdio: "pipe" });
  }, 30_000);

  function writeTsconfigBindingFixture(
    staticServiceInitializer: string,
    tokensDeclaration = `@Component() export class Tokens {
      static readonly SERVICE = new Token<Service>("static-service");
    }`,
  ) {
    writeProject({
      "src/Service.ts": `
        import { Component, Token } from "@croco/framework-context";
        @Component() export class Service {}
        ${tokensDeclaration}
        @Component() export class Replacement {}
        export const SERVICE = new Token<Service>("service");
        const staticService = ${staticServiceInitializer};
        export { staticService as "Tokens.SERVICE" };
      `,
      "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import { PublicService, PublicServiceToken as SERVICE, PublicTokens, Service, Tokens } from "@app/service";
        import * as Services from "@app/service";
        @Component() export class Consumer {
          constructor(
            @Inject(SERVICE) readonly value: Service,
            readonly replacement: Service,
            @Inject(Tokens.SERVICE) readonly fromStaticMember: Service,
            @Inject(Services.PublicServiceToken) readonly fromNamespace: Service,
            @Inject(Services.Service) readonly namespaceReplacement: Service,
            @Inject(Services.Tokens.SERVICE) readonly namespaceStaticMember: Service,
            @Inject(Services.Nested.SERVICE) readonly nestedNamespaceToken: Service,
            @Inject(Services.Nested.Service) readonly nestedNamespaceReplacement: Service,
            @Inject(PublicService) readonly fromNamedAlias: Service,
            @Inject(Services.PublicService) readonly fromNamespaceAlias: Service,
            @Inject(PublicTokens.SERVICE) readonly fromNamedTokenMember: Service,
            @Inject(Services.PublicTokens.SERVICE) readonly fromNamespaceTokenMember: Service,
          ) {}
        }
      `,
      "src/service-barrel.ts": `
        export { SERVICE as PublicServiceToken, Service, Service as PublicService, Tokens, Tokens as PublicTokens, "Tokens.SERVICE" } from "./Service";
        export * as Nested from "./Service";
      `,
    });
    const configFile = path.join(TEMP_DIR, "tsconfig.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    config.compilerOptions.paths["@app/service"] = [path.join(TEMP_DIR, "src/service-barrel.ts")];
    fs.writeFileSync(configFile, JSON.stringify(config));
    return {
      baseDir: TEMP_DIR,
      bindings: ["PublicServiceToken", "Service", "Tokens.SERVICE"].map((exportName) => ({
        token: { moduleSpecifier: "@app/service", exportName },
        useExisting: { moduleSpecifier: "./src/Service.ts", exportName: "Replacement" },
      })),
    };
  }

  it.each([
    ["parenthesized property access", "(Tokens.SERVICE)", undefined],
    [
      "shared const token",
      "STATIC_SERVICE",
      `const STATIC_SERVICE = new Token<Service>("static-service");
       export const Tokens = { SERVICE: STATIC_SERVICE } as const;`,
    ],
  ] as const)(
    "honors tsconfig path bindings exported using %s",
    (_case, initializer, declaration) => {
      const result = compileDiGraph(writeTsconfigBindingFixture(initializer, declaration));
      expect(
        result.manifest.providers
          .find(({ exportName }) => exportName === "Consumer")
          ?.dependencies.map(({ tokenId }) => tokenId),
      ).toEqual([
        "package:@app/service#PublicServiceToken",
        "package:@app/service#Service",
        "package:@app/service#Tokens.SERVICE",
        "package:@app/service#PublicServiceToken",
        "package:@app/service#Service",
        "package:@app/service#Tokens.SERVICE",
        "package:@app/service#PublicServiceToken",
        "package:@app/service#Service",
        "app:src/Service#Service",
        "app:src/Service#Service",
        "package:@app/service#Tokens.SERVICE",
        "package:@app/service#Tokens.SERVICE",
      ]);
    },
  );

  it("preserves a configured token from a holder with a structural instance type", () => {
    writeProject({
      "src/Service.ts": `
        import { Component, Token } from "@croco/framework-context";
        @Component() export class Service {}
        class Actual { readonly SERVICE = new Token<Service>("actual"); }
        class View { readonly SERVICE = new Token<Service>("view"); }
        const actual = new Actual();
        export const Tokens: View = actual;
        const binding = actual.SERVICE;
        export { binding as "Tokens.SERVICE" };
      `,
      "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import { Tokens, Service } from "@app/service";
        import * as Services from "@app/service";
        @Component() export class Consumer {
          constructor(@Inject(Tokens.SERVICE) readonly named: Service,
                      @Inject(Services.Tokens.SERVICE) readonly namespaced: Service) {}
        }
      `,
    });
    const configPath = path.join(TEMP_DIR, "tsconfig.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    config.compilerOptions.paths["@app/service"] = [path.join(TEMP_DIR, "src/Service.ts")];
    fs.writeFileSync(configPath, JSON.stringify(config));
    const bindings = [
      {
        token: { moduleSpecifier: "@app/service", exportName: "Tokens.SERVICE" },
        useExisting: { moduleSpecifier: "./src/Service.ts", exportName: "Service" },
      },
    ];
    const result = compileDiGraph({ baseDir: TEMP_DIR, bindings });
    expect(
      result.manifest.providers
        .find(({ exportName }) => exportName === "Consumer")
        ?.dependencies.map(({ tokenId }) => tokenId),
    ).toEqual(["package:@app/service#Tokens.SERVICE", "package:@app/service#Tokens.SERVICE"]);
  });

  it.each([
    ["readonly static class member", undefined],
    [
      "const object member",
      'export const Tokens = { SERVICE: new Token<Service>("static-service") } as const;',
    ],
    [
      "parenthesized const object member",
      'export const Tokens = ({ SERVICE: new Token<Service>("static-service") } as const);',
    ],
  ] as const)("rejects a distinct binding token for a %s", (_member, tokensDeclaration) => {
    const options = writeTsconfigBindingFixture(
      'new Token<Service>("different")',
      tokensDeclaration,
    );
    expect(() => compileDiGraph(options)).toThrow(
      /CROCO_DI_COMPILE_002 Parameter 2[\s\S]*CROCO_DI_COMPILE_002 Parameter 5[\s\S]*CROCO_DI_COMPILE_003.*#PublicTokens\.SERVICE/u,
    );
  });

  it.each([
    [
      "direct token",
      'SERVICE: new Token<Service>("static-service")',
      'new Token<Service>("different")',
      false,
    ],
    ["const alias", "SERVICE: SERVICE", 'new Token<Service>("different")', false],
    ["shorthand const alias", "SERVICE", 'new Token<Service>("different")', false],
    ["alias of the same token", "SERVICE: SERVICE", "(Tokens.SERVICE)", true],
  ] as const)(
    "validates a relative namespace binding for a %s",
    (_case, member, exported, same) => {
      writeProject({
        "src/Service.ts": `
        import { Component, Token } from "@croco/framework-context";
        @Component() export class Service {}
        const SERVICE = new Token<Service>("static-service");
        export const Tokens = { ${member} } as const;
        const binding = ${exported};
        export { binding as "Tokens.SERVICE" };
      `,
        "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import * as Services from "./Service";
        @Component() export class Consumer {
          constructor(@Inject(Services.Tokens.SERVICE) readonly service: Services.Service) {}
        }
      `,
      });
      const bindings = [
        {
          token: { moduleSpecifier: "./src/Service.ts", exportName: "Tokens.SERVICE" },
          useExisting: { moduleSpecifier: "./src/Service.ts", exportName: "Service" },
        },
      ];
      const compile = () => compileDiGraph({ baseDir: TEMP_DIR, bindings });
      if (same) {
        const consumer = compile().manifest.providers.find(
          ({ exportName }) => exportName === "Consumer",
        );
        expect(consumer?.dependencies[0]?.tokenId).toBe("app:src/Service#Tokens.SERVICE");
      } else {
        expect(compile).toThrow(/CROCO_DI_COMPILE_002 Parameter 0/u);
      }
    },
  );

  it("preserves declared multi-binding order", () => {
    writeBindingFixture("InjectMany", "readonly Service[]");
    const options = {
      baseDir: TEMP_DIR,
      bindings: [binding("Other", { multiple: true }), binding("Service", { multiple: true })],
    };
    const result = compileDiGraph(options);
    expect(
      result.manifest.providers
        .filter((provider) => provider.stereotype === "binding")
        .map((provider) => provider.dependencies[0]?.tokenId),
    ).toEqual(["app:src/Service#Other", "app:src/Service#Service"]);
    expect(compileDiGraph(options).code).toBe(result.code);
  }, 30_000);

  it("rejects dynamic token calls", () => {
    writeProject({
      "src/Dynamic.ts":
        'import { Component, Inject, Token } from "@croco/framework-context"; function token() { return new Token<string>("dynamic"); } @Component() export class Dynamic { constructor(@Inject(token()) readonly value: string) {} }',
    });
    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(
      "cannot be resolved without executing user code",
    );
  }, 30_000);

  it.each([
    ["dependencies.0", null],
    ["dependencies.0", []],
    ["dependencies.0.tokenId", undefined],
    ["dependencies.0.tokenId", 42],
    ["dependencies.0.reason", "unknown"],
    ["dependencies.0.optional", "false"],
    ["dependencies.0.parameterIndex", -1],
    ["dependencies.0.propertyKey", 4],
    ["dependencies.0.source", null],
    ["dependencies.0.source.file", false],
    ["dependencies.0.source.line", 0],
    ["dependencies.0.source.column", 1.5],
    ["multiple", "false"],
    ["moduleName", 3],
    ["scope", "unknown"],
    ["source.line", -1],
    ["source.column", 0],
    ["tokenId", null],
  ])("rejects malformed descriptor provider field %s before writing artifacts", (field, value) => {
    const provider: Record<string, unknown> = {
      tokenId: "package:fixture#Service",
      exportName: "Service",
      stereotype: "Component",
      scope: "singleton",
      source: { file: "src/Service.ts", line: 2, column: 1 },
      dependencies: [
        {
          tokenId: "package:fixture#Other",
          reason: "explicit-token",
          source: { file: "src/Service.ts", line: 3, column: 4 },
        },
      ],
    };
    const keys = field.split(".");
    let parent = provider;
    for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
    parent[keys[keys.length - 1]!] = value;
    const descriptor = JSON.stringify(
      {
        version: "croco.di-package-descriptor.v1",
        compilerVersion: "croco.di-compiler.v1",
        packageName: "fixture",
        packageVersion: "1.0.0",
        inputHash: "fixture",
        graph: { import: "./graph.js", exportName: "generatedDiGraph" },
        providers: [provider],
        roots: [],
      },
      null,
      2,
    );
    writeProject({ "descriptor.json": descriptor });
    const graphFile = path.join(TEMP_DIR, ".croco/di.generated.ts");
    const manifestFile = path.join(TEMP_DIR, ".croco/di.manifest.json");
    fs.mkdirSync(path.dirname(graphFile), { recursive: true });
    fs.writeFileSync(graphFile, "previous graph");
    fs.writeFileSync(manifestFile, "previous manifest");
    let failure: unknown;
    try {
      writeDiGraph(
        compileDiGraph({ baseDir: TEMP_DIR, packageDescriptors: ["./descriptor.json"] }),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DiCompilerError);
    const diagnostic = (failure as DiCompilerError).diagnostics[0];
    expect(diagnostic).toMatchObject({
      code: "CROCO_DI_COMPILE_001",
      file: "descriptor.json",
      message: expect.stringContaining(`providers[0].${field.replace(".0", "[0]")}`),
    });
    expect(diagnostic?.line).toBeGreaterThan(1);
    expect(diagnostic?.column).toBeGreaterThan(1);
    if (value === undefined) {
      const reasonIndex = descriptor.indexOf('"reason": "explicit-token"');
      const dependencyStart = descriptor.lastIndexOf("{", reasonIndex);
      expect(diagnostic).toMatchObject({
        line: descriptor.slice(0, dependencyStart).split("\n").length,
        column: dependencyStart - descriptor.lastIndexOf("\n", dependencyStart - 1),
      });
    } else {
      const locationText = descriptor
        .split("\n")
        [(diagnostic?.line ?? 1) - 1]?.slice((diagnostic?.column ?? 1) - 1);
      expect(locationText?.startsWith(JSON.stringify(value))).toBe(true);
    }
    expect(fs.readFileSync(graphFile, "utf8")).toBe("previous graph");
    expect(fs.readFileSync(manifestFile, "utf8")).toBe("previous manifest");
  });

  it("rejects incompatible package descriptor compiler versions", () => {
    writeProject({
      "descriptor.json": JSON.stringify({
        version: "croco.di-package-descriptor.v1",
        compilerVersion: "unsupported",
        packageName: "fixture",
        packageVersion: "1",
        inputHash: "fixture",
        graph: { import: "./graph.js", exportName: "generatedDiGraph" },
        providers: [],
        roots: [],
      }),
    });
    expect(() =>
      compileDiGraph({ baseDir: TEMP_DIR, packageDescriptors: ["./descriptor.json"] }),
    ).toThrow("incompatible");
  });

  it.each(["linked", "configured"] as const)(
    "prefers a scanned class over a colliding %s binding through a remapped namespace",
    (kind) => {
      const libraryDir = path.join(TEMP_DIR, "library");
      const appDir = path.join(TEMP_DIR, "app");
      writeProjectAt(libraryDir, {
        "src/LibraryService.ts": `
        import { Component, Token } from "@croco/framework-context";
        @Component() export class LibraryService {}
        const service = new Token<LibraryService>("library service");
        export { service as "Nested.LibraryService" };
      `,
      });
      const library = compileDiGraph({
        baseDir: libraryDir,
        packageName: "@fixture/library",
        bindings: [
          {
            token: {
              moduleSpecifier: "./src/LibraryService.ts",
              exportName: "Nested.LibraryService",
            },
            useExisting: {
              moduleSpecifier: "./src/LibraryService.ts",
              exportName: "LibraryService",
            },
          },
        ],
      });
      writeDiGraph(library);
      const descriptorFile = path.join(libraryDir, ".croco", "di.package.json");
      writeDiPackageDescriptor(
        descriptorFile,
        createDiPackageDescriptor(library, {
          packageName: "@fixture/library",
          packageVersion: "1.0.0",
          graphImport: "./di.generated",
        }),
      );
      writeProjectAt(appDir, {
        "src/LocalService.ts":
          'import { Component } from "@croco/framework-context"; @Component() export class LibraryService {}',
        "src/LocalBarrel.ts":
          kind === "linked"
            ? 'export * as Nested from "./LocalService";'
            : `
        import { Token } from "@croco/framework-context";
        const collision = new Token("different");
        export { collision as "Nested.LibraryService" };
        export * as Nested from "./LocalService";
      `,
        "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import * as Library from "@fixture/library";
        @Component() export class Consumer {
          constructor(@Inject(Library.Nested.LibraryService) readonly service: Library.Nested.LibraryService) {}
        }
      `,
      });
      const configPath = path.join(appDir, "tsconfig.json");
      const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        compilerOptions: { paths: Record<string, string[]> };
      };
      config.compilerOptions.paths["@fixture/library"] = [path.join(appDir, "src/LocalBarrel.ts")];
      fs.writeFileSync(configPath, JSON.stringify(config));

      const graph = compileDiGraph(
        kind === "linked"
          ? {
              baseDir: appDir,
              packageDescriptors: [descriptorFile],
            }
          : {
              baseDir: appDir,
              bindings: [
                {
                  token: {
                    moduleSpecifier: "@fixture/library",
                    exportName: "Nested.LibraryService",
                  },
                  useExisting: {
                    moduleSpecifier: "./src/LocalService.ts",
                    exportName: "LibraryService",
                  },
                },
              ],
            },
      );

      expect(graph.manifest.providers.map(({ tokenId }) => tokenId)).toContain(
        "package:@fixture/library#Nested.LibraryService",
      );
      expect(
        graph.manifest.providers.find(({ exportName }) => exportName === "Consumer")
          ?.dependencies[0]?.tokenId,
      ).toBe("app:src/LocalService#LibraryService");
    },
  );

  it("links a selected package descriptor without scanning package sources", async () => {
    const libraryDir = path.join(TEMP_DIR, "library");
    const appDir = path.join(TEMP_DIR, "app");
    writeProjectAt(libraryDir, {
      "src/LibraryService.ts": `
        import { Component, InjectOptional, Token } from "@croco/framework-context";
        export const OPTIONAL = new Token<string>("optional");
        @Component()
        export class LibraryService {
          constructor(@InjectOptional(OPTIONAL) readonly optional?: string) {}
        }
      `,
    });
    const library = compileDiGraph({
      baseDir: libraryDir,
      graphId: "fixture-library",
      packageName: "@fixture/library",
    });
    writeDiGraph(library);
    const descriptorFile = path.join(libraryDir, ".croco", "di.package.json");
    writeDiPackageDescriptor(
      descriptorFile,
      createDiPackageDescriptor(library, {
        packageName: "@fixture/library",
        packageVersion: "1.0.0",
        graphImport: "./di.generated",
      }),
    );
    writeProjectAt(appDir, {
      "src/AppService.ts": `
        import { Component } from "@croco/framework-context";
        import { LibraryService } from "@fixture/library";
        @Component()
        export class AppService {
          constructor(readonly library: LibraryService) {}
        }
      `,
    });
    const appTsconfigFile = path.join(appDir, "tsconfig.json");
    const appTsconfig = JSON.parse(fs.readFileSync(appTsconfigFile, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    appTsconfig.compilerOptions.paths["@fixture/library"] = [
      path.join(libraryDir, "src/LibraryService.ts"),
    ];
    fs.writeFileSync(appTsconfigFile, JSON.stringify(appTsconfig));
    fs.writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "fixture-app", type: "module" }),
    );
    const installedLibraryDir = path.join(appDir, "node_modules/@fixture/library");
    fs.cpSync(path.join(libraryDir, "src"), path.join(installedLibraryDir, "src"), {
      recursive: true,
    });
    fs.cpSync(path.join(libraryDir, ".croco"), path.join(installedLibraryDir, ".croco"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(installedLibraryDir, "package.json"),
      JSON.stringify({
        name: "@fixture/library",
        version: "1.0.0",
        exports: { "./croco-di.json": "./.croco/di.package.json" },
      }),
    );

    const result = compileDiGraph({
      baseDir: appDir,
      packageDescriptors: ["@fixture/library/croco-di.json"],
    });
    writeDiGraph(result);

    expect(result.manifest.packages).toEqual([
      expect.objectContaining({
        packageName: "@fixture/library",
        packageVersion: "1.0.0",
      }),
    ]);
    expect(result.manifest.providers.map((provider) => provider.exportName)).toEqual([
      "AppService",
      "LibraryService",
    ]);
    expect(result.manifest.providers[1]?.tokenId).toBe("package:@fixture/library#LibraryService");
    expect(result.manifest.providers[1]?.dependencies[0]).toMatchObject({
      reason: "explicit-token",
      optional: true,
      parameterIndex: 0,
    });
    expect(result.manifest.providers[0]?.dependencies[0]?.tokenId).toBe(
      "package:@fixture/library#LibraryService",
    );
    expect(result.code).toMatch(/\.\.\.source\d+\.generatedDiGraph\.providers/u);
    expect(result.watchFiles).toContain(path.join(installedLibraryDir, ".croco/di.package.json"));
    const build = await esbuild.build({
      entryPoints: [result.outFile],
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
      external: ["@croco/framework-context", "@fixture/library"],
      tsconfig: path.join(appDir, "tsconfig.json"),
    });
    expect(build.errors).toEqual([]);
    const remappedDir = path.join(TEMP_DIR, "remapped");
    writeProjectAt(remappedDir, {
      "src/LocalService.ts":
        'import { Component } from "@croco/framework-context"; @Component() export class LibraryService {}',
      "src/Consumer.ts": `
        import { Component, Inject } from "@croco/framework-context";
        import { LibraryService } from "@fixture/library";
        import * as Library from "@fixture/library";
        @Component() export class Consumer {
          constructor(
            @Inject(LibraryService) readonly named: LibraryService,
            @Inject(Library.LibraryService) readonly namespaced: LibraryService,
          ) {}
        }
      `,
    });
    const remappedConfigPath = path.join(remappedDir, "tsconfig.json");
    const remappedConfig = JSON.parse(fs.readFileSync(remappedConfigPath, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    remappedConfig.compilerOptions.paths["@fixture/library"] = [
      path.join(remappedDir, "src/LocalService.ts"),
    ];
    fs.writeFileSync(remappedConfigPath, JSON.stringify(remappedConfig));
    const remapped = compileDiGraph({ baseDir: remappedDir, packageDescriptors: [descriptorFile] });
    expect(
      remapped.manifest.providers
        .find(({ exportName }) => exportName === "Consumer")
        ?.dependencies.map(({ tokenId }) => tokenId),
    ).toEqual(["app:src/LocalService#LibraryService", "app:src/LocalService#LibraryService"]);

    const multiDescriptor = createDiPackageDescriptor(library, {
      packageName: "@fixture/library",
      packageVersion: "1.0.0",
      graphImport: "./di.generated",
    });
    const multipleProviders = multiDescriptor.providers.map((provider) => ({
      ...provider,
      multiple: true,
    }));
    writeDiPackageDescriptor(path.join(installedLibraryDir, ".croco/di.package.json"), {
      ...multiDescriptor,
      providers: [...multipleProviders, ...multipleProviders],
    });
    const compileLinked = () =>
      compileDiGraph({ baseDir: appDir, packageDescriptors: ["@fixture/library/croco-di.json"] });
    expect(compileLinked).toThrow("ambiguous");
    for (const injection of ["Inject", "InjectOptional", "InjectMany"]) {
      fs.writeFileSync(
        path.join(appDir, "src/AppService.ts"),
        `
        import { Component, ${injection} } from "@croco/framework-context";
        import { LibraryService } from "@fixture/library";
        @Component() export class AppService {
          constructor(@${injection}(LibraryService) readonly library: ${injection === "InjectMany" ? "readonly LibraryService[]" : "LibraryService | undefined"}) {}
        }
      `,
      );
      if (injection === "InjectMany") expect(compileLinked().code).toContain("resolver.getMany(");
      else expect(compileLinked).toThrow("ambiguous");
    }
  }, 30_000);

  it("builds and runs an app from a packed package graph without reflection fallback", async () => {
    const libraryDir = path.join(TEMP_DIR, "packed-library");
    const appDir = path.join(TEMP_DIR, "packed-app");
    const tarballDir = path.join(TEMP_DIR, "tarballs");
    writeProjectAt(libraryDir, {
      "src/LibraryService.ts": `
          import { Component } from "@croco/framework-context";
          @Component()
          export class LibraryService { readonly source = "packed-library"; }
        `,
    });
    const library = compileDiGraph({
      baseDir: libraryDir,
      graphId: "@fixture/packed-library",
      packageName: "@fixture/packed-library",
    });
    writeDiGraph(library);
    await esbuild.build({
      entryPoints: [path.join(libraryDir, "src/LibraryService.ts"), library.outFile],
      outdir: path.join(libraryDir, "dist"),
      outbase: libraryDir,
      bundle: false,
      format: "esm",
      platform: "node",
      tsconfig: path.join(libraryDir, "tsconfig.json"),
    });
    fs.writeFileSync(
      path.join(libraryDir, "dist/src/LibraryService.d.ts"),
      "export declare class LibraryService { readonly source: string; }",
    );
    fs.writeFileSync(
      path.join(libraryDir, "dist/.croco/di.generated.d.ts"),
      'export declare const generatedDiGraph: import("@croco/framework-context").GeneratedDiGraph;',
    );
    writeDiPackageDescriptor(
      path.join(libraryDir, "dist/croco-di.json"),
      createDiPackageDescriptor(library, {
        packageName: "@fixture/packed-library",
        packageVersion: "1.0.0",
        graphImport: "./.croco/di.generated.js",
      }),
    );
    fs.writeFileSync(
      path.join(libraryDir, "package.json"),
      JSON.stringify({
        name: "@fixture/packed-library",
        version: "1.0.0",
        type: "module",
        files: ["dist"],
        exports: {
          ".": {
            types: "./dist/src/LibraryService.d.ts",
            import: "./dist/src/LibraryService.js",
            require: "./dist/src/LibraryService.js",
          },
          "./croco-di.json": "./dist/croco-di.json",
        },
      }),
    );
    fs.mkdirSync(tarballDir, { recursive: true });
    const tarballName = execFileSync(
      "npm",
      ["pack", "--silent", "--pack-destination", tarballDir],
      { cwd: libraryDir, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .at(-1);
    if (!tarballName) throw new Error("npm pack did not report a tarball name");

    writeProjectAt(appDir, {
      "src/AppService.ts": `
          import { Component } from "@croco/framework-context";
          import { LibraryService } from "@fixture/packed-library";
          @Component()
          export class AppService {
            constructor(readonly library: LibraryService) {}
          }
          @Component()
          export class Replacement { readonly source = "replacement"; }
        `,
    });
    fs.writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "packed-consumer", private: true, type: "module" }),
    );
    execFileSync(
      "npm",
      [
        "install",
        "--silent",
        "--ignore-scripts",
        // This dependency-free local tarball tests graph consumption. The
        // repository dependency-audit-policy gate owns vulnerability checks.
        "--no-audit",
        "--no-package-lock",
        "--offline",
        path.join(tarballDir, tarballName),
      ],
      { cwd: appDir, stdio: "pipe" },
    );

    expect(fs.existsSync(path.join(appDir, "node_modules/@fixture/packed-library/src"))).toBe(
      false,
    );
    const app = compileDiGraph({
      baseDir: appDir,
      packageDescriptors: ["@fixture/packed-library/croco-di.json"],
    });
    writeDiGraph(app);
    const overridden = compileDiGraph({
      baseDir: appDir,
      packageDescriptors: ["@fixture/packed-library/croco-di.json"],
      outFile: ".croco/override.generated.ts",
      manifestFile: ".croco/override.manifest.json",
      bindings: [
        {
          token: { moduleSpecifier: "@fixture/packed-library", exportName: "LibraryService" },
          useExisting: { moduleSpecifier: "./src/AppService.ts", exportName: "Replacement" },
          override: true,
        },
      ],
    });
    writeDiGraph(overridden);
    fs.writeFileSync(
      path.join(appDir, "runtime.ts"),
      `
          import { Container } from "@croco/framework-context";
          import { generatedDiGraph } from "./.croco/di.generated";
          import { generatedDiGraph as overrideGraph } from "./.croco/override.generated";
          import { AppService } from "./src/AppService";
          const scope = Container.createScope();
          const otherScope = Container.createScope();
          otherScope.run(() => {
            Container.installGeneratedGraph(overrideGraph);
            if (Container.get(AppService).library.source !== "replacement") throw new Error("override failed");
          });
          scope.run(() => {
            Container.installGeneratedGraph(generatedDiGraph);
            const service = Container.get(AppService);
            if (service.library.source !== "packed-library") throw new Error("packed graph resolution failed");
          });
          scope.dispose();
          otherScope.run(() => {
            if (Container.get(AppService).library.source !== "replacement") throw new Error("scope isolation failed");
          });
          otherScope.dispose();
        `,
    );
    const bundleFile = path.join(appDir, "runtime.cjs");
    await esbuild.build({
      entryPoints: [path.join(appDir, "runtime.ts")],
      outfile: bundleFile,
      alias: {
        "@croco/framework-context": path.resolve(
          __dirname,
          "../../../framework-context/src/index.ts",
        ),
      },
      bundle: true,
      format: "cjs",
      platform: "node",
      tsconfig: path.join(appDir, "tsconfig.json"),
    });
    execFileSync(process.execPath, [bundleFile], { cwd: appDir, stdio: "pipe" });

    expect(app.manifest.packages[0]?.packageName).toBe("@fixture/packed-library");
    expect(app.code).not.toContain("design:paramtypes");
    expect(app.code).not.toContain("typedi");
  }, 30_000);

  it("excludes tests, benchmarks, fixtures, scripts, generated files, and client code by default", () => {
    const service = `
      import { Component } from "@croco/framework-context";
      @Component()
      export class Service {}
    `;
    writeProject({
      "src/Included.ts": service,
      "src/Excluded.spec.ts": service,
      "src/Excluded.test.tsx": service,
      "src/Excluded.spec.mts": service,
      "src/Excluded.test.cts": service,
      "src/Excluded.bench.ts": service,
      "src/Excluded.bench.tsx": service,
      "src/Excluded.bench.mts": service,
      "src/Excluded.bench.cts": service,
      "src/fixtures/Excluded.ts": service,
      "src/scripts/Excluded.ts": service,
      "src/generated/Excluded.ts": service,
      "src/client/Excluded.ts": service,
    });

    const result = compileDiGraph({ baseDir: TEMP_DIR });

    expect(result.manifest.providers).toHaveLength(1);
    expect(result.manifest.providers[0]?.source.file).toBe("src/Included.ts");
  });

  it("rejects interface dependencies before generating a factory", () => {
    writeProject({
      "src/Service.ts": `
        import { Component } from "@croco/framework-context";
        interface Gateway { charge(): void }
        @Component()
        export class Service { constructor(readonly gateway: Gateway) {} }
      `,
    });

    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrowError(
      expect.objectContaining<Partial<DiCompilerError>>({
        diagnostics: [
          expect.objectContaining({
            code: "CROCO_DI_COMPILE_002",
            file: "src/Service.ts",
          }),
        ],
      }),
    );
  });

  it("rejects eager cycles and singleton captures of shorter-lived providers", () => {
    writeProject({
      "src/Cycle.ts": `
        import { Component, Inject } from "@croco/framework-context";
        @Component()
        export class First { constructor(@Inject(() => Second) readonly second: Second) {} }
        @Component()
        export class Second { constructor(readonly first: First) {} }
      `,
    });

    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(/dependency cycle/);

    writeProject({
      "src/Cycle.ts": "",
      "src/Scope.ts": `
        import { Component } from "@croco/framework-context";
        @Component({ scope: "request" })
        export class RequestService {}
        @Component()
        export class SingletonService { constructor(readonly request: RequestService) {} }
      `,
    });

    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(/cannot capture request provider/);

    writeProject({
      "src/Scope.ts": `
        import { Component } from "@croco/framework-context";
        @Component({ scope: "transient" })
        export class TransientService {}
        @Component()
        export class SingletonService { constructor(readonly transient: TransientService) {} }
      `,
    });

    expect(() => compileDiGraph({ baseDir: TEMP_DIR })).toThrow(
      /cannot capture transient provider/,
    );
  });
});
