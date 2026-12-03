import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageDir = resolve(__dirname, "../..");
const rootDir = resolve(packageDir, "../..");
const commandTimeoutMs = 180_000;
const publishedContractTimeoutMs = 360_000;
const supportedPostcssVersion = "8.5.28";

type BuildTarget = {
  readonly packageName: string;
  readonly sourceDir: string;
  readonly artifacts: readonly string[];
};

type PackageTarballs = {
  readonly cacheCore: string;
  readonly seoCore: string;
  readonly diagnosticsCore: string;
  readonly frameworkContext: string;
  readonly frameworkPreset: string;
  readonly metaVite: string;
  readonly presentationPreset: string;
  readonly problemsCore: string;
  readonly storageCore: string;
  readonly transportDependencies: Readonly<Record<string, string>>;
};

type CommandInvocation = {
  readonly args: readonly string[];
  readonly command: string;
};

type CommandResult = {
  readonly error?: Error;
  readonly status: number | null;
  readonly stderr: string | null | undefined;
  readonly stdout: string | null | undefined;
};

const buildTargets: readonly BuildTarget[] = [
  libraryBuildTarget("problems-core"),
  libraryBuildTarget("seo-core"),
  libraryBuildTarget("diagnostics-core"),
  libraryBuildTarget("framework-context"),
  libraryBuildTarget("framework-preset"),
  libraryBuildTarget("cache-core"),
  libraryBuildTarget("storage-core"),
  libraryBuildTarget("presentation-preset"),
  ...transportDependencyNames().map((name) => libraryBuildTarget(name.slice("@croco/".length))),
  {
    packageName: "@croco/meta-vite",
    sourceDir: join(packageDir, "src"),
    artifacts: [
      join(packageDir, "dist", "index.js"),
      join(packageDir, "dist", "index.mjs"),
      join(packageDir, "dist", "index.d.ts"),
      join(packageDir, "dist", "index.d.mts"),
      join(packageDir, "dist", "libs", "isr", "adapters", "index.js"),
      join(packageDir, "dist", "libs", "isr", "adapters", "index.mjs"),
      join(packageDir, "dist", "libs", "isr", "adapters", "index.d.ts"),
      join(packageDir, "dist", "libs", "rsc", "flightEncode.entry.js"),
      join(packageDir, "dist", "libs", "rsc", "flightEncode.entry.mjs"),
      join(packageDir, "dist", "libs", "rsc", "flightEncode.entry.d.ts"),
      join(packageDir, "dist", "libs", "isr", "adapters", "index.d.mts"),
      join(packageDir, "dist", "libs", "rsc", "serverEntry.mjs"),
      join(packageDir, "dist", "libs", "rsc", "ssrEntry.mjs"),
      join(packageDir, "dist", "libs", "rsc", "rscBuildWorker.mjs"),
    ],
  },
];

describe("published @croco/meta-vite contract", () => {
  it(
    "isolates generated request providers while rendering concurrent SSR requests from tarballs",
    () => {
      const packRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-di-pack-"));
      const consumerRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-di-consumer-"));

      try {
        const tarballs = packPackages(packRoot);
        writeConsumerPackageJson(consumerRoot, tarballs);
        installMetaViteConsumer(consumerRoot, tarballs, [
          tarballs.frameworkContext,
          "react@19.3.1",
          "react-dom@19.3.1",
          "react-server-dom-webpack@19.3.1",
          "vite@6.4.3",
          "zod@^4.6.6",
        ]);
        writeFileSync(
          join(consumerRoot, "runtime.mjs"),
          readFileSync(join(__dirname, "fixtures", "generated-di-ssr.mjs"), "utf8"),
        );

        expect(run("node", ["runtime.mjs"], consumerRoot).stdout.trim()).toBe(
          "generated DI SSR request isolation passed",
        );
      } finally {
        rmSync(packRoot, { force: true, recursive: true });
        rmSync(consumerRoot, { force: true, recursive: true });
      }
    },
    publishedContractTimeoutMs,
  );

  it(
    "serves a built RSC app with client islands and Flight refresh through the published Node adapter",
    async () => {
      const packRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-rsc-pack-"));
      const consumerRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-rsc-consumer-"));
      let server: ChildProcess | undefined;

      try {
        const tarballs = packPackages(packRoot);
        writeConsumerPackageJson(consumerRoot, tarballs);
        installMetaViteConsumer(consumerRoot, tarballs, [
          "react@19.3.1",
          "react-dom@19.3.1",
          "react-server-dom-webpack@19.3.1",
          "vite@6.4.3",
          "@vitejs/plugin-rsc@0.5.38",
          "@hono/node-server@1.19.17",
          "hono@4.12.34",
          "zod@^4.6.6",
        ]);
        cpSync(join(__dirname, "fixtures", "rsc-node-consumer"), consumerRoot, { recursive: true });
        run("node", [join("node_modules", "vite", "bin", "vite.js"), "build"], consumerRoot, {
          NODE_ENV: "production",
        });

        expect(readTree(join(consumerRoot, "dist", "client"))).not.toContain(SERVER_ONLY_TOKEN);
        expect(readTree(join(consumerRoot, "dist", "rsc"))).toContain(SERVER_ONLY_TOKEN);

        const started = await startConsumerServer(consumerRoot);
        server = started.process;
        const origin = started.origin;
        const manifestVersion = (
          JSON.parse(
            readFileSync(
              join(consumerRoot, "dist", "client", "croco-rsc-client-build.json"),
              "utf8",
            ),
          ) as { clientManifestVersion: string }
        ).clientManifestVersion;

        const html = await fetch(`${origin}/`);
        const document = await html.text();
        expect(html.status).toBe(200);
        expect(html.headers.get("cache-control")).toBe("private, no-store");
        expect(document).toContain("path=<!-- -->/<!-- --> tenant=<!-- -->server-tenant");
        expect(document).toContain('<meta name="croco:rsc-initial-flight" content="streamed">');
        expect(document).toContain('data-croco-rsc-flight="end"');
        expect(document).not.toContain(SERVER_ONLY_TOKEN);

        const flight = await fetch(`${origin}/.rsc`, {
          headers: { "x-croco-rsc-client-manifest": manifestVersion },
        });
        expect(flight.status).toBe(200);
        expect(flight.headers.get("content-type")).toBe("text/x-component; charset=utf-8");
        expect(await flight.text()).toContain("server-tenant");

        const stale = await fetch(`${origin}/.rsc`, {
          headers: { "x-croco-rsc-client-manifest": "stale" },
        });
        expect(stale.status).toBe(400);
        expect((await fetch(`${origin}/missing`)).status).toBe(404);
        expect(await requestWithHost(origin, "attacker.example")).toBe(400);

        const browserState = await exerciseInBrowser(origin);
        expect(browserState).toEqual({
          whileHeld: {
            counter: "count=1",
            heldFallback: "holding",
            heldContent: null,
            flightRequests: 0,
          },
          afterRelease: { held: "held:released", counter: "count=1", hydrationErrors: [] },
          consoleErrors: [],
          hydrationErrors: [],
          slow: "slow:resolved",
          counterAfterClick: "count=1",
          counterAfterRefresh: "count=1",
          renderChanged: true,
        });
      } finally {
        server?.kill("SIGTERM");
        rmSync(packRoot, { force: true, recursive: true });
        rmSync(consumerRoot, { force: true, recursive: true });
      }
    },
    publishedContractTimeoutMs,
  );

  it("runs the Windows pnpm shim through its JavaScript entrypoint", () => {
    const root = mkdtempSync(join(tmpdir(), "croco-meta-vite-pnpm-launcher-"));
    const pnpmHome = join(root, "node_modules", ".bin");
    const pnpmCli = join(root, "node_modules", "pnpm", "bin", "pnpm.cjs");

    try {
      mkdirSync(dirname(pnpmCli), { recursive: true });
      writeFileSync(pnpmCli, "");

      expect(resolveCommandInvocation("pnpm", ["pack"], "win32", pnpmHome)).toEqual({
        args: [pnpmCli, "pack"],
        command: process.execPath,
      });
      expect(resolveCommandInvocation("node", ["script.mjs"], "win32", pnpmHome)).toEqual({
        args: ["script.mjs"],
        command: "node",
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("preserves spawn failures without captured output", () => {
    expect(
      formatCommandFailure("pnpm", ["pack"], {
        error: new Error("spawn failed"),
        status: null,
        stderr: undefined,
        stdout: undefined,
      }),
    ).toContain("Error: spawn failed");
  });

  it(
    "typechecks root server actions separately from optional Redis ISR adapters",
    () => {
      const packRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-pack-"));
      const rootConsumerRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-root-consumer-"));
      const redisConsumerRoot = mkdtempSync(join(tmpdir(), "croco-meta-vite-redis-consumer-"));

      try {
        const tarballs = packPackages(packRoot);
        const packedManifest = JSON.parse(
          run("tar", ["-xOf", tarballs.metaVite, "package/package.json"], rootDir).stdout,
        ) as {
          exports?: Record<string, unknown>;
          peerDependencies?: Record<string, string>;
          peerDependenciesMeta?: Record<string, { optional?: boolean }>;
        };
        const packedDiagnosticsManifest = JSON.parse(
          run("tar", ["-xOf", tarballs.diagnosticsCore, "package/package.json"], rootDir).stdout,
        ) as {
          dependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
        };
        const packedDiagnosticsDeclarations = run(
          "tar",
          ["-xOf", tarballs.diagnosticsCore, "package/dist/index.d.ts"],
          rootDir,
        ).stdout;

        expect(packedManifest.peerDependencies?.zod).toBe("^4.6.6");
        expect(packedManifest.peerDependencies?.ioredis).toBe("5.10.1");
        expect(packedManifest.peerDependencies?.["react-dom"]).toBe("^19.2.6");
        expect(packedManifest.peerDependencies?.["@vitejs/plugin-rsc"]).toBe("^0.5.38");
        expect(packedManifest.peerDependencies?.["react-server-dom-webpack"]).toBe(
          "~19.2.9 || ^19.3.1",
        );
        expect(packedManifest.peerDependencies?.vite).toBe("^6.4.3");
        expect(packedManifest.peerDependenciesMeta?.ioredis?.optional).toBe(true);
        expect(packedManifest.peerDependenciesMeta?.["react-dom"]).toBeUndefined();
        expect(packedManifest.exports?.["."]).toEqual({
          types: {
            import: "./dist/index.d.mts",
            require: "./dist/index.d.ts",
          },
          import: "./dist/index.mjs",
          require: "./dist/index.js",
        });
        expect(packedManifest.exports?.["./isr/adapters"]).toEqual({
          types: {
            import: "./dist/libs/isr/adapters/index.d.mts",
            require: "./dist/libs/isr/adapters/index.d.ts",
          },
          import: "./dist/libs/isr/adapters/index.mjs",
          require: "./dist/libs/isr/adapters/index.js",
        });
        expect(packedManifest.exports?.["./rsc/encoder"]).toEqual({
          types: {
            import: "./dist/libs/rsc/flightEncode.entry.d.mts",
            require: "./dist/libs/rsc/flightEncode.entry.d.ts",
          },
          import: "./dist/libs/rsc/flightEncode.entry.mjs",
          require: "./dist/libs/rsc/flightEncode.entry.js",
        });
        expect(packedManifest.exports?.["./rsc/browser"]).toEqual({
          types: {
            import: "./dist/libs/rsc/flightBrowser.entry.d.mts",
            require: "./dist/libs/rsc/flightBrowser.entry.d.ts",
          },
          import: "./dist/libs/rsc/flightBrowser.entry.mjs",
          require: "./dist/libs/rsc/flightBrowser.entry.js",
        });
        for (const [subpath, file] of [
          ["./rsc/server", "serverEntry"],
          ["./rsc/ssr", "ssrEntry"],
        ] as const) {
          expect(packedManifest.exports?.[subpath]).toEqual({
            types: {
              import: `./dist/libs/rsc/${file}.d.mts`,
              require: `./dist/libs/rsc/${file}.d.ts`,
            },
            import: `./dist/libs/rsc/${file}.mjs`,
            require: `./dist/libs/rsc/${file}.js`,
          });
        }
        expect(packedDiagnosticsManifest.dependencies?.["@croco/health-core"]).toBeUndefined();
        expect(packedDiagnosticsManifest.peerDependencies?.["@croco/health-core"]).toBeUndefined();
        expect(packedDiagnosticsDeclarations).not.toContain("@croco/health-core");

        // Every file the exports map points at has to reach the tarball: a
        // subpath whose entry is missing resolves in the manifest but fails at
        // import time, which the consumers below would report as an unrelated
        // module error.
        const packedArtifacts = new Set(
          run("tar", ["-tf", tarballs.metaVite], rootDir)
            .stdout.split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        );
        const referencedArtifacts = collectReferencedArtifacts(packedManifest.exports ?? {});
        expect(referencedArtifacts.length).toBeGreaterThan(0);
        for (const artifact of referencedArtifacts) {
          expect(packedArtifacts.has(`package${artifact.replace("./", "/")}`)).toBe(true);
        }

        writeConsumerPackageJson(rootConsumerRoot, tarballs);
        installMetaViteConsumer(rootConsumerRoot, tarballs, [
          "@types/node@^22",
          "@types/react@^19",
          "react@19.3.1",
          "react-dom@19.3.1",
          "vite@6.4.3",
          "zod@^4.6.6",
        ]);
        expect(installedPackageVersion(rootConsumerRoot, "vite")).toBe("6.4.3");
        expect(installedVitePostcssVersion(rootConsumerRoot)).toBe(supportedPostcssVersion);
        writeFileSync(
          join(rootConsumerRoot, "index.ts"),
          [
            "import type { MetaViteRouteManifest, ServerActionConfig, LambdaProxyResponse } from '@croco/meta-vite';",
            "import { createLambdaHandler } from '@croco/meta-vite';",
            "export const lambdaResult: Promise<LambdaProxyResponse> = createLambdaHandler(async () => new Response('created', { status: 201 }))({ version: '2.0', rawPath: '/' }, {});",
            "import { createMetaViteRouteManifest, createServerActionSuccess, serializeMetaViteRouteManifest, type ServerActionResult } from '@croco/meta-vite';",
            "",
            "export const action: ServerActionConfig<{ email: string }, { accepted: boolean }> = {",
            "  name: 'signup',",
            "  output: { description: 'Signup response' },",
            "  problems: [{ code: 'auth/signup-closed', status: 422 }],",
            "  handler: async (data) => createServerActionSuccess({ accepted: data.email.length > 0 }),",
            "};",
            "",
            "export const result: ServerActionResult<{ accepted: boolean }> = createServerActionSuccess({ accepted: true });",
            "export const manifest: MetaViteRouteManifest = createMetaViteRouteManifest({",
            "  pages: [{ path: '/', componentRef: 'src/pages/Home.tsx#HomePage', mode: 'ssr' }],",
            "});",
            "export const manifestJson = serializeMetaViteRouteManifest(manifest);",
            "",
          ].join("\n"),
        );
        writeTypeScriptConfig(rootConsumerRoot);
        run("node", [tscPath(), "-p", join(rootConsumerRoot, "tsconfig.json")], rootConsumerRoot);
        run(
          "node",
          [
            "--input-type=module",
            "--eval",
            [
              "import assert from 'node:assert/strict';",
              "import { createRequire } from 'node:module';",
              "import { createElement } from 'react';",
              "import * as esm from '@croco/meta-vite';",
              "const cjs = createRequire(import.meta.url)('@croco/meta-vite');",
              "for (const [outletModule, serverModule] of [[cjs, esm], [esm, cjs]]) {",
              "  const region = outletModule.defineDeferredRegion({ id: 'benefits', loader: async () => ({ points: 20 }) });",
              "  const routes = new serverModule.RouteRegistry();",
              "  routes.register({ path: '/', regions: [region], component: ({ regions }) =>",
              "    createElement(region.Outlet, { reader: regions, fallback: null, children: ({ points }) => createElement('p', null, points + ' points') }),",
              "  });",
              "  const response = await new serverModule.RenderServer(routes.compile()).handle(new Request('https://example.com/'));",
              "  assert.equal(response.status, 200);",
              "  const html = await response.text();",
              "  assert.match(html, /<p>20 points<\\/p>/);",
              "  assert.doesNotMatch(html, /data-region=/);",
              "}",
            ].join("\n"),
          ],
          rootConsumerRoot,
        );

        writeConsumerPackageJson(redisConsumerRoot, tarballs);
        installMetaViteConsumer(redisConsumerRoot, tarballs, [
          "@types/node@^22",
          "@types/react@^19",
          "ioredis@5.10.1",
          "react@19.3.1",
          "vite@6.4.3",
          "zod@^4.6.6",
        ]);
        expect(installedPackageVersion(redisConsumerRoot, "vite")).toBe("6.4.3");
        expect(installedVitePostcssVersion(redisConsumerRoot)).toBe(supportedPostcssVersion);
        writeFileSync(
          join(redisConsumerRoot, "index.ts"),
          [
            "import { RedisCacheStoreAdapter } from '@croco/meta-vite/isr/adapters';",
            "",
            "const redis = {",
            "  del: async () => 0,",
            "  get: async () => null,",
            "  pipeline: () => ({ del: () => undefined, exec: async () => [] }),",
            "  scanStream: () => new EventTarget(),",
            "  set: async () => 'OK',",
            "  setex: async () => 'OK',",
            "} as unknown as ConstructorParameters<typeof RedisCacheStoreAdapter>[0];",
            "",
            "export const adapter = new RedisCacheStoreAdapter(redis);",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(redisConsumerRoot, "runtime.mjs"),
          [
            "import { RedisCacheStoreAdapter } from '@croco/meta-vite/isr/adapters';",
            "",
            "if (typeof RedisCacheStoreAdapter !== 'function') {",
            "  throw new Error('RedisCacheStoreAdapter export is not callable');",
            "}",
            "",
          ].join("\n"),
        );
        writeTypeScriptConfig(redisConsumerRoot);
        run("node", [tscPath(), "-p", join(redisConsumerRoot, "tsconfig.json")], redisConsumerRoot);
        run("node", [join(redisConsumerRoot, "runtime.mjs")], redisConsumerRoot);
      } finally {
        rmSync(packRoot, { force: true, recursive: true });
        rmSync(rootConsumerRoot, { force: true, recursive: true });
        rmSync(redisConsumerRoot, { force: true, recursive: true });
      }
    },
    publishedContractTimeoutMs,
  );
});

function packPackages(packRoot: string): PackageTarballs {
  ensureBuilt();
  run(
    "pnpm",
    ["--filter", "@croco/problems-core", "pack", "--pack-destination", packRoot],
    rootDir,
  );
  run(
    "pnpm",
    ["--filter", "@croco/diagnostics-core", "pack", "--pack-destination", packRoot],
    rootDir,
  );
  run(
    "pnpm",
    ["--filter", "@croco/framework-context", "pack", "--pack-destination", packRoot],
    rootDir,
  );
  run(
    "pnpm",
    ["--filter", "@croco/framework-preset", "pack", "--pack-destination", packRoot],
    rootDir,
  );
  run("pnpm", ["--filter", "@croco/cache-core", "pack", "--pack-destination", packRoot], rootDir);
  run(
    "pnpm",
    ["--filter", "@croco/presentation-preset", "pack", "--pack-destination", packRoot],
    rootDir,
  );
  run("pnpm", ["--filter", "@croco/storage-core", "pack", "--pack-destination", packRoot], rootDir);

  run("pnpm", ["--filter", "@croco/seo-core", "pack", "--pack-destination", packRoot], rootDir);
  for (const name of transportDependencyNames()) {
    run("pnpm", ["--filter", name, "pack", "--pack-destination", packRoot], rootDir);
  }
  run("pnpm", ["--filter", "@croco/meta-vite", "pack", "--pack-destination", packRoot], rootDir);

  return {
    cacheCore: findTarball(packRoot, "croco-cache-core-"),
    seoCore: findTarball(packRoot, "croco-seo-core-"),
    diagnosticsCore: findTarball(packRoot, "croco-diagnostics-core-"),
    frameworkContext: findTarball(packRoot, "croco-framework-context-"),
    frameworkPreset: findTarball(packRoot, "croco-framework-preset-"),
    metaVite: findTarball(packRoot, "croco-meta-vite-"),
    presentationPreset: findTarball(packRoot, "croco-presentation-preset-"),
    problemsCore: findTarball(packRoot, "croco-problems-core-"),
    storageCore: findTarball(packRoot, "croco-storage-core-"),
    transportDependencies: Object.fromEntries(
      transportDependencyNames().map((name) => [
        name,
        findTarball(packRoot, `croco-${name.slice("@croco/".length)}-`),
      ]),
    ),
  };
}

// Flattens an exports map (including its nested `types` conditions) into the
// list of dist paths it references.
function collectReferencedArtifacts(exportsMap: Record<string, unknown>): readonly string[] {
  const artifacts = new Set<string>();

  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.startsWith("./dist/")) {
        artifacts.add(value);
      }
      return;
    }

    if (value && typeof value === "object") {
      for (const nested of Object.values(value)) {
        visit(nested);
      }
    }
  };

  for (const target of Object.values(exportsMap)) {
    visit(target);
  }

  return [...artifacts].sort();
}

function ensureBuilt(): void {
  if (!buildTargets.every(isBuildTargetCurrent)) {
    run("pnpm", ["--filter", "@croco/meta-vite...", "build"], rootDir);
  }

  const missingArtifacts = buildTargets.flatMap((target) =>
    target.artifacts.filter((artifact) => !existsSync(artifact)),
  );

  if (missingArtifacts.length > 0) {
    throw new Error(
      `Missing build artifacts after build:\n${missingArtifacts.map((artifact) => `- ${artifact}`).join("\n")}`,
    );
  }
}

function isBuildTargetCurrent(target: BuildTarget): boolean {
  if (!target.artifacts.every((artifact) => existsSync(artifact))) {
    return false;
  }

  const oldestArtifactMtime = Math.min(
    ...target.artifacts.map((artifact) => statSync(artifact).mtimeMs),
  );
  return newestSourceMtime(target.sourceDir) <= oldestArtifactMtime;
}

function newestSourceMtime(directory: string): number {
  let newest = 0;

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);

    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(entryPath));
      continue;
    }

    if (entry.isFile() && isBuildInput(entry.name)) {
      newest = Math.max(newest, statSync(entryPath).mtimeMs);
    }
  }

  return newest;
}

function isBuildInput(filename: string): boolean {
  return filename.endsWith(".ts") || filename.endsWith(".tsx") || filename.endsWith(".json");
}

function libraryBuildTarget(packageName: string): BuildTarget {
  return {
    packageName: `@croco/${packageName}`,
    sourceDir: join(rootDir, "packages", packageName, "src"),
    artifacts: libraryArtifacts(packageName),
  };
}

function libraryArtifacts(packageName: string): readonly string[] {
  const distDir = join(rootDir, "packages", packageName, "dist");

  return ["index.js", "index.mjs", "index.d.ts", "index.d.mts"].map((filename) =>
    join(distDir, filename),
  );
}

function writeConsumerPackageJson(consumerRoot: string, tarballs: PackageTarballs): void {
  writeFileSync(
    join(consumerRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "croco-meta-vite-consumer",
        private: true,
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
  writePnpmWorkspaceOverrides(consumerRoot, {
    "@croco/cache-core": `file:${tarballs.cacheCore}`,
    "@croco/seo-core": `file:${tarballs.seoCore}`,
    "@croco/diagnostics-core": `file:${tarballs.diagnosticsCore}`,
    "@croco/framework-context": `file:${tarballs.frameworkContext}`,
    "@croco/framework-preset": `file:${tarballs.frameworkPreset}`,
    "@croco/presentation-preset": `file:${tarballs.presentationPreset}`,
    "@croco/problems-core": `file:${tarballs.problemsCore}`,
    "@croco/storage-core": `file:${tarballs.storageCore}`,
    ...Object.fromEntries(
      Object.entries(tarballs.transportDependencies).map(([name, tarball]) => [
        name,
        `file:${tarball}`,
      ]),
    ),
    postcss: supportedPostcssVersion,
  });
}

function installMetaViteConsumer(
  consumerRoot: string,
  tarballs: PackageTarballs,
  dependencies: readonly string[],
): void {
  run(
    "pnpm",
    ["add", "--prod", tarballs.metaVite, ...dependencies, "--ignore-scripts"],
    consumerRoot,
  );
}

function writeTypeScriptConfig(consumerRoot: string): void {
  writeFileSync(
    join(consumerRoot, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          lib: ["ESNext", "DOM", "DOM.Iterable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: false,
          strict: true,
          target: "ES2022",
          types: ["node", "react"],
        },
        include: ["index.ts"],
      },
      null,
      2,
    )}\n`,
  );
}

function installedPackageVersion(consumerRoot: string, packageName: string): string | undefined {
  const manifest = JSON.parse(
    readFileSync(join(consumerRoot, "node_modules", packageName, "package.json"), "utf8"),
  ) as { readonly version?: string };

  return manifest.version;
}

function installedVitePostcssVersion(consumerRoot: string): string | undefined {
  const viteEntry = realpathSync(
    join(consumerRoot, "node_modules", "vite", "dist", "node", "index.js"),
  );
  const postcssManifest = createRequire(viteEntry).resolve("postcss/package.json");
  const manifest = JSON.parse(readFileSync(postcssManifest, "utf8")) as {
    readonly version?: string;
  };
  return manifest.version;
}

function findTarball(directory: string, prefix: string): string {
  const filename = readdirSync(directory).find(
    (entry) => entry.startsWith(prefix) && entry.endsWith(".tgz"),
  );

  if (!filename) {
    throw new Error(`Missing packed tarball with prefix ${prefix}`);
  }

  return join(directory, filename);
}

function tscPath(): string {
  return join(rootDir, "node_modules", "typescript", "bin", "tsc");
}

function writePnpmWorkspaceOverrides(
  consumerRoot: string,
  overrides: Record<string, string>,
): void {
  const lines = [
    "packages:",
    "  - .",
    "overrides:",
    ...Object.entries(overrides).map(
      ([packageName, range]) => `  ${JSON.stringify(packageName)}: ${JSON.stringify(range)}`,
    ),
  ];

  writeFileSync(join(consumerRoot, "pnpm-workspace.yaml"), `${lines.join("\n")}\n`);
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): { readonly stdout: string; readonly stderr: string } {
  const invocation = resolveCommandInvocation(command, args);
  const result = spawnSync(invocation.command, [...invocation.args], {
    cwd,
    ...(env ? { env: { ...process.env, ...env } } : {}),
    encoding: "utf-8",
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";

  if (result.error || result.status !== 0) {
    throw new Error(formatCommandFailure(command, args, result));
  }

  return {
    stdout,
    stderr,
  };
}

function resolveCommandInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  pnpmHome: string | undefined = process.env.PNPM_HOME,
): CommandInvocation {
  if (platform !== "win32" || command !== "pnpm") {
    return { args, command };
  }

  if (!pnpmHome) {
    throw new Error("PNPM_HOME is required to run pnpm from the Windows packed-consumer test");
  }

  const candidates = [
    join(pnpmHome, "pnpm.cjs"),
    join(pnpmHome, "bin", "pnpm.cjs"),
    join(pnpmHome, "node_modules", "pnpm", "bin", "pnpm.cjs"),
    join(pnpmHome, "..", "pnpm", "bin", "pnpm.cjs"),
  ];
  const pnpmCli = candidates.find(existsSync);

  if (!pnpmCli) {
    throw new Error(`Cannot locate the pnpm JavaScript entrypoint from PNPM_HOME=${pnpmHome}`);
  }

  return {
    args: [pnpmCli, ...args],
    command: process.execPath,
  };
}

function formatCommandFailure(
  command: string,
  args: readonly string[],
  result: CommandResult,
): string {
  return [
    `${command} ${args.join(" ")} failed`,
    result.error ? `${result.error.name}: ${result.error.message}` : undefined,
    result.stdout?.trim(),
    result.stderr?.trim(),
  ]
    .filter(Boolean)
    .join("\n");
}

// The new transport subpath must be tested with the current workspace dependency
// closure, including versions that have not yet been released to the registry.
function transportDependencyNames(): readonly string[] {
  const names = new Set<string>();
  function visit(name: string): void {
    if (names.has(name)) return;
    names.add(name);
    const manifest = JSON.parse(
      readFileSync(join(rootDir, "packages", name.slice("@croco/".length), "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@croco/")) visit(dependency);
    }
  }
  visit("@croco/transports-http");
  return [...names].sort();
}

const SERVER_ONLY_TOKEN = "croco-server-only-token-7f3a91";

function readTree(directory: string): string {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

async function startConsumerServer(
  consumerRoot: string,
): Promise<{ readonly process: ChildProcess; readonly origin: string }> {
  // React's production and development Flight formats are not interchangeable,
  // so the server runs with the same NODE_ENV the build used.
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: consumerRoot,
    env: { ...process.env, NODE_ENV: "production", PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const origin = await new Promise<string>((resolveOrigin, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 30_000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = /listening (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        resolveOrigin(match[1]);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${String(code)}: ${output}`));
    });
  });
  return { process: child, origin };
}

// `fetch` refuses to override Host, so the forged header goes out over node:http.
function requestWithHost(origin: string, host: string): Promise<number | undefined> {
  return new Promise((resolveStatus, reject) => {
    httpGet(`${origin}/`, { headers: { host } }, (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode));
    }).on("error", reject);
  });
}

type BrowserPage = {
  on(event: "console", listener: (message: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", listener: (error: Error) => void): void;
  on(event: "request", listener: (request: { url(): string }) => void): void;
  goto(url: string, options?: { waitUntil?: "commit" | "load" }): Promise<unknown>;
  waitForFunction(expression: string): Promise<unknown>;
  textContent(selector: string): Promise<string | null>;
  click(selector: string): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
};

type PlaywrightModule = {
  readonly chromium: {
    launch(): Promise<{ newPage(): Promise<BrowserPage>; close(): Promise<void> }>;
  };
};

// The browser runs the production client bundle, so hydration, the island's
// state and the Flight refresh are checked where they actually happen.
async function exerciseInBrowser(origin: string): Promise<Record<string, unknown>> {
  const requireDocs = createRequire(join(rootDir, "packages", "docs", "package.json"));
  const { chromium } = requireDocs("@playwright/test") as PlaywrightModule;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(message.text());
      }
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    const flightRequests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith(".rsc")) {
        flightRequests.push(request.url());
      }
    });

    // A boundary held open on the server: the island must hydrate and respond
    // before it resolves, from the Flight bytes streamed into the document.
    await page.goto(`${origin}/?hold=1`, { waitUntil: "commit" });
    await page.waitForFunction("window.__hydrated === true");
    await page.click("[data-testid=counter]");
    await page.waitForFunction(
      "document.querySelector('[data-testid=counter]')?.textContent === 'count=1'",
    );
    const whileHeld = {
      counter: await page.textContent("[data-testid=counter]"),
      heldFallback: await page.textContent("[data-testid=held-fallback]"),
      heldContent: await page.evaluate<string | null>(
        "document.querySelector('[data-testid=held]')?.textContent ?? null",
      ),
      flightRequests: flightRequests.length,
    };
    const released = await fetch(`${origin}/release`, { method: "POST" });
    expect(released.status).toBe(204);
    await page.waitForFunction(
      "document.querySelector('[data-testid=held]')?.textContent === 'held:released'",
    );
    const afterRelease = {
      held: await page.textContent("[data-testid=held]"),
      counter: await page.textContent("[data-testid=counter]"),
      // A recovered mismatch while the boundary was held means React re-rendered
      // part of the server HTML instead of hydrating it.
      hydrationErrors: await page.evaluate<string[]>("window.__hydrationErrors ?? []"),
    };

    await page.goto(`${origin}/`);
    await page.waitForFunction("window.__hydrated === true");
    await page.waitForFunction(
      "document.querySelector('[data-testid=slow]')?.textContent === 'slow:resolved'",
    );
    const slow = await page.textContent("[data-testid=slow]");
    await page.click("[data-testid=counter]");
    await page.waitForFunction(
      "document.querySelector('[data-testid=counter]')?.textContent === 'count=1'",
    );
    const counterAfterClick = await page.textContent("[data-testid=counter]");
    const renderBefore = await page.textContent("[data-testid=render]");
    await page.click("[data-testid=refresh]");
    await page.waitForFunction(
      `document.querySelector('[data-testid=render]')?.textContent !== ${JSON.stringify(renderBefore)}`,
    );
    const renderAfter = await page.textContent("[data-testid=render]");

    return {
      whileHeld,
      afterRelease,
      consoleErrors,
      hydrationErrors: await page.evaluate<string[]>("window.__hydrationErrors ?? []"),
      slow,
      counterAfterClick,
      counterAfterRefresh: await page.textContent("[data-testid=counter]"),
      renderChanged: renderAfter !== renderBefore,
    };
  } finally {
    await browser.close();
  }
}
