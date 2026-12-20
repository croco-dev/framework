import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { CORE_COVERAGE_PACKAGE_DIRECTORIES } from "../core-coverage-config.mts";
import { readTestInventory } from "../test-inventory.mts";

type TurboTask = {
  readonly cache?: boolean;
  readonly dependsOn?: readonly string[];
  readonly env?: readonly string[];
  readonly inputs?: readonly string[];
  readonly outputs?: readonly string[];
};

type TurboConfiguration = {
  readonly globalDependencies?: readonly string[];
  readonly globalPassThroughEnv?: readonly string[];
  readonly tasks: Readonly<Record<string, TurboTask>>;
};

const repositoryRoot = resolve(__dirname, "../..");
const turbo = JSON.parse(
  readFileSync(resolve(repositoryRoot, "turbo.json"), "utf-8"),
) as TurboConfiguration;

describe("Turbo task contract", () => {
  it("hashes the worker limit for normal and executable-evidence test tasks", () => {
    for (const owner of ["", "@croco/docs#", "@croco/oxlint-rules#"]) {
      for (const command of ["test", "test:evidence"]) {
        const task = `${owner}${command}`;
        expect(turbo.tasks[task]?.env, task).toContain("VITEST_MAX_WORKERS");
      }
    }
    expect(turbo.globalPassThroughEnv).not.toContain("VITEST_MAX_WORKERS");
  });

  it("keeps test evidence options out of Turbo passthrough arguments", () => {
    expect(turbo.tasks["test:evidence"]).toEqual(turbo.tasks.test);
    for (const owner of ["@croco/docs", "@croco/oxlint-rules"]) {
      expect(turbo.tasks[`${owner}#test:evidence`]).toEqual(turbo.tasks[`${owner}#test`]);
    }
  });

  it("derives evidence scripts from every workspace test without duplicating test selection", () => {
    const expectedScript =
      "pnpm run test --maxWorkers=1 --reporter=json --outputFile=.turbo/croco-test-evidence.json";
    const evidenceWorkspaces = new Set<string>();
    for (const parent of ["packages", "examples"]) {
      for (const directory of readdirSync(resolve(repositoryRoot, parent), {
        withFileTypes: true,
      })) {
        if (!directory.isDirectory()) continue;
        const workspace = `${parent}/${directory.name}`;
        const manifestPath = resolve(repositoryRoot, workspace, "package.json");
        if (!existsSync(manifestPath)) continue;
        const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
          scripts?: Record<string, string>;
        };
        if (manifest.scripts?.test === undefined) {
          expect(manifest.scripts?.["test:evidence"], workspace).toBeUndefined();
          continue;
        }
        expect(manifest.scripts.test, workspace).toMatch(/(?:^|\s)vitest run(?:\s|$)/);
        expect(manifest.scripts["test:evidence"], workspace).toBe(expectedScript);
        evidenceWorkspaces.add(workspace);
      }
    }
    const { inventory, diagnostics } = readTestInventory(
      resolve(repositoryRoot, "test-inventory.json"),
    );
    expect(diagnostics).toEqual([]);
    const fastWorkspaces = new Set(
      inventory.tests
        .filter(({ lane, path }) => lane === "fast" && /^(packages|examples)\//.test(path))
        .map(({ path }) => path.split("/").slice(0, 2).join("/")),
    );
    expect([...evidenceWorkspaces].sort()).toEqual([...fastWorkspaces].sort());
  });

  it("caches coverage for exactly the core coverage packages on the inputs their tests hash", () => {
    const expectedScript =
      "CORE_COVERAGE=true SKIP_ENV_VALIDATION=true vitest run --coverage --maxWorkers=1 --config ../../vitest.config.ts";
    const coverageWorkspaces: string[] = [];
    for (const parent of ["packages", "examples"]) {
      for (const directory of readdirSync(resolve(repositoryRoot, parent), {
        withFileTypes: true,
      })) {
        const manifestPath = resolve(repositoryRoot, parent, directory.name, "package.json");
        if (!directory.isDirectory() || !existsSync(manifestPath)) continue;
        const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
          scripts?: Record<string, string>;
        };
        const script = manifest.scripts?.["test:coverage"];
        if (script === undefined) continue;
        expect(script, `${parent}/${directory.name}`).toBe(expectedScript);
        coverageWorkspaces.push(`${parent}/${directory.name}`);
      }
    }

    expect(coverageWorkspaces.sort()).toEqual(
      CORE_COVERAGE_PACKAGE_DIRECTORIES.map((directory) => `packages/${directory}`).sort(),
    );
    expect(turbo.tasks["test:coverage"]).toEqual({
      ...turbo.tasks.test,
      outputs: ["coverage/coverage-summary.json"],
    });
  });

  it("hashes or reruns core coverage tests that read files outside their package", () => {
    const coverage = turbo.tasks["test:coverage"];
    const override = (extra: { inputs?: string[]; dependsOn?: string[] }) => ({
      ...coverage,
      dependsOn: [...(coverage?.dependsOn ?? []), ...(extra.dependsOn ?? [])],
      inputs: [...(coverage?.inputs ?? []), ...(extra.inputs ?? [])],
    });
    const overrides = Object.fromEntries(
      Object.entries(turbo.tasks).filter(([name]) => name.endsWith("#test:coverage")),
    );

    expect(overrides).toEqual({
      "@croco/openapi-spec#test:coverage": override({
        inputs: ["$TURBO_ROOT$/scripts/fixtures/protocol-codegen/**"],
      }),
      "@croco/rpc-codegen#test:coverage": override({
        inputs: [
          "$TURBO_ROOT$/scripts/fixtures/protocol-codegen/**",
          "$TURBO_ROOT$/test-fixtures/**",
          "$TURBO_ROOT$/packages/openapi-spec/src/tests/fixtures/**",
        ],
        dependsOn: ["@croco/frontend-problems#build"],
      }),
      "@croco/transports-http#test:coverage": override({
        dependsOn: [
          "@croco/openapi-spec#build",
          "@croco/rpc-codegen#build",
          "@croco/protocols-trpc#build",
          "@croco/frontend-problems#build",
          "@croco/preset-node#build",
          "@croco/preset-lambda#build",
        ],
      }),
      "@croco/framework-context#test:coverage": override({
        dependsOn: [
          "@croco/framework-config#build",
          "@croco/framework-logger#build",
          "@croco/health-core#build",
        ],
      }),
      "@croco/tx-drizzle#test:coverage": override({
        dependsOn: [
          "@croco/cohort-drizzle#build",
          "@croco/engagement-drizzle#build",
          "@croco/execution-drizzle#build",
          "@croco/features-drizzle#build",
        ],
        inputs: [
          "$TURBO_ROOT$/packages/cohort-drizzle/src/tests/fixtures/**",
          "$TURBO_ROOT$/packages/execution-drizzle/src/tests/fixtures/**",
        ],
      }),
      // Their tests scan or pack other packages and read root files, which no input list keeps complete.
      "@croco/protocols-core#test:coverage": { ...coverage, cache: false },
      "@croco/cli#test:coverage": { ...coverage, cache: false },
      "create-croco-app#test:coverage": { ...coverage, cache: false },
    });
  });

  it("declares every path and packed package outside the package that a cached core coverage test reaches", () => {
    type Manifest = {
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const manifests = new Map(
      readdirSync(resolve(repositoryRoot, "packages"))
        .filter((directory) =>
          existsSync(resolve(repositoryRoot, "packages", directory, "package.json")),
        )
        .map((directory) => {
          const manifest = JSON.parse(
            readFileSync(resolve(repositoryRoot, "packages", directory, "package.json"), "utf-8"),
          ) as Manifest;
          return [directory, manifest] as const;
        }),
    );
    const byName = new Map([...manifests.values()].map((manifest) => [manifest.name, manifest]));
    const directDependencies = (manifest: Manifest | undefined) =>
      Object.keys({
        ...manifest?.dependencies,
        ...manifest?.devDependencies,
        ...manifest?.peerDependencies,
      });
    const withDependencyClosure = (names: readonly string[]) => {
      const closure = new Set<string>();
      const pending = [...names];
      for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
        if (closure.has(name) || !byName.has(name)) continue;
        closure.add(name);
        pending.push(...directDependencies(byName.get(name)));
      }
      return closure;
    };
    // A dependency's build hash does not cover the files its build inputs exclude, such as test fixtures.
    const buildExclusions = (turbo.tasks.build?.inputs ?? [])
      .filter((input) => input.startsWith("!"))
      .map(
        (input) =>
          new RegExp(
            `^${input
              .slice(1)
              .split(/(\*\*\/|\*\*|\*)/)
              .map((part) =>
                part === "**/"
                  ? "(?:.*/)?"
                  : part === "**"
                    ? ".*"
                    : part === "*"
                      ? "[^/]*"
                      : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
              )
              .join("")}$`,
          ),
      );
    const prefixes = (patterns: readonly string[]) =>
      patterns
        .filter((pattern) => !pattern.startsWith("!"))
        .map((pattern) => pattern.replace(/^\$TURBO_ROOT\$\//, "").replace(/\*.*$/, ""))
        .filter((prefix) => prefix !== "");
    const globalPrefixes = prefixes(turbo.globalDependencies ?? []);
    const testFiles = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && /\.(?:m?ts|tsx)$/.test(entry.name))
        .map((entry) => resolve(entry.parentPath, entry.name))
        .filter((file) => file.includes(`${sep}tests${sep}`) || file.endsWith(".spec.ts"));
    const undeclared: string[] = [];

    for (const directory of CORE_COVERAGE_PACKAGE_DIRECTORIES) {
      const manifest = manifests.get(directory);
      const task = turbo.tasks[`${manifest?.name}#test:coverage`] ?? turbo.tasks["test:coverage"];
      if (manifest === undefined || task?.cache === false) continue;
      const builtSiblings = (task.dependsOn ?? [])
        .filter((dependency) => dependency.endsWith("#build"))
        .map((dependency) => dependency.slice(0, -"#build".length));
      const hashedPackages = withDependencyClosure([manifest.name, ...builtSiblings]);
      const inputPrefixes = [...prefixes(task.inputs ?? []), ...globalPrefixes];

      for (const file of testFiles(resolve(repositoryRoot, "packages", directory, "src"))) {
        const source = readFileSync(file, "utf-8");
        const location = relative(repositoryRoot, file);
        for (const [, specifier = ""] of source.matchAll(/["'`]((?:\.\.\/){3,}[^"'`$]*)/g)) {
          const target = relative(repositoryRoot, resolve(dirname(file), specifier));
          if (target === `packages/${directory}` || target.startsWith(`packages/${directory}/`))
            continue;
          const [top, sibling = "", ...rest] = target.split("/");
          const siblingName = top === "packages" ? manifests.get(sibling)?.name : undefined;
          const pathInSibling = rest.join("/");
          const hashedBySibling =
            siblingName !== undefined &&
            hashedPackages.has(siblingName) &&
            !buildExclusions.some((exclusion) => exclusion.test(pathInSibling));
          const hashedByInput = inputPrefixes.some((prefix) => `${target}/`.startsWith(prefix));
          if (!hashedBySibling && !hashedByInput)
            undeclared.push(`${location} -> ${target || "."}`);
        }
        if (source.includes('"pack"') && source.includes('"--filter"')) {
          for (const [, packed = ""] of source.matchAll(/["'`](@croco\/[a-z0-9-]+)["'`]/g)) {
            if (byName.has(packed) && !hashedPackages.has(packed))
              undeclared.push(`${location} packs ${packed}`);
          }
        }
      }
    }

    expect(undeclared).toEqual([]);
  });

  it("forwards the explicit executable-evidence destination to test reporters", () => {
    expect(turbo.globalPassThroughEnv).toContain("CROCO_TEST_EVIDENCE_DIR");
    expect(turbo.globalPassThroughEnv).toContain("CROCO_TEST_EVIDENCE_RUN_ID");
  });

  it("runs lint without package-topology dependencies and hashes shared lint sources", () => {
    expect(turbo.tasks.lint?.dependsOn).toBeUndefined();
    expect(turbo.tasks.lint?.inputs).toEqual([
      "$TURBO_DEFAULT$",
      "$TURBO_ROOT$/.oxlintrc.json",
      "$TURBO_ROOT$/packages/oxlint-rules/src/**",
    ]);
  });

  it("keeps build and typecheck ordered by package topology", () => {
    expect(turbo.tasks.build?.dependsOn).toEqual(["^build"]);
    expect(turbo.tasks.typecheck?.dependsOn).toEqual(["build", "^build", "^typecheck"]);
  });

  it("caches API documentation models at package boundaries", () => {
    expect(turbo.tasks["docs:api:model"]).toEqual({
      cache: true,
      dependsOn: ["^docs:api:model"],
      inputs: [
        "src/**",
        "!src/tests/**",
        "!src/**/*.spec.*",
        "package.json",
        "$TURBO_ROOT$/packages/docs/api-docs.config.mjs",
        "$TURBO_ROOT$/packages/docs/scripts/generate-package-api-model.mts",
        "$TURBO_ROOT$/packages/docs/scripts/typedoc-merge-normalizer.mjs",
      ],
      outputs: [".turbo/docs-api/model.json"],
    });
  });

  it("prepares package API models before the docs development server starts", () => {
    expect(turbo.tasks["@croco/docs#dev"]).toEqual({
      cache: false,
      dependsOn: ["^docs:api:model"],
      persistent: true,
    });
    expect(turbo.tasks["docs:dev"]?.dependsOn).toEqual(["^docs:api:model"]);
  });

  it("caches formatter-ready drift candidates independently from tracked API Markdown", () => {
    expect(turbo.tasks["docs:api:render"]).toEqual({
      cache: true,
      dependsOn: ["^docs:api:model"],
      env: ["NODE_ENV"],
      inputs: [
        "api-docs.config.mjs",
        "astro.config.mjs",
        "package.json",
        "src/content.config.ts",
        "scripts/build-docs.mts",
        "scripts/prepare-api-models.mjs",
        "scripts/sanitize-typedoc-index.mjs",
        "$TURBO_ROOT$/.oxfmtrc.json",
      ],
      outputs: [".turbo/docs-api/rendered/**"],
    });
  });

  it("renders docs from package models without hashing tracked generated API Markdown", () => {
    expect(turbo.tasks["@croco/docs#build"]).toMatchObject({
      dependsOn: ["^docs:api:model"],
      inputs: ["$TURBO_DEFAULT$", "!src/content/docs/api/**"],
      outputs: ["dist/**"],
    });
    expect(turbo.tasks["@croco/docs#docs:build"]).toEqual({
      cache: true,
      dependsOn: ["^docs:api:model"],
      env: ["NODE_ENV"],
      inputs: ["$TURBO_DEFAULT$", "!src/content/docs/api/**"],
      outputs: ["dist/**"],
    });
  });

  it("keeps package task overrides independent from the removed lint edge", () => {
    expect(turbo.tasks["@croco/docs#test"]?.dependsOn).toEqual(["^build"]);
    expect(turbo.tasks["@croco/docs#test"]?.outputs).toEqual([".turbo/croco-test-evidence.json"]);
    expect(turbo.tasks["@croco/docs#typecheck"]?.dependsOn).toEqual(["^build", "^typecheck"]);
    expect(turbo.tasks["@croco/oxlint-rules#test"]?.dependsOn).toBeUndefined();
    expect(turbo.tasks["@croco/oxlint-rules#test"]?.outputs).toEqual([
      ".turbo/croco-test-evidence.json",
    ]);
  });
});

describe("Turbo compiler configuration cache inputs", () => {
  it("invalidates build and typecheck for inherited and local configs while reusing identical inputs and the strict contract baseline", () => {
    const root = mkdtempSync(resolve(tmpdir(), "croco-tsconfig-cache-"));
    const write = (path: string, value: unknown) =>
      writeFileSync(resolve(root, path), JSON.stringify(value));
    try {
      mkdirSync(resolve(root, "packages/app"), { recursive: true });
      cpSync(resolve(repositoryRoot, "tsconfig"), resolve(root, "tsconfig"), { recursive: true });
      cpSync(resolve(repositoryRoot, "turbo.json"), resolve(root, "turbo.json"));
      write("package.json", {
        name: "compiler-cache-fixture",
        private: true,
        packageManager: "pnpm@10.15.0",
      });
      writeFileSync(resolve(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
      writeFileSync(
        resolve(root, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/app: {}\n",
      );
      writeFileSync(resolve(root, ".gitignore"), ".turbo\n**/dist\nexecutions.log\n");
      write("packages/app/package.json", {
        name: "@fixture/app",
        private: true,
        scripts: { build: "node runner.mjs build", typecheck: "node runner.mjs typecheck" },
      });
      write("packages/app/tsconfig.json", { extends: "../../tsconfig/tsconfig.node.json" });
      writeFileSync(
        resolve(root, "packages/app/runner.mjs"),
        "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';\n" +
          "appendFileSync('../../executions.log', process.argv[2] + '\\n');\n" +
          "mkdirSync('dist', { recursive: true }); writeFileSync('dist/result.txt', 'built');\n",
      );
      const isolatedEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
      );
      execFileSync("git", ["init", "--quiet"], { cwd: root, env: isolatedEnv });
      execFileSync("git", ["add", "."], { cwd: root, env: isolatedEnv });
      const run = () => {
        const previous = new Set(
          existsSync(resolve(root, ".turbo/runs")) ? readdirSync(resolve(root, ".turbo/runs")) : [],
        );
        execFileSync(
          resolve(repositoryRoot, "node_modules/.bin/turbo"),
          [
            "run",
            "build",
            "typecheck",
            "--filter=@fixture/app",
            "--cache=local:rw",
            "--cache-dir=.turbo/cache",
            "--summarize",
            "--no-daemon",
          ],
          {
            cwd: root,
            encoding: "utf8",
            timeout: 60_000,
            stdio: "pipe",
            env: { ...isolatedEnv, TURBO_TELEMETRY_DISABLED: "1" },
          },
        );
        const runs = readdirSync(resolve(root, ".turbo/runs")).filter(
          (file) => !previous.has(file),
        );
        expect(runs).toHaveLength(1);
        return JSON.parse(readFileSync(resolve(root, ".turbo/runs", runs[0]), "utf8")) as {
          tasks: { taskId: string; hash: string; cache: { status: string } }[];
        };
      };
      const executions = () => readFileSync(resolve(root, "executions.log"), "utf8");
      const baseline = run();
      expect(baseline.tasks.map((task) => task.taskId).sort()).toEqual([
        "@fixture/app#build",
        "@fixture/app#typecheck",
      ]);
      expect(baseline.tasks.map((task) => task.cache.status)).toEqual(["MISS", "MISS"]);
      const coldExecutions = executions();
      expect(coldExecutions.trim().split("\n").sort()).toEqual(["build", "typecheck"]);
      const reused = run();
      expect(reused.tasks.map((task) => task.hash)).toEqual(
        baseline.tasks.map((task) => task.hash),
      );
      expect(reused.tasks.map((task) => task.cache.status)).toEqual(["HIT", "HIT"]);
      expect(executions()).toBe(coldExecutions);
      for (const [path, option, value] of [
        ["tsconfig/tsconfig.base.json", "strict", false],
        ["tsconfig/tsconfig.node.json", "target", "es2022"],
        ["packages/app/tsconfig.json", "experimentalDecorators", false],
      ] as const) {
        const original = readFileSync(resolve(root, path), "utf8");
        const config = JSON.parse(original);
        config.compilerOptions = { ...config.compilerOptions, [option]: value };
        write(path, config);
        const before = executions();
        const changed = run();
        for (const task of changed.tasks) {
          expect(task.hash, `${path}: ${task.taskId}`).not.toBe(
            baseline.tasks.find((old) => old.taskId === task.taskId)?.hash,
          );
          expect(task.cache.status, `${path}: ${task.taskId}`).toBe("MISS");
        }
        expect(executions().slice(before.length).trim().split("\n").sort(), path).toEqual([
          "build",
          "typecheck",
        ]);
        const after = executions();
        expect(
          run().tasks.map((task) => task.cache.status),
          path,
        ).toEqual(["HIT", "HIT"]);
        expect(executions(), path).toBe(after);
        writeFileSync(resolve(root, path), original);
      }
      const beforeBaselineChange = executions();
      write("tsconfig/contract-strict.baseline.json", { regenerated: true });
      const afterBaselineChange = run();
      expect(afterBaselineChange.tasks.map((task) => task.hash)).toEqual(
        baseline.tasks.map((task) => task.hash),
      );
      expect(afterBaselineChange.tasks.map((task) => task.cache.status)).toEqual(["HIT", "HIT"]);
      expect(executions()).toBe(beforeBaselineChange);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("Turbo shared test cache inputs", () => {
  it("reruns normal and evidence tests for shared inputs without rebuilding, including task overrides", () => {
    const root = mkdtempSync(resolve(tmpdir(), "croco-test-input-cache-"));
    const packages = [
      ["app", "@fixture/app"],
      ["dependency", "@fixture/dependency"],
      ["docs", "@croco/docs"],
      ["oxlint-rules", "@croco/oxlint-rules"],
      ["referral-core", "@croco/referral-core"],
      ["promotions-core", "@croco/promotions-core"],
    ] as const;
    const sharedInputs = [
      "vitest.config.ts",
      "scripts/core-coverage-config.mts",
      "test-support/authGuardConformance.ts",
      "test-support/atomicStoreConformance.ts",
    ];
    const write = (path: string, contents: string) => {
      mkdirSync(resolve(root, path, ".."), { recursive: true });
      writeFileSync(resolve(root, path), contents);
    };
    const isolatedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    try {
      cpSync(resolve(repositoryRoot, "turbo.json"), resolve(root, "turbo.json"));
      write(
        "package.json",
        JSON.stringify({
          name: "test-input-cache-fixture",
          private: true,
          packageManager: "pnpm@10.15.0",
        }),
      );
      write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
      write(
        "pnpm-lock.yaml",
        "lockfileVersion: '9.0'\nimporters:\n  .: {}\n" +
          packages.map(([directory]) => `  packages/${directory}: {}\n`).join(""),
      );
      write(".gitignore", ".turbo\n**/.turbo\n**/dist\nexecutions.log\n");
      for (const path of sharedInputs) write(path, `// baseline ${path}\n`);
      for (const [directory, name] of packages) {
        write(
          `packages/${directory}/package.json`,
          JSON.stringify({
            name,
            private: true,
            scripts: {
              build: "node runner.mjs build",
              test: "node runner.mjs test",
              "test:evidence": "node runner.mjs test:evidence",
            },
          }),
        );
        const override = resolve(repositoryRoot, "packages", directory, "turbo.json");
        if (existsSync(override))
          cpSync(override, resolve(root, "packages", directory, "turbo.json"));
        write(`packages/${directory}/src/index.ts`, "export const value = 1;\n");
        write(
          `packages/${directory}/runner.mjs`,
          "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';\n" +
            "const task = process.argv[2];\n" +
            "appendFileSync('../../executions.log', " +
            JSON.stringify(name) +
            " + '#' + task + '\\n');\n" +
            "if (task === 'build') { mkdirSync('dist', { recursive: true }); writeFileSync('dist/result.txt', 'built'); }\n" +
            "else { mkdirSync('.turbo', { recursive: true }); writeFileSync('.turbo/croco-test-evidence.json', JSON.stringify(" +
            JSON.stringify(sharedInputs) +
            ".map(path => readFileSync('../../' + path, 'utf8')))); }\n",
        );
      }
      execFileSync("git", ["init", "--quiet"], { cwd: root, env: isolatedEnv });
      execFileSync("git", ["add", "."], { cwd: root, env: isolatedEnv });
      const run = () => {
        const previous = new Set(
          existsSync(resolve(root, ".turbo/runs")) ? readdirSync(resolve(root, ".turbo/runs")) : [],
        );
        execFileSync(
          resolve(repositoryRoot, "node_modules/.bin/turbo"),
          [
            "run",
            "build",
            "test",
            "test:evidence",
            "--cache=local:rw",
            "--cache-dir=.turbo/cache",
            "--summarize",
            "--no-daemon",
          ],
          {
            cwd: root,
            env: { ...isolatedEnv, TURBO_TELEMETRY_DISABLED: "1" },
            encoding: "utf8",
            stdio: "pipe",
            timeout: 60_000,
          },
        );
        const summary = readdirSync(resolve(root, ".turbo/runs")).find(
          (file) => !previous.has(file),
        );
        expect(summary).toBeDefined();
        return JSON.parse(readFileSync(resolve(root, ".turbo/runs", summary ?? ""), "utf8")) as {
          tasks: { taskId: string; hash: string; cache: { status: string } }[];
        };
      };
      const executions = () => readFileSync(resolve(root, "executions.log"), "utf8");
      const baseline = run();
      expect(baseline.tasks.map((task) => task.taskId).sort()).toEqual(
        packages
          .flatMap(([, name]) =>
            ["build", "test", "test:evidence"].map((task) => `${name}#${task}`),
          )
          .sort(),
      );
      expect(baseline.tasks.every((task) => task.cache.status === "MISS")).toBe(true);
      const coldExecutions = executions();
      const warm = run();
      expect(warm.tasks.map((task) => task.hash)).toEqual(baseline.tasks.map((task) => task.hash));
      expect(warm.tasks.every((task) => task.cache.status === "HIT")).toBe(true);
      expect(executions()).toBe(coldExecutions);
      for (const path of sharedInputs) {
        const original = readFileSync(resolve(root, path), "utf8");
        write(path, original + "// changed shared assertion or configuration\n");
        const before = executions();
        const changed = run();
        for (const task of changed.tasks) {
          const old = baseline.tasks.find((candidate) => candidate.taskId === task.taskId);
          if (task.taskId.endsWith("#build")) {
            expect(task.hash, `${path}: ${task.taskId}`).toBe(old?.hash);
            expect(task.cache.status, `${path}: ${task.taskId}`).toBe("HIT");
          } else {
            expect(task.hash, `${path}: ${task.taskId}`).not.toBe(old?.hash);
            expect(task.cache.status, `${path}: ${task.taskId}`).toBe("MISS");
          }
        }
        expect(executions().slice(before.length).trim().split("\n").sort(), path).toEqual(
          packages.flatMap(([, name]) => [`${name}#test`, `${name}#test:evidence`]).sort(),
        );
        for (const [directory] of packages) {
          expect(
            JSON.parse(
              readFileSync(
                resolve(root, "packages", directory, ".turbo/croco-test-evidence.json"),
                "utf8",
              ),
            ),
            directory,
          ).toContain(original + "// changed shared assertion or configuration\n");
        }
        const after = executions();
        expect(
          run().tasks.every((task) => task.cache.status === "HIT"),
          path,
        ).toBe(true);
        expect(executions()).toBe(after);
        write(path, original);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
