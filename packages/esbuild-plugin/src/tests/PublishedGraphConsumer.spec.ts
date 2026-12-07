import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const commandTimeoutMs = 180_000;

describe("published generated DI graph", () => {
  it("compiles and runs a source-free consumer using packed Croco packages and a versioned library descriptor", () => {
    const root = mkdtempSync(join(tmpdir(), "croco-packed-di-consumer-"));
    const packDir = join(root, "tarballs");
    const libraryDir = join(root, "library");
    const consumerDir = join(root, "consumer");

    try {
      mkdirSync(packDir);
      const packed = packCrocoPackages(packDir);
      writePackageJson(libraryDir, {
        name: "@fixture/packed-library",
        version: "1.0.0",
        private: true,
        type: "module",
      });
      writeOverrides(libraryDir, packed);
      installPackedDependencies(libraryDir, packed);
      writeFileSync(
        join(libraryDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            experimentalDecorators: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            skipLibCheck: true,
            strict: true,
            target: "ES2022",
          },
          include: ["src/**/*.ts"],
        }),
      );
      writeFileSync(
        join(libraryDir, "src/LibraryService.ts"),
        `
import { Component, Token } from "@croco/framework-context";
@Component() export class LibraryService { readonly source = "packed-library"; }
@Component() export class NamedService { readonly source = "named-export"; }
export const TOKEN = new Token<LibraryService>("unregistered");
export const Tokens = { SERVICE: TOKEN, VALID: new Token<LibraryService>("valid") };
const validMember = Tokens.VALID;
export { validMember as "Nested.Tokens.VALID" };
`,
      );
      writeFileSync(
        join(libraryDir, "src/BoundToken.ts"),
        `
import { Token } from "@croco/framework-context";
import type { LibraryService } from "./LibraryService.js";
const bound = new Token<LibraryService>("bound");
const boundMember = new Token<LibraryService>("bound-member");
const boundNamespaceToken = new Token<LibraryService>("bound-namespace-token");
export { bound as TOKEN, boundMember as "Tokens.SERVICE", boundNamespaceToken as "Nested.TOKEN" };
`,
      );
      mkdirSync(join(libraryDir, "src/feature/src"), { recursive: true });
      writeFileSync(
        join(libraryDir, "src/feature/src/LibraryService.ts"),
        'export class LibraryService { readonly source = "unregistered"; }\n',
      );
      const libraryExports = `
export { NamedService, NamedService as NamedAlias, Tokens, "Nested.Tokens.VALID" } from "./LibraryService.js";
export { "Nested.TOKEN", "Tokens.SERVICE" } from "./BoundToken.js";
export * as Nested from "./LibraryService.js";
export * as Unregistered from "./feature/src/LibraryService.js";
`;
      writeFileSync(join(libraryDir, "src/index.ts"), libraryExports);
      writeFileSync(
        join(libraryDir, "build.mjs"),
        `import { compileDiGraph, createDiPackageDescriptor, writeDiGraph, writeDiPackageDescriptor } from "@croco/esbuild-plugin";
import { build } from "esbuild";
const graph = compileDiGraph({
  baseDir: process.cwd(),
  graphId: "@fixture/packed-library",
  packageName: "@fixture/packed-library",
  bindings: ["TOKEN", "Tokens.SERVICE", "Nested.TOKEN"].map((exportName) => ({
    token: { moduleSpecifier: "./src/BoundToken.ts", exportName },
    useExisting: { moduleSpecifier: "./src/LibraryService.ts", exportName: "LibraryService" },
  })).concat({
    token: { moduleSpecifier: "./src/LibraryService.ts", exportName: "Nested.Tokens.VALID" },
    useExisting: { moduleSpecifier: "./src/LibraryService.ts", exportName: "LibraryService" },
  }),
});
writeDiGraph(graph);
await build({ entryPoints: ["src/index.ts", "src/LibraryService.ts", "src/BoundToken.ts", "src/feature/src/LibraryService.ts", graph.outFile], outdir: "dist", outbase: process.cwd(), bundle: false, format: "esm", platform: "node", tsconfig: "tsconfig.json" });
writeDiPackageDescriptor("dist/croco-di.json", createDiPackageDescriptor(graph, { packageName: "@fixture/packed-library", packageVersion: "1.0.0", graphImport: "./.croco/di.generated.js" }));
`,
      );
      run("node", ["build.mjs"], libraryDir);
      writeFileSync(
        join(libraryDir, "dist/src/LibraryService.d.ts"),
        `
import type { Token } from "@croco/framework-context";
export declare class LibraryService { readonly source: string; }
export declare class NamedService { readonly source: string; }
export declare const TOKEN: Token<LibraryService>;
export declare const Tokens: { SERVICE: Token<LibraryService>; VALID: Token<LibraryService> };
declare const validMember: Token<LibraryService>;
export { validMember as "Nested.Tokens.VALID" };
`,
      );
      writeFileSync(
        join(libraryDir, "dist/src/BoundToken.d.ts"),
        `
import type { Token } from "@croco/framework-context";
import type { LibraryService } from "./LibraryService.js";
declare const boundNamespaceToken: Token<LibraryService>;
declare const boundMember: Token<LibraryService>;
export { boundNamespaceToken as "Nested.TOKEN", boundMember as "Tokens.SERVICE" };
`,
      );
      writeFileSync(
        join(libraryDir, "dist/src/feature/src/LibraryService.d.ts"),
        "export declare class LibraryService { readonly source: string; }\n",
      );
      writeFileSync(join(libraryDir, "dist/src/index.d.ts"), libraryExports);
      writeFileSync(
        join(libraryDir, "dist/.croco/di.generated.d.ts"),
        'export declare const generatedDiGraph: import("@croco/framework-context").GeneratedDiGraph;\n',
      );
      writePackageJson(libraryDir, {
        name: "@fixture/packed-library",
        version: "1.0.0",
        type: "module",
        files: ["dist"],
        peerDependencies: { "@croco/framework-context": "*" },
        exports: {
          ".": { types: "./dist/src/index.d.ts", default: "./dist/src/index.js" },
          "./croco-di.json": "./dist/croco-di.json",
        },
      });
      const libraryTarball = join(
        packDir,
        run("npm", ["pack", "--silent", "--pack-destination", packDir], libraryDir).trim(),
      );

      writePackageJson(consumerDir, { name: "packed-di-consumer", private: true, type: "module" });
      writeOverrides(consumerDir, packed);
      installPackedDependencies(consumerDir, packed, libraryTarball);
      writeFileSync(
        join(consumerDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            experimentalDecorators: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            paths: { "@app/library": ["./src/LibraryBarrel.ts"] },
            skipLibCheck: true,
            strict: true,
            target: "ES2022",
          },
          include: ["src/**/*.ts"],
        }),
      );
      writeFileSync(
        join(consumerDir, "src/LibraryBarrel.ts"),
        'export * as Services from "@fixture/packed-library";\n',
      );
      writeFileSync(
        join(consumerDir, "src/AppService.ts"),
        `import { Component, Inject } from "@croco/framework-context";
import { NamedAlias as RenamedService, Nested } from "@fixture/packed-library";
import * as Library from "@fixture/packed-library";
import { Services } from "./LibraryBarrel.js";
import * as App from "@app/library";
@Component() export class AppService {
  constructor(
    @Inject(Nested.LibraryService) readonly library: Nested.LibraryService,
    @Inject(Library.Nested.LibraryService) readonly nested: Library.Nested.LibraryService,
    @Inject(Services.Nested.LibraryService) readonly fromBarrel: Services.Nested.LibraryService,
    @Inject(App.Services.Nested.LibraryService) readonly fromAppNamespace: App.Services.Nested.LibraryService,
    @Inject(Library.NamedAlias) readonly namedAlias: Library.NamedAlias,
    @Inject(RenamedService) readonly renamed: RenamedService,
    @Inject(Nested.Tokens.VALID) readonly validMember: Nested.LibraryService,
  ) {}
}
`,
      );
      writeFileSync(
        join(consumerDir, "runtime.ts"),
        `import { ApplicationRuntime } from "@croco/framework-module";
import { generatedDiGraph } from "./.croco/di.generated";
import { AppService } from "./src/AppService";
import { NamedService } from "@fixture/packed-library";
Reflect.getMetadata = () => { throw new Error("reflection fallback was used"); };
Reflect.getOwnMetadata = () => { throw new Error("reflection fallback was used"); };
const app = new ApplicationRuntime({ generatedGraph: generatedDiGraph });
await app.initialize();
const service = app.get(AppService);
if (
  service.library.source !== "packed-library" ||
  service.nested !== service.library ||
  service.fromBarrel !== service.library ||
  service.fromAppNamespace !== service.library ||
  service.namedAlias !== app.get(NamedService) ||
  service.renamed !== service.namedAlias ||
  service.validMember !== service.library
) throw new Error("packed graph resolution failed");
await app.dispose();
process.stdout.write("packed graph consumer passed");
`,
      );
      writeFileSync(
        join(consumerDir, "build.mjs"),
        `import { compileDiGraph, writeDiGraph } from "@croco/esbuild-plugin";
import { build } from "esbuild";
const graph = compileDiGraph({ baseDir: process.cwd(), packageDescriptors: ["@fixture/packed-library/croco-di.json"] });
writeDiGraph(graph);
await build({ entryPoints: ["runtime.ts"], outfile: "runtime.mjs", bundle: true, format: "esm", platform: "node", tsconfig: "tsconfig.json" });
`,
      );

      run("node", ["build.mjs"], consumerDir);
      const manifest = JSON.parse(
        readFileSync(join(consumerDir, ".croco/di.manifest.json"), "utf8"),
      ) as {
        packages: { packageName: string; packageVersion: string }[];
        providers: { exportName: string; dependencies: { tokenId: string }[] }[];
      };
      expect(manifest.packages).toEqual([
        expect.objectContaining({
          packageName: "@fixture/packed-library",
          packageVersion: "1.0.0",
        }),
      ]);
      expect(
        manifest.providers
          .find(({ exportName }) => exportName === "AppService")
          ?.dependencies.map(({ tokenId }) => tokenId),
      ).toEqual([
        "package:@fixture/packed-library#LibraryService",
        "package:@fixture/packed-library#LibraryService",
        "package:@fixture/packed-library#LibraryService",
        "package:@fixture/packed-library#LibraryService",
        "package:@fixture/packed-library#NamedService",
        "package:@fixture/packed-library#NamedService",
        "package:@fixture/packed-library#Nested.Tokens.VALID",
      ]);
      expect(existsSync(join(consumerDir, "node_modules/@fixture/packed-library/src"))).toBe(false);
      expect(existsSync(join(consumerDir, "node_modules/typedi"))).toBe(false);
      expect(run("node", ["runtime.mjs"], consumerDir)).toBe("packed graph consumer passed");

      writeFileSync(
        join(consumerDir, "src/InvalidService.ts"),
        `import { Component, Inject } from "@croco/framework-context";
import * as Library from "@fixture/packed-library";
@Component() export class InvalidService {
  constructor(
    @Inject(Library.Unregistered.LibraryService) readonly service: Library.Unregistered.LibraryService,
    @Inject(Library.Nested.Tokens.SERVICE) readonly member: Library.Nested.LibraryService,
  ) {}
}
`,
      );
      expect(() => run("node", ["build.mjs"], consumerDir)).toThrow(
        /CROCO_DI_COMPILE_003.*#Unregistered\.LibraryService[\s\S]*CROCO_DI_COMPILE_003.*#Nested\.Tokens\.SERVICE/u,
      );
      writeFileSync(
        join(consumerDir, "src/InvalidService.ts"),
        `import { Component, Inject } from "@croco/framework-context";
import * as Library from "@fixture/packed-library";
@Component() export class InvalidService {
  constructor(@Inject(Library.Nested.TOKEN) readonly token: Library.Nested.LibraryService) {}
}
`,
      );
      run("node", ["build.mjs"], consumerDir);
      expect(() => run("node", ["runtime.mjs"], consumerDir)).toThrow(
        "framework-context/generated-di-token-identity-conflict",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 360_000);
});

function packCrocoPackages(packDir: string): Record<string, string> {
  run("pnpm", ["--filter", "@croco/framework-module...", "build"], repositoryRoot);
  run("pnpm", ["--filter", "@croco/esbuild-plugin", "build"], repositoryRoot);
  const packages = [
    "problems-core",
    "diagnostics-core",
    "framework-context",
    "framework-module",
    "esbuild-plugin",
  ];
  const packed: Record<string, string> = {};
  for (const name of packages) {
    run(
      "pnpm",
      ["--filter", `@croco/${name}`, "pack", "--pack-destination", packDir],
      repositoryRoot,
    );
    const tarball = readdirSync(packDir).find(
      (entry) => entry.startsWith(`croco-${name}-`) && entry.endsWith(".tgz"),
    );
    if (!tarball) throw new Error(`Missing packed @croco/${name} tarball`);
    packed[`@croco/${name}`] = join(packDir, tarball);
  }
  return packed;
}

function writePackageJson(directory: string, manifest: object): void {
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeOverrides(directory: string, packed: Record<string, string>): void {
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    `packages:\n  - .\noverrides:\n${Object.entries(packed)
      .map(([name, tarball]) => `  ${JSON.stringify(name)}: ${JSON.stringify(`file:${tarball}`)}`)
      .join("\n")}\n`,
  );
}

function installPackedDependencies(
  directory: string,
  packed: Record<string, string>,
  libraryTarball?: string,
): void {
  run(
    "pnpm",
    [
      "add",
      "--prod",
      ...Object.values(packed),
      ...(libraryTarball ? [libraryTarball] : []),
      "esbuild@0.20.2",
      "typescript@6.0.3",
      "--ignore-scripts",
    ],
    directory,
  );
}

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: commandTimeoutMs });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed\n${result.error?.message ?? ""}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
  return result.stdout.trim();
}
