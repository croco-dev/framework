import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { GOAL_SPECS } from "../../packages/create-croco-app/src/goals.ts";
import { SUPPORTED_CREATE_CROCO_APP_CHOICES } from "../../packages/create-croco-app/src/supported-options.ts";
import {
  assertGeneratedBrowserWorkflowLeastPrivilege,
  assertGeneratedVerificationValidationsAreReadOnly,
  collectDisallowedGeneratedDotenvFiles,
  markWorkspacePackageClosureBuilt,
  materializeGeneratedTestEvidence,
  assertGeneratedPresentationProfileMatchesCatalog,
  createSaasMonetizationCanarySource,
  finalizeSmokeCaseTiming,
  findCasesWithFailedProofSource,
  fingerprintGeneratedProject,
  getGeneratedGoalSmokeCaseInputs,
  getGeneratedSmokeDependencyCaseInputs,
  getGeneratedSmokeProofReuseInputs,
  hasCompleteTapTestEvidence,
  isActiveDotenvAssignment,
  isDotenvFileName,
  LOCAL_PACKAGE_PREPARATION_STEP_LABEL,
  measureSmokeDurationMs,
  prepareGeneratedUnitEvidenceCapture,
  prepareGeneratedSmokeDependencyOverrides,
  provesSmokeValidation,
  readCommandOutputSegment,
  readGeneratedContractScripts,
  readGeneratedSmokeAllowlistMetadata,
  readsPreparedManifests,
  reconcileGeneratedTestPaths,
  requiresCommandShell,
  resolveSmokeProofReuse,
  RESOLVED_PLAYWRIGHT_BROWSERS_PATH,
  resolveTapSelectedGeneratedPaths,
  selectCompletedGeneratedTestEntries,
  turboBuildArguments,
  turboConcurrencyArguments,
} from "../create-croco-app-generated-smoke.mts";
import {
  fileDigest,
  inventoryDigest,
  parseMaterializationEvidence,
  validateGeneratedMaterialization,
} from "../test-inventory.mts";
import type { TestInventory, TestInventoryEntry } from "../test-inventory.mts";
import { readCompletedPlaywrightPaths, readCompletedVitestPaths } from "../test-lane-runner.mts";
import { PUBLISH_REQUIRED_GENERATED_SMOKE_CASES } from "../verification-manifest.mts";
import {
  collectInfrastructureProfileEvidence,
  createInfrastructureProfileReport,
} from "../create-croco-app-generated-smoke-infrastructure.mts";
import { INFRASTRUCTURE_PROFILE_SCENARIOS } from "../create-croco-app-generated-smoke-infrastructure-scenarios.mts";
import {
  classifySmokeCommandFailure,
  classifySmokeFailure,
  collectSmokeFailureArtifactFiles,
  copyGeneratedSmokeArtifacts,
  createSmokeRecoverySummary,
  extractSmokeCommandDiagnosticCodes,
  renderGeneratedSmokeArtifacts,
  shouldIncludeSmokeFailureArtifact,
  shouldSkipSmokeArtifactDirectory,
} from "../create-croco-app-generated-smoke-report.mts";
import {
  assertGeneratedSmokeJourneyReport,
  createGeneratedSmokeJourneyReport,
  GENERATED_SMOKE_JOURNEY_DEFINITIONS,
  isCanonicalGeneratedSmokeJourneySelection,
  renderGeneratedSmokeJourneyReport,
  writeCanonicalGeneratedSmokeJourneyBundle,
  writeGeneratedSmokeJourneyBundle,
  type GeneratedSmokeJourneySourceReport,
} from "../create-croco-app-generated-smoke-journey-report.mts";
import {
  assertGeneratedSmokeMatrixContract,
  createGeneratedSmokeMatrixAggregateReport,
  createGeneratedSmokeMatrixTierReport,
  GENERATED_SMOKE_MATRIX_CASES,
  isGeneratedSmokeMatrixTierReport,
  renderGeneratedSmokeMatrixReport,
  selectGeneratedSmokeMatrixCases,
  type SmokeMatrixCaseDefinition,
} from "../create-croco-app-generated-smoke-matrix.mts";
import {
  assertGeneratedTemplateLintContracts,
  createWorkspacePackageIndex,
  resolveLocalCrocoPackagesForGeneratedProject,
  rewriteExternalCrocoRanges,
  writePnpmWorkspaceOverrides,
} from "../create-croco-app-generated-smoke-support.mts";

describe("generated infrastructure fixture evidence", () => {
  const lambda = INFRASTRUCTURE_PROFILE_SCENARIOS.find(({ id }) => id === "lambda-api");
  if (!lambda) throw new Error("Missing Lambda scenario");
  const checks = [
    { label: "Lambda SAM schema", command: "sam validate --lint", status: "passed" },
    { label: "Lambda profile drift", command: "pnpm lambda:check", status: "passed" },
    { label: "Packaged Lambda Host invocation", command: "pnpm lambda:smoke", status: "passed" },
  ];

  it.each(["unsupported", "missing-credential", "not-run", "expected-failure"])(
    "does not credit %s as host execution",
    (status) => {
      const execution =
        status === "expected-failure"
          ? { ...checks[2], expectFailure: true }
          : { ...checks[2], status };
      expect(() =>
        collectInfrastructureProfileEvidence(lambda, ".", [...checks.slice(0, 2), execution]),
      ).toThrow(/INFRA_PROFILE_EXECUTION_REQUIRED: lambda-api.*Packaged Lambda Host invocation/);
    },
  );

  it("rejects Kubernetes Service selectors that do not select the Docker-tested pods", () => {
    const directory = mkdtempSync(join(tmpdir(), "croco-kubernetes-routing-"));
    try {
      mkdirSync(join(directory, "kubernetes"));
      const path = join(
        import.meta.dirname,
        "../../packages/create-croco-app/templates/addons/kubernetes/kubernetes/resources.yaml.hbs",
      );
      const original = readFileSync(path, "utf8");
      const manifest = original.replace(
        /(kind: Service[\s\S]*?app\.kubernetes\.io\/name: )croco-api/,
        "$1wrong-api",
      );
      if (manifest === original)
        throw new Error("The generated Service fixture could not be mutated");
      writeFileSync(join(directory, "kubernetes/resources.yaml"), manifest);
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          join(import.meta.dirname, "../create-croco-app-generated-smoke-kubernetes.mts"),
          "schema",
        ],
        {
          cwd: directory,
          encoding: "utf8",
          env: { ...process.env, PATH: directory },
          timeout: 5000,
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Kubernetes Service selector must match the Deployment pod template labels",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("binds the actual package and runtime to its receipt and rejects uncovered or swapped claims", () => {
    const directory = mkdtempSync(join(tmpdir(), "croco-infrastructure-receipt-"));
    const sample = (path: string, value: unknown): void => {
      const file = join(directory, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    };
    const runtime = {
      version: "croco.runtime-capability.manifest.v1",
      platform: "lambda",
      diagnostics: [],
      composition: {
        host: { platform: "lambda", packageName: "@croco/preset-lambda" },
        buildTarget: { name: "lambda-function" },
        transports: [{ protocol: "http", packageName: "@croco/transports-http" }],
      },
    };
    const events = {
      Api: {
        Type: "HttpApi",
        Properties: { PayloadFormatVersion: "2.0", Method: "ANY", Path: "/{proxy+}" },
      },
    };
    const template = (events: unknown) => ({
      Resources: {
        ApiFunction: {
          Properties: {
            Handler: "dist/lambda.handler",
            CodeUri: "../dist/lambda-package/",
            Events: events,
          },
        },
      },
    });
    try {
      sample("croco-runtime-capability.manifest.json", runtime);
      sample("croco-infrastructure-profile.manifest.json", {
        schemaVersion: "croco.infrastructure-profile/v1",
        profile: "lambda-api",
        runtimeCapabilityManifest: "croco-runtime-capability.manifest.json",
        capabilities: {
          http: "configured",
          telemetry: "configured-opt-in",
          persistence: "process-local",
          auth: "gateway-iam",
          queue: "unsupported",
          scheduler: "unsupported",
          deadLetterQueue: "not-applicable-synchronous-http",
        },
      });
      sample("lambda/template.json", template(events));
      sample("dist/lambda-package/package.json", { main: "./dist/lambda.js" });
      sample("dist/lambda-package/dist/lambda.js", "fixture bytes");
      const proof = collectInfrastructureProfileEvidence(lambda, directory, checks);
      expect(proof).toMatchObject({
        id: "lambda-api",
        status: "passed",
        configuration: ["lambda/template.json"],
        packageManifest: "dist/lambda-package/package.json",
        runtimeClaim: { platform: "lambda" },
      });
      const single = createInfrastructureProfileReport(new Set(["lambda-api"]), [
        { name: "lambda-api", status: "passed", infrastructureEvidence: proof },
      ]);
      expect(single).toMatchObject({
        status: "passed",
        kind: "local-fixture",
        live: "not-run",
        certification: "not-certified",
      });
      expect(single.scenarios).toEqual([
        { id: "kubernetes-node-api", profile: "kubernetes", status: "not-run" },
        expect.objectContaining({
          id: "lambda-api",
          status: "passed",
          coverage: [
            { capability: "http", providers: ["@croco/preset-lambda", "@croco/transports-http"] },
          ],
        }),
        { id: "saas-cloudflare-profile", profile: "cloudflare", status: "not-run" },
      ]);
      const swapped = createInfrastructureProfileReport(new Set(["kubernetes-node-api"]), [
        { name: "kubernetes-node-api", status: "passed", infrastructureEvidence: proof },
      ]);
      expect(swapped.status).toBe("failed");

      sample(
        "lambda/template.json",
        template({
          Api: { ...events.Api, Properties: { ...events.Api.Properties, Method: "GET" } },
        }),
      );
      expect(collectInfrastructureProfileEvidence(lambda, directory, checks).status).toBe("passed");
      for (const properties of [{ Method: "POST" }, { Path: "/users/{proxy+}" }]) {
        sample(
          "lambda/template.json",
          template({
            Api: { ...events.Api, Properties: { ...events.Api.Properties, ...properties } },
          }),
        );
        expect(() => collectInfrastructureProfileEvidence(lambda, directory, checks)).toThrow(
          /SAM route must handle GET \/users and GET \/users\/missing/,
        );
      }
      sample("lambda/template.json", template({ ...events, Messages: { Type: "SQS" } }));
      expect(() => collectInfrastructureProfileEvidence(lambda, directory, checks)).toThrow(
        /INFRA_PROFILE_COVERAGE_REQUIRED: lambda-api/,
      );
      sample("lambda/template.json", template(events));
      sample("croco-runtime-capability.manifest.json", {
        ...runtime,
        composition: {
          ...runtime.composition,
          host: { platform: "lambda", packageName: "@croco/preset-node" },
        },
      });
      expect(() => collectInfrastructureProfileEvidence(lambda, directory, checks)).toThrow(
        /INFRA_PROFILE_RUNTIME_DRIFT: lambda-api/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("generated environment template validation", () => {
  it("recognizes dotenv files while excluding unrelated dot-prefixed names", () => {
    expect(
      [".env", ".env.local", ".env.development", ".env.test.local"].map(isDotenvFileName),
    ).toEqual([true, true, true, true]);
    expect([".environment", ".envrc", "env.local"].map(isDotenvFileName)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("recognizes active dotenv assignments with supported whitespace and export syntax", () => {
    expect(
      ["NAME=value", " NAME = value", "export NAME=value", "\texport\tNAME = value"].map(
        isActiveDotenvAssignment,
      ),
    ).toEqual([true, true, true, true]);
    expect(
      ["# NAME=value", "  # export NAME=value", "NAME", "export NAME"].map(
        isActiveDotenvAssignment,
      ),
    ).toEqual([false, false, false, false]);
  });

  it("finds nested dotenv files while ignoring examples, dependencies, and unrelated names", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "croco-generated-env-test-"));

    try {
      writeFile(join(projectDir, ".env.example"), "# ROOT=value\n");
      writeFile(join(projectDir, "apps/api/.env.local"), "TOKEN=value\n");
      writeFile(join(projectDir, "apps/web/.env.development.local"), "URL=value\n");
      writeFile(join(projectDir, "apps/web/.environment"), "ignored\n");
      writeFile(join(projectDir, "node_modules/example/.env"), "IGNORED=value\n");

      expect(collectDisallowedGeneratedDotenvFiles(projectDir)).toEqual([
        "apps/api/.env.local",
        "apps/web/.env.development.local",
      ]);
    } finally {
      rmSync(projectDir, { force: true, recursive: true });
    }
  });
});

const tempRoots: string[] = [];
const journeySourceCaseNames = [
  "production-app-starter",
  "graphql-lambda-api",
  "rest-spa-contracts",
] as const;

function generatedUnitInventoryEntry(generatedPath: string): TestInventoryEntry {
  const sourcePath = `packages/create-croco-app/templates/test/${generatedPath}`;
  return {
    path: sourcePath,
    lane: "generated-app",
    qualifiers: [],
    owner: "@croco/create-croco-app",
    generated: {
      sourcePath,
      generatedPath,
      commandId: "create-croco-app",
    },
  };
}

describe("generated test execution evidence", () => {
  const entries: readonly TestInventoryEntry[] = [
    {
      path: "packages/create-croco-app/templates/example/src/tests/unit.spec.ts",
      lane: "generated-app",
      qualifiers: [],
      owner: "@croco/create-croco-app",
      generated: {
        sourcePath: "packages/create-croco-app/templates/example/src/tests/unit.spec.ts",
        generatedPath: "src/tests/unit.spec.ts",
        commandId: "create-croco-app",
      },
    },
    {
      path: "packages/create-croco-app/templates/example/tests/journeys/user.spec.ts",
      lane: "generated-app",
      qualifiers: [],
      owner: "@croco/create-croco-app",
      generated: {
        sourcePath: "packages/create-croco-app/templates/example/tests/journeys/user.spec.ts",
        generatedPath: "tests/journeys/user.spec.ts",
        commandId: "create-croco-app",
      },
    },
  ];
  const utilsEnvInventory = [
    generatedUnitInventoryEntry("libs/shared/utils-env/src/tests/createEnv.spec.ts"),
  ];

  it("does not treat generated files as executed before their exact test stages pass", () => {
    const projectDir = createTempRoot();
    writeFile(join(projectDir, "src/tests/unit.spec.ts"), "test source");
    writeFile(join(projectDir, "tests/journeys/user.spec.ts"), "journey source");

    expect(selectCompletedGeneratedTestEntries(projectDir, entries, new Set())).toEqual([]);
    expect(
      selectCompletedGeneratedTestEntries(
        projectDir,
        entries,
        new Set(["src/tests/unit.spec.ts"]),
      ).map(({ path }) => path),
    ).toEqual([entries[0].path]);
    expect(
      selectCompletedGeneratedTestEntries(
        projectDir,
        entries,
        new Set(["src/tests/unit.spec.ts", "tests/journeys/user.spec.ts"]),
      ).map(({ path }) => path),
    ).toEqual(entries.map(({ path }) => path));
  });

  it("rejects skipped and partial TAP output from generated exact tests", () => {
    expect(
      hasCompleteTapTestEvidence(
        "TAP version 13\n# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0\n",
      ),
    ).toBe(true);
    expect(
      hasCompleteTapTestEvidence(
        "TAP version 13\n# tests 2\n# pass 1\n# fail 0\n# skipped 1\n# todo 0\n",
      ),
    ).toBe(false);
    expect(
      hasCompleteTapTestEvidence(
        "TAP version 13\n# tests 2\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n",
      ),
    ).toBe(false);
  });

  it("rejects partially or entirely skipped generated files", () => {
    const projectDir = createTempRoot();
    const vitestReport = join(projectDir, "vitest.json");
    const playwrightReport = join(projectDir, "playwright.json");
    writeFile(
      vitestReport,
      JSON.stringify({
        testResults: [
          {
            name: join(projectDir, "src/tests/passed.spec.ts"),
            status: "passed",
            assertionResults: [{ status: "passed" }],
          },
          {
            name: join(projectDir, "src/tests/partial.spec.ts"),
            status: "passed",
            assertionResults: [{ status: "passed" }, { status: "skipped" }],
          },
        ],
      }),
    );
    writeFile(
      playwrightReport,
      JSON.stringify({
        suites: [
          {
            specs: [
              {
                file: "tests/journeys/passed.spec.ts",
                tests: [{ results: [{ status: "passed" }] }],
              },
              {
                file: "tests/journeys/skipped.spec.ts",
                tests: [{ results: [{ status: "skipped" }] }],
              },
            ],
          },
        ],
      }),
    );

    expect(readCompletedVitestPaths(vitestReport, projectDir)).toEqual([
      "src/tests/passed.spec.ts",
    ]);
    expect(readCompletedPlaywrightPaths(playwrightReport, projectDir)).toEqual([
      "tests/journeys/passed.spec.ts",
    ]);
  });

  it("reconciles Playwright basenames only when they identify one expected journey", () => {
    expect(
      reconcileGeneratedTestPaths(
        ["create-user.spec.ts", "problem-rendering.spec.ts"],
        ["tests/journeys/create-user.spec.ts", "tests/journeys/problem-rendering.spec.ts"],
      ),
    ).toEqual(["tests/journeys/create-user.spec.ts", "tests/journeys/problem-rendering.spec.ts"]);
    expect(
      reconcileGeneratedTestPaths(
        ["duplicate.spec.ts"],
        [
          "apps/admin/tests/journeys/duplicate.spec.ts",
          "apps/console/tests/journeys/duplicate.spec.ts",
        ],
      ),
    ).toEqual([]);
  });

  it("captures evidence inside each existing generated test stage without adding test commands", () => {
    const source = readFileSync(
      join(import.meta.dirname, "../create-croco-app-generated-smoke.mts"),
      "utf8",
    );

    expect(source).not.toContain("runExactGeneratedTest");
    expect(source).not.toContain('"--force"');
    expect(source).toContain('"create-croco-app", "dist", "bin.js"');
    expect(source).not.toContain('"create-croco-app", "dist", "index.js"');
    expect(source.match(/runValidation\(projectDir, smokeCase, validation/g)).toHaveLength(1);
    expect(source).toContain('validation.label === "test"');
    expect(source).toContain('validation.label === "browser journeys"');
    expect(source).toMatch(/try \{\n\s+unitCapture =/);
  });

  it("instruments the existing generated package test script and restores it", () => {
    const projectDir = createTempRoot();
    const packageDir = join(projectDir, "libs/shared/utils-env");
    const manifestPath = join(packageDir, "package.json");
    const turboConfigPath = join(projectDir, "turbo.json");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      scripts: { test: "turbo test" },
    });
    writeGeneratedPackage(projectDir, "turbo.json", {
      tasks: { test: { dependsOn: ["build"] } },
    });
    writeFile(join(projectDir, "libs/shared/utils-env/src/tests/createEnv.spec.ts"), "test source");
    writeGeneratedPackage(projectDir, "libs/shared/utils-env/package.json", {
      name: "@smoke/utils-env",
      scripts: { test: "tsx --test src/tests/**/*.spec.ts" },
    });
    const original = readFileSync(manifestPath, "utf8");
    const originalTurboConfig = readFileSync(turboConfigPath, "utf8");

    const capture = prepareGeneratedUnitEvidenceCapture(projectDir, utilsEnvInventory);
    expect(capture.reports).toHaveLength(1);
    expect(capture.reports[0]).toMatchObject({
      kind: "tap",
      path: join(packageDir, ".croco-generated-test-evidence.json"),
      packageDir,
      selectedGeneratedPaths: ["libs/shared/utils-env/src/tests/createEnv.spec.ts"],
    });
    expect(readFileSync(manifestPath, "utf8")).toContain(
      "tsx --test --test-reporter=tap --test-reporter-destination=.croco-generated-test-evidence.json src/tests/**/*.spec.ts",
    );
    expect(readGeneratedPackage(projectDir, "turbo.json")).toMatchObject({
      tasks: { test: { outputs: [".croco-generated-test-evidence.json"] } },
    });
    capture.restore();

    expect(readFileSync(manifestPath, "utf8")).toBe(original);
    expect(readFileSync(turboConfigPath, "utf8")).toBe(originalTurboConfig);
    expect(existsSync(join(packageDir, ".croco-generated-test-evidence.json"))).toBe(false);
  });

  it("captures only the package whose test command is selected", () => {
    const projectDir = createTempRoot();
    const entries = ["api-server", "console-web"].map((name): TestInventoryEntry => {
      const generatedPath = `apps/${name}/src/tests/Subject.spec.ts`;
      writeFile(join(projectDir, generatedPath), `${name} test source`);
      writeGeneratedPackage(projectDir, `apps/${name}/package.json`, {
        name: `@smoke/${name}`,
        scripts: { test: "vitest run" },
      });
      return {
        path: `templates/${generatedPath}`,
        lane: "generated-app",
        qualifiers: [],
        owner: "create-croco-app",
        generated: {
          sourcePath: `templates/${generatedPath}`,
          generatedPath,
          commandId: "create-croco-app",
        },
      };
    });
    const webManifest = join(projectDir, "apps/console-web/package.json");
    const originalWeb = readFileSync(webManifest, "utf8");
    const capture = prepareGeneratedUnitEvidenceCapture(projectDir, entries, [
      "apps",
      "api-server",
    ]);
    try {
      expect(capture.reports.flatMap(({ generatedPaths }) => generatedPaths)).toEqual([
        "apps/api-server/src/tests/Subject.spec.ts",
      ]);
      expect(readFileSync(webManifest, "utf8")).toBe(originalWeb);
    } finally {
      capture.restore();
    }
  });

  it("executes an overridden generated test destination exactly once", () => {
    const projectDir = createTempRoot();
    const generatedPath = "apps/api-server/src/tests/node-lifecycle.spec.ts";
    writeFile(join(projectDir, generatedPath), "overridden test source");
    writeGeneratedPackage(projectDir, "apps/api-server/package.json", {
      name: "@smoke/api-server",
      scripts: { test: "vitest run" },
    });
    const entries = ["spa-be-split", "saas"].map(
      (template): TestInventoryEntry => ({
        path: `packages/create-croco-app/templates/${template}/${generatedPath}`,
        lane: "generated-app",
        qualifiers: [],
        owner: "create-croco-app",
        generated: {
          sourcePath: `packages/create-croco-app/templates/${template}/${generatedPath}`,
          generatedPath,
          commandId: "create-croco-app",
        },
      }),
    );

    const capture = prepareGeneratedUnitEvidenceCapture(projectDir, entries);

    expect(capture.reports).toHaveLength(1);
    expect(capture.reports[0]?.generatedPaths).toEqual([generatedPath]);
    capture.restore();
  });

  it("reconciles distinct template sources that override the same generated destination", () => {
    const sourceRoot = createTempRoot();
    const materializedRoot = join(createTempRoot(), "materialized-tests");
    const generatedPath = "apps/api-server/src/tests/node-lifecycle.spec.ts";
    const templates = [
      { name: "spa-be-split", contents: "spa lifecycle\n" },
      { name: "saas", contents: "saas lifecycle\n" },
    ] as const;
    const entries = templates.map(({ name }): TestInventoryEntry => {
      const sourcePath = `packages/create-croco-app/templates/${name}/${generatedPath}`;
      return {
        path: sourcePath,
        lane: "generated-app",
        qualifiers: [],
        owner: "create-croco-app",
        generated: { sourcePath, generatedPath, commandId: "create-croco-app" },
      };
    });
    const testInventory: TestInventory = { version: 1, tests: entries, exceptions: [] };
    for (const [index, entry] of entries.entries()) {
      writeFile(join(sourceRoot, entry.path), templates[index]?.contents ?? "");
    }

    const evidence = entries.flatMap((entry, index) => {
      const projectDir = createTempRoot();
      writeFile(join(projectDir, generatedPath), templates[index]?.contents ?? "");
      return materializeGeneratedTestEvidence(
        sourceRoot,
        projectDir,
        materializedRoot,
        [entry],
        new Set([generatedPath]),
        inventoryDigest(testInventory),
      );
    });

    expect(evidence.map(({ generatedPath: path }) => path)).toEqual([generatedPath, generatedPath]);
    expect(evidence.map(({ materializedPath }) => materializedPath)).toEqual(
      entries.map(({ path }) => path),
    );
    const parsedEvidence = parseMaterializationEvidence(
      JSON.parse(JSON.stringify(evidence)) as unknown,
      inventoryDigest(testInventory),
    );
    expect(
      validateGeneratedMaterialization(sourceRoot, testInventory, materializedRoot, parsedEvidence),
    ).toEqual([]);
    for (const item of evidence) {
      expect(fileDigest(join(materializedRoot, item.materializedPath))).toBe(item.generatedDigest);
    }
  });

  it("does not credit aggregate TAP output when the script selects a different file", () => {
    const projectDir = createTempRoot();
    writeFile(
      join(projectDir, "libs/shared/utils-env/src/tests/createEnv.spec.ts"),
      "mapped test source",
    );
    writeFile(
      join(projectDir, "libs/shared/utils-env/src/tests/other.spec.ts"),
      "other test source",
    );
    writeGeneratedPackage(projectDir, "libs/shared/utils-env/package.json", {
      name: "@smoke/utils-env",
      scripts: { test: "tsx --test src/tests/other.spec.ts" },
    });

    expect(() => prepareGeneratedUnitEvidenceCapture(projectDir, utilsEnvInventory)).toThrow(
      "TAP generated test selectors do not exactly match mapped tests",
    );
  });

  it("rolls back earlier generated package and Turbo mutations when preparation later fails", () => {
    const projectDir = createTempRoot();
    const validManifestPath = join(projectDir, "apps/valid/package.json");
    const turboConfigPath = join(projectDir, "turbo.json");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      scripts: { test: "turbo test" },
    });
    writeGeneratedPackage(projectDir, "turbo.json", {
      tasks: { test: { dependsOn: ["build"] } },
    });
    writeFile(join(projectDir, "apps/valid/src/tests/valid.spec.ts"), "valid test source");
    writeGeneratedPackage(projectDir, "apps/valid/package.json", {
      name: "@smoke/valid",
      scripts: { test: "vitest run" },
    });
    writeFile(
      join(projectDir, "libs/unsupported/src/tests/unsupported.spec.ts"),
      "unsupported test source",
    );
    writeGeneratedPackage(projectDir, "libs/unsupported/package.json", {
      name: "@smoke/unsupported",
      scripts: { test: "node src/tests/unsupported.spec.ts" },
    });
    const originalValidManifest = readFileSync(validManifestPath, "utf8");
    const originalTurboConfig = readFileSync(turboConfigPath, "utf8");

    expect(() =>
      prepareGeneratedUnitEvidenceCapture(projectDir, [
        generatedUnitInventoryEntry("apps/valid/src/tests/valid.spec.ts"),
        generatedUnitInventoryEntry("libs/unsupported/src/tests/unsupported.spec.ts"),
      ]),
    ).toThrow("uses an unsupported evidence runner");

    expect(readFileSync(validManifestPath, "utf8")).toBe(originalValidManifest);
    expect(readFileSync(turboConfigPath, "utf8")).toBe(originalTurboConfig);
    expect(existsSync(join(projectDir, "apps/valid/.croco-generated-test-evidence.json"))).toBe(
      false,
    );
  });

  it("rejects generated inventory paths outside the generated project boundary", () => {
    const root = createTempRoot();
    const projectDir = join(root, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFile(join(root, "outside/src/tests/outside.spec.ts"), "outside test source");
    writeGeneratedPackage(root, "outside/package.json", {
      name: "@smoke/outside",
      scripts: { test: "vitest run" },
    });

    expect(() =>
      prepareGeneratedUnitEvidenceCapture(projectDir, [
        generatedUnitInventoryEntry("../outside/src/tests/outside.spec.ts"),
      ]),
    ).toThrow("Generated test has no package.json boundary: ../outside/src/tests/outside.spec.ts");
  });

  it("excludes directory entries selected by broad TAP globs", () => {
    const projectDir = createTempRoot();
    const packageDir = join(projectDir, "apps/api");
    writeFile(join(projectDir, "apps/api/src/tests/unit.spec.ts"), "test source");
    mkdirSync(join(packageDir, "src/tests/fixtures"), { recursive: true });

    expect(resolveTapSelectedGeneratedPaths("tsx --test src/**", packageDir, projectDir)).toEqual([
      "apps/api/src/tests/unit.spec.ts",
    ]);
  });
});

describe("generated browser workflow policy", () => {
  it("accepts read-only permissions with non-persistent checkout credentials", () => {
    const root = createTempRoot();
    const workflowPath = join(root, "browser-tests.yml");
    writeFile(
      workflowPath,
      `permissions:\n  contents: read\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n        with:\n          persist-credentials: false\n`,
    );

    expect(() => assertGeneratedBrowserWorkflowLeastPrivilege(workflowPath)).not.toThrow();
  });

  it.each([
    [
      "broader token permissions",
      `permissions:\n  contents: read\n  pull-requests: write\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n        with:\n          persist-credentials: false\n`,
      "permissions must grant only contents: read",
    ],
    [
      "persistent checkout credentials",
      `permissions:\n  contents: read\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n`,
      "checkout steps must set persist-credentials: false",
    ],
    [
      "job-level permission escalation",
      `permissions:\n  contents: read\njobs:\n  test:\n    permissions:\n      contents: write\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n        with:\n          persist-credentials: false\n`,
      "job test permissions must grant only contents: read",
    ],
    [
      "mixed-case checkout reference",
      `permissions:\n  contents: read\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n        with:\n          persist-credentials: false\n      - uses: AcTiOnS/ChEcKoUt@0123456789012345678901234567890123456789\n        with:\n          persist-credentials: false\n`,
      "checkout steps must use canonical actions/checkout@ casing",
    ],
  ])("rejects %s", (_label, workflow, expectedMessage) => {
    const root = createTempRoot();
    const workflowPath = join(root, "browser-tests.yml");
    writeFile(workflowPath, workflow);

    expect(() => assertGeneratedBrowserWorkflowLeastPrivilege(workflowPath)).toThrow(
      expectedMessage,
    );
  });
});

describe("generated smoke command execution", () => {
  it("uses the native Windows command shell only for cmd shims", () => {
    expect(requiresCommandShell("corepack.cmd", "win32")).toBe(true);
    expect(requiresCommandShell("COREPACK.CMD", "win32")).toBe(true);
    expect(requiresCommandShell("node.exe", "win32")).toBe(false);
    expect(requiresCommandShell("corepack", "linux")).toBe(false);
  });

  it("bounds Windows workspace build concurrency for TypeScript declaration bundling", () => {
    expect(turboConcurrencyArguments("win32")).toEqual(["--concurrency=1"]);
    expect(turboConcurrencyArguments("linux")).toEqual(["--concurrency=4"]);
    expect(turboBuildArguments(["@croco/example"], "win32")).toEqual([
      "build",
      "--concurrency=1",
      "--filter=@croco/example...",
    ]);
    expect(turboBuildArguments(["@croco/example"], "linux")).toEqual([
      "build",
      "--concurrency=4",
      "--filter=@croco/example...",
    ]);
  });

  it("reuses every package built by a successful workspace dependency closure", () => {
    const built = new Set(["@croco/already-built"]);
    const workspacePackages = new Map([
      [
        "@croco/app",
        {
          name: "@croco/app",
          packageDir: "/workspace/packages/app",
          version: "1.0.0",
          dependencyNames: ["@croco/core"],
        },
      ],
      [
        "@croco/core",
        {
          name: "@croco/core",
          packageDir: "/workspace/packages/core",
          version: "1.0.0",
          dependencyNames: ["@croco/shared"],
        },
      ],
      [
        "@croco/shared",
        {
          name: "@croco/shared",
          packageDir: "/workspace/packages/shared",
          version: "1.0.0",
          dependencyNames: [],
        },
      ],
    ]);

    markWorkspacePackageClosureBuilt(["@croco/app"], workspacePackages, built);

    expect([...built].sort()).toEqual([
      "@croco/already-built",
      "@croco/app",
      "@croco/core",
      "@croco/shared",
    ]);
  });

  it("fails when a declared workspace build root is unknown", () => {
    expect(() =>
      markWorkspacePackageClosureBuilt(["@croco/missing"], new Map(), new Set()),
    ).toThrow("Workspace build references unknown package @croco/missing");
  });
});

describe("generated verification mutation coverage", () => {
  it("requires guards and recovery for contract and non-codegen verify validations", () => {
    expect(() =>
      assertGeneratedVerificationValidationsAreReadOnly([
        { args: ["contract:verify"], readOnly: true, recovery: "pnpm codegen" },
        { args: ["profile:check"], readOnly: true, recovery: "regenerate profile" },
        { args: ["di:verify"], readOnly: true, recovery: "pnpm di:graph" },
      ]),
    ).not.toThrow();
    expect(() =>
      assertGeneratedVerificationValidationsAreReadOnly([{ args: ["contract:verify"] }]),
    ).toThrow("contract:verify");
    expect(() =>
      assertGeneratedVerificationValidationsAreReadOnly([{ args: ["profile:check"] }]),
    ).toThrow("profile:check");
  });

  it("creates deterministic SaaS monetization contract canaries", () => {
    const source = `meterBindings: [{ meterKey: "api_requests", meterId: "polar-api-requests" }]\nusage: { supported: true }`;

    expect(createSaasMonetizationCanarySource(source, "unbound-meter")).toContain(
      "meterBindings: []",
    );
    expect(createSaasMonetizationCanarySource(source, "checkout-only-provider")).toContain(
      'usage: { supported: false, reason: "checkout only" }',
    );
  });
});

describe("generated template lint contracts", () => {
  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("accepts uniform lint scripts with configs and exact dependencies", () => {
    const templatesDir = createTempRoot();
    writeGeneratedLintTemplate(templatesDir, "blank");
    writeGeneratedLintTemplate(templatesDir, "saas");
    rmSync(join(templatesDir, "saas", "biome.json"));
    writeFileSync(join(templatesDir, "saas", "biome.json.hbs"), "{}\n");

    expect(() => assertGeneratedTemplateLintContracts(templatesDir)).not.toThrow();
  });

  it("rejects missing lint scripts and configs", () => {
    const missingScriptTemplates = createTempRoot();
    writeGeneratedLintTemplate(missingScriptTemplates, "blank", { lintCommand: undefined });
    expect(() => assertGeneratedTemplateLintContracts(missingScriptTemplates)).toThrow(
      "missing a lint script",
    );

    const missingConfigTemplates = createTempRoot();
    writeGeneratedLintTemplate(missingConfigTemplates, "blank", { writeConfig: false });
    expect(() => assertGeneratedTemplateLintContracts(missingConfigTemplates)).toThrow(
      "requires missing config",
    );
  });

  it("rejects non-exact linter dependencies", () => {
    const templatesDir = createTempRoot();
    writeGeneratedLintTemplate(templatesDir, "blank", { version: "^2.3.12" });

    expect(() => assertGeneratedTemplateLintContracts(templatesDir)).toThrow(
      "must use an exact version",
    );
  });

  it("rejects lint scripts that mask tool failures", () => {
    const templatesDir = createTempRoot();
    writeGeneratedLintTemplate(templatesDir, "blank", {
      lintCommand: "biome lint . || true",
    });

    expect(() => assertGeneratedTemplateLintContracts(templatesDir)).toThrow(
      "lint script must be exactly biome lint .",
    );
  });
});

describe("create-croco-app generated smoke journey report", () => {
  it("projects the seven stable user journeys from exact executed smoke steps", () => {
    const report = createGeneratedSmokeJourneyReport(
      createJourneySourceReport(),
      journeySourceCaseNames,
    );

    expect(report.schemaVersion).toBe("croco.generated-app-smoke-journeys/v1");
    expect(report.status).toBe("passed");
    expect(report.journeys.map(({ id }) => id)).toEqual(
      GENERATED_SMOKE_JOURNEY_DEFINITIONS.map(({ id }) => id),
    );
    expect(report.journeys.find(({ id }) => id === "create-app")).toMatchObject({
      status: "passed",
      sourceSelectors: [
        {
          caseName: "production-app-starter",
          stepLabels: ["generate", "install"],
        },
      ],
      commands: ["node create-croco-app production-app-starter", "pnpm install"],
      artifacts: ["evidence/create-app.json"],
      recoveryAction: "pnpm create-croco-app:smoke production-app-starter",
    });
    expect(report.journeys.find(({ id }) => id === "validate-contracts")?.sourceArtifacts).toEqual([
      "artifacts/production-app-starter/contract-graph.snapshot.json",
    ]);
    expect(report.journeys.find(({ id }) => id === "validate-contracts")?.artifacts).toContain(
      "proof/artifacts/production-app-starter/contract-graph.snapshot.json",
    );
    expect(report.journeys.find(({ id }) => id === "handle-expected-failures")).toMatchObject({
      status: "passed",
      diagnosticCodes: ["contract-route-missing-problem-response-contract"],
    });
  });

  it("accepts v1 and rejects malformed journey report schemas", () => {
    const report = createGeneratedSmokeJourneyReport(
      createJourneySourceReport(),
      journeySourceCaseNames,
    );
    assertGeneratedSmokeJourneyReport(report);
    const candidate = () =>
      structuredClone(report) as unknown as {
        schemaVersion: string;
        status: string;
        journeys: Array<{
          id: string;
          title?: string;
          status: string;
          recoveryAction: string;
          sourceSelectors: Array<{
            caseName: string;
            stepLabels: string[];
          }>;
        }>;
      };

    const unknownVersion = candidate();
    unknownVersion.schemaVersion = "croco.generated-app-smoke-journeys/v2";
    expect(() => assertGeneratedSmokeJourneyReport(unknownVersion)).toThrow("Unknown");

    const duplicateId = candidate();
    const duplicateJourney = duplicateId.journeys[1];
    if (!duplicateJourney) {
      throw new Error("missing duplicate journey fixture");
    }
    duplicateJourney.id = "create-app";
    expect(() => assertGeneratedSmokeJourneyReport(duplicateId)).toThrow("duplicate journey ID");

    const missingField = candidate();
    const missingFieldJourney = missingField.journeys[0];
    if (!missingFieldJourney) {
      throw new Error("missing required-field journey fixture");
    }
    delete missingFieldJourney.title;
    expect(() => assertGeneratedSmokeJourneyReport(missingField)).toThrow("title");

    const blankRecovery = candidate();
    const blankRecoveryJourney = blankRecovery.journeys[0];
    if (!blankRecoveryJourney) {
      throw new Error("missing recovery journey fixture");
    }
    blankRecoveryJourney.recoveryAction = "  ";
    expect(() => assertGeneratedSmokeJourneyReport(blankRecovery)).toThrow("recoveryAction");

    const unknownStatus = candidate();
    const unknownStatusJourney = unknownStatus.journeys[0];
    if (!unknownStatusJourney) {
      throw new Error("missing status journey fixture");
    }
    unknownStatusJourney.status = "skipped";
    expect(() => assertGeneratedSmokeJourneyReport(unknownStatus)).toThrow("unknown status");

    const changedSelector = candidate();
    const changedSelectorJourney = changedSelector.journeys[0];
    if (!changedSelectorJourney) {
      throw new Error("missing selector journey fixture");
    }
    changedSelectorJourney.sourceSelectors[0] = {
      caseName: "rest-spa-contracts",
      stepLabels: ["generate", "install"],
    };
    expect(() => assertGeneratedSmokeJourneyReport(changedSelector)).toThrow(
      "sourceSelectors do not match the canonical journey definition",
    );
  });

  it("does not report create-app as passed when dependency installation fails", () => {
    const source = createJourneySourceReport();
    const productionCase = source.cases[0];
    if (!productionCase) {
      throw new Error("missing production-app-starter fixture");
    }
    const report = createGeneratedSmokeJourneyReport(
      {
        ...source,
        status: "failed",
        cases: [
          {
            ...productionCase,
            status: "failed",
            error: "install failed",
            artifactBundle: {
              stdoutPath: "ci-reports/generated-apps/cases/production-app-starter/stdout.log",
              stderrPath: "ci-reports/generated-apps/cases/production-app-starter/stderr.log",
              files: ["ci-reports/generated-apps/cases/production-app-starter/files/package.json"],
            },
            steps: productionCase.steps.map((step) =>
              step.label === "install"
                ? { ...step, status: "failed", error: "install failed" }
                : step,
            ),
          },
          ...source.cases.slice(1),
        ],
      },
      journeySourceCaseNames,
      undefined,
      "ci-reports/generated-apps",
    );

    expect(report.journeys.find(({ id }) => id === "create-app")).toMatchObject({
      status: "failed",
      failure: "install failed",
    });
    expect(report.journeys.find(({ id }) => id === "create-app")?.sourceArtifacts).toEqual([
      "cases/production-app-starter/stdout.log",
      "cases/production-app-starter/stderr.log",
      "cases/production-app-starter/files/package.json",
    ]);
  });

  it("fails a journey when its source case fails after the selected steps pass", () => {
    const source = createJourneySourceReport();
    const productionCase = source.cases[0];
    if (!productionCase) {
      throw new Error("missing production-app-starter fixture");
    }

    const report = createGeneratedSmokeJourneyReport(
      {
        ...source,
        status: "failed",
        failure: "production case failed",
        cases: [
          {
            ...productionCase,
            status: "failed",
            error: "production case failed",
          },
          ...source.cases.slice(1),
        ],
      },
      journeySourceCaseNames,
    );

    expect(report.journeys.find(({ id }) => id === "run-local-api")).toMatchObject({
      status: "failed",
      failure: "production case failed",
    });
  });

  it("fails loudly when a passed source case omits an exact journey selector", () => {
    const source = createJourneySourceReport();
    const productionCase = source.cases[0];
    if (!productionCase) {
      throw new Error("missing production-app-starter fixture");
    }

    expect(() =>
      createGeneratedSmokeJourneyReport(
        {
          ...source,
          cases: [
            {
              ...productionCase,
              steps: productionCase.steps.filter(({ label }) => label !== "Contract diff"),
            },
            ...source.cases.slice(1),
          ],
        },
        journeySourceCaseNames,
      ),
    ).toThrow("validate-contracts selector drift");
  });

  it("keeps not-yet-reached journeys pending during progressive writes", () => {
    const source = createJourneySourceReport();
    const report = createGeneratedSmokeJourneyReport(
      {
        ...source,
        status: "pending",
        cases: source.cases.map((smokeCase) => ({
          ...smokeCase,
          status: "pending",
          steps: [],
        })),
      },
      journeySourceCaseNames,
    );

    expect(report.status).toBe("pending");
    expect(
      report.journeys.every(
        ({ status, commands }) => status === "pending" && commands.length === 0,
      ),
    ).toBe(true);
  });

  it("propagates a terminal blocking bootstrap failure to every untouched journey", () => {
    const source = createJourneySourceReport();
    const bootstrapCommand = "node turbo build --filter=create-croco-app... --force";
    const report = createGeneratedSmokeJourneyReport(
      {
        ...source,
        status: "failed",
        failure: "bootstrap failed",
        gates: [
          {
            label: "create-croco-app CLI bootstrap",
            command: bootstrapCommand,
            tier: "spine-blocking",
            status: "failed",
            error: "bootstrap failed",
          },
        ],
        cases: source.cases.map((smokeCase) => ({
          ...smokeCase,
          status: "pending",
          steps: [],
        })),
      },
      journeySourceCaseNames,
    );

    expect(report.status).toBe("failed");
    expect(
      report.journeys.every(
        ({ status, commands, failure }) =>
          status === "failed" &&
          commands.includes(bootstrapCommand) &&
          failure === "bootstrap failed",
      ),
    ).toBe(true);
  });

  it("writes a self-contained bundle whose Markdown evidence links all resolve", () => {
    const root = createTempRoot();
    const sourceRoot = join(root, "source");
    const sourceArtifact = join(
      sourceRoot,
      "artifacts",
      "production-app-starter",
      "contract-graph.snapshot.json",
    );
    mkdirSync(dirname(sourceArtifact), { recursive: true });
    writeFileSync(sourceArtifact, '{"version":"croco.contract-graph.v1"}\n');
    const outputDir = join(root, "journeys");
    const report = createGeneratedSmokeJourneyReport(
      createJourneySourceReport(),
      journeySourceCaseNames,
    );

    writeGeneratedSmokeJourneyBundle(outputDir, report, sourceRoot);

    const markdown = readFileSync(join(outputDir, "report.md"), "utf8");
    expect(markdown).toBe(renderGeneratedSmokeJourneyReport(report));
    expect(readFileSync(join(outputDir, "report.json"), "utf8")).toContain(
      '"schemaVersion": "croco.generated-app-smoke-journeys/v1"',
    );
    for (const journey of report.journeys) {
      const relativePath = `evidence/${journey.id}.json`;
      expect(markdown).toContain(`[${relativePath}](${relativePath})`);
      expect(readFileSync(join(outputDir, relativePath), "utf8")).toContain(
        `"id": "${journey.id}"`,
      );
    }
    expect(
      readFileSync(
        join(
          outputDir,
          "proof",
          "artifacts",
          "production-app-starter",
          "contract-graph.snapshot.json",
        ),
        "utf8",
      ),
    ).toContain("croco.contract-graph.v1");
  });

  it("preserves the previous bundle when staging a replacement fails", () => {
    const outputDir = join(createTempRoot(), "journeys");
    const sentinelPath = join(outputDir, "sentinel.txt");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(sentinelPath, "previous bundle\n");
    const report = createGeneratedSmokeJourneyReport(
      createJourneySourceReport(),
      journeySourceCaseNames,
    );

    expect(() => writeGeneratedSmokeJourneyBundle(outputDir, report)).toThrow(
      "requires a source root",
    );
    expect(readFileSync(sentinelPath, "utf8")).toBe("previous bundle\n");
  });

  it("preserves the canonical bundle for advisory, unfiltered, and named selections", () => {
    const outputDir = join(createTempRoot(), "journeys");
    const sentinelPath = join(outputDir, "sentinel.txt");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(sentinelPath, "canonical\n");
    const rejectedSelections = [
      {
        selectedCaseNames: ["advisory"],
        spineCaseNames: journeySourceCaseNames,
        selectedTier: "ecosystem-advisory",
        requestedCaseNames: [],
      },
      {
        selectedCaseNames: [...journeySourceCaseNames, "advisory"],
        spineCaseNames: journeySourceCaseNames,
        requestedCaseNames: [],
      },
      {
        selectedCaseNames: ["production-app-starter"],
        spineCaseNames: journeySourceCaseNames,
        selectedTier: "spine-blocking",
        requestedCaseNames: ["production-app-starter"],
      },
      {
        selectedCaseNames: journeySourceCaseNames,
        spineCaseNames: journeySourceCaseNames,
        selectedTier: "spine-blocking",
        requestedCaseNames: journeySourceCaseNames,
      },
    ];

    for (const selection of rejectedSelections) {
      expect(isCanonicalGeneratedSmokeJourneySelection(selection)).toBe(false);
      expect(
        writeCanonicalGeneratedSmokeJourneyBundle({
          selection,
          outputDir,
          createReport: () => {
            throw new Error("partial selection must not project or write the canonical report");
          },
        }),
      ).toBe(false);
      expect(readFileSync(sentinelPath, "utf8")).toBe("canonical\n");
    }
    expect(
      isCanonicalGeneratedSmokeJourneySelection({
        selectedCaseNames: journeySourceCaseNames,
        spineCaseNames: journeySourceCaseNames,
        selectedTier: "spine-blocking",
        requestedCaseNames: [],
      }),
    ).toBe(true);
  });
});

describe("create-croco-app-generated-smoke dependency resolution", () => {
  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("resolves template-only generated Croco dependencies from the workspace index", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    writeWorkspacePackage(root, "template-only", "@croco/template-only", {
      "@croco/transitive-only": "workspace:*",
    });
    writeWorkspacePackage(root, "transitive-only", "@croco/transitive-only");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: {
        "@croco/template-only": "^0.0.0",
      },
    });

    const workspacePackageIndex = createWorkspacePackageIndex(root);
    const workspacePackages = resolveLocalCrocoPackagesForGeneratedProject(
      projectDir,
      workspacePackageIndex,
    );

    expect(workspacePackages.map(({ name }) => name)).toEqual([
      "@croco/template-only",
      "@croco/transitive-only",
    ]);
  });

  it("resolves and overrides the generator verification dependency through its local package closure", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    writeWorkspacePackage(root, "create-croco-app", "create-croco-app", {
      "@croco/context-fixture": "workspace:*",
    });
    writeWorkspacePackage(root, "context-fixture", "@croco/context-fixture");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      devDependencies: { "create-croco-app": "^0.1.0" },
    });
    const resolved = resolveLocalCrocoPackagesForGeneratedProject(
      projectDir,
      createWorkspacePackageIndex(root),
    );
    expect(resolved.map(({ name }) => name)).toEqual([
      "@croco/context-fixture",
      "create-croco-app",
    ]);
    rewriteExternalCrocoRanges(projectDir, {
      "create-croco-app": "file:/tmp/generator.tgz",
      "@croco/context-fixture": "file:/tmp/context.tgz",
    });
    const manifest = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"));
    expect(manifest.devDependencies["create-croco-app"]).toBe("file:/tmp/generator.tgz");
  });

  it("fails when a generated manifest references an unhandled Croco dependency", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: {
        "@croco/missing-workspace": "^0.0.0",
      },
    });

    const workspacePackageIndex = createWorkspacePackageIndex(root);

    expect(() =>
      resolveLocalCrocoPackagesForGeneratedProject(projectDir, workspacePackageIndex),
    ).toThrow(
      "Generated project package.json references @croco/missing-workspace, but it is not a local @croco workspace package and has no explicit generated-smoke external exception",
    );
  });

  it("rewrites external Croco dependencies while preserving generated workspace package names", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: {
        "@croco/provider-rpc": "workspace:*",
        "@croco/template-only": "^0.0.0",
      },
    });
    writeGeneratedPackage(projectDir, "libs/provider-rpc/package.json", {
      name: "@croco/provider-rpc",
      version: "0.0.0",
    });

    rewriteExternalCrocoRanges(projectDir, {
      "@croco/template-only": "file:/tmp/template-only.tgz",
    });

    const packageJson = readGeneratedPackage(projectDir, "package.json");
    expect(packageJson.dependencies?.["@croco/template-only"]).toBe("file:/tmp/template-only.tgz");
    expect(packageJson.dependencies?.["@croco/provider-rpc"]).toBe("workspace:*");
  });

  it.each([
    "goal-saas-api",
    "saas-single-tenant",
    "production-app-starter",
    "lambda-api",
    "admin-console-starter",
  ])(
    "installs local tarballs for %s through workspace overrides while preserving source manifests",
    (caseName) => {
      const projectDir = createTempRoot();
      const originalManifests = {
        "package.json": '{"name":"generated-app","devDependencies":{"@croco/cli":"^1.0.0"}}\n',
        "apps/api-server/package.json":
          '{"name":"@smoke/api-server","dependencies":{"@croco/framework-context":"^1.0.0"}}\n',
      };
      for (const [path, content] of Object.entries(originalManifests)) {
        writeFile(join(projectDir, path), content);
      }
      writeFile(join(projectDir, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
      const packs = createTempRoot();
      writeFile(join(packs, "cli.tgz"), "cli package bytes");
      writeFile(join(packs, "framework-context.tgz"), "context package bytes");
      const overrides = {
        "@croco/cli": `file:${join(packs, "cli.tgz")}`,
        "@croco/framework-context": `file:${join(packs, "framework-context.tgz")}`,
      };

      const installedRanges = prepareGeneratedSmokeDependencyOverrides(
        projectDir,
        caseName,
        overrides,
      );
      if (caseName === "lambda-api") {
        expect(installedRanges["@croco/cli"]).toBe("file:.croco/smoke-packages/cli.tgz");
        expect(readFileSync(join(projectDir, ".croco/smoke-packages/cli.tgz"), "utf8")).toBe(
          "cli package bytes",
        );
        expect(
          readFileSync(join(projectDir, ".croco/smoke-packages/framework-context.tgz"), "utf8"),
        ).toBe("context package bytes");
      }

      for (const [path, content] of Object.entries(originalManifests)) {
        expect(readFileSync(join(projectDir, path), "utf8"), path).toBe(content);
      }
      const workspace = readFileSync(join(projectDir, "pnpm-workspace.yaml"), "utf8");
      for (const [name, range] of Object.entries(installedRanges)) {
        expect(workspace).toContain(`"${name}": "${range}"`);
      }
    },
  );

  it("preserves the existing dependency rewrite for other smoke cases", () => {
    const projectDir = createTempRoot();
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: { "@croco/cli": "^1.0.0" },
    });
    prepareGeneratedSmokeDependencyOverrides(projectDir, "blank-basic", {
      "@croco/cli": "file:/tmp/cli.tgz",
    });
    expect(readGeneratedPackage(projectDir, "package.json").dependencies?.["@croco/cli"]).toBe(
      "file:/tmp/cli.tgz",
    );
  });

  it("allows published-range fallback only through explicit external exceptions", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    const externalExceptions = {
      "@croco/external-only": {
        range: "^9.0.0",
        reason: "fixture package that intentionally has no local workspace package",
      },
    };
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: {
        "@croco/external-only": "workspace:*",
      },
    });

    const workspacePackageIndex = createWorkspacePackageIndex(root);
    const workspacePackages = resolveLocalCrocoPackagesForGeneratedProject(
      projectDir,
      workspacePackageIndex,
      externalExceptions,
    );
    rewriteExternalCrocoRanges(projectDir, {}, externalExceptions);

    const packageJson = readGeneratedPackage(projectDir, "package.json");
    expect(workspacePackages).toEqual([]);
    expect(packageJson.dependencies?.["@croco/external-only"]).toBe("^9.0.0");
  });

  it("writes local tarball overrides to pnpm-workspace.yaml", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    writeGeneratedPackage(projectDir, "package.json", {
      name: "generated-app",
      dependencies: {
        "@croco/template-only": "^0.0.0",
      },
    });
    writeFileSync(
      join(projectDir, "pnpm-workspace.yaml"),
      [
        "packages:",
        '  - "apps/**/*"',
        "",
        "overrides:",
        "  sharp: 0.35.4",
        "",
        "onlyBuiltDependencies:",
        "  - esbuild",
        "",
      ].join("\n"),
    );

    writePnpmWorkspaceOverrides(projectDir, {
      "@croco/template-only": "file:/tmp/template-only.tgz",
    });

    const workspaceConfig = readFileSync(join(projectDir, "pnpm-workspace.yaml"), "utf8");
    const packageJson = readGeneratedPackage(projectDir, "package.json") as {
      readonly pnpm?: unknown;
    };

    expect(workspaceConfig).toContain('packages:\n  - "apps/**/*"');
    expect(workspaceConfig).toContain("onlyBuiltDependencies:\n  - esbuild");
    expect(workspaceConfig).toContain('"sharp": "0.35.4"');
    expect(workspaceConfig).toContain(
      'overrides:\n  "@croco/template-only": "file:/tmp/template-only.tgz"',
    );
    expect(packageJson.pnpm).toBeUndefined();
  });

  it("reports malformed generated secret allowlist metadata with smoke case context", () => {
    const root = createTempRoot();
    const metadataPath = join(root, "security-allowlist-metadata.json");
    writeFileSync(metadataPath, "{ invalid-json");

    expect(() => readGeneratedSmokeAllowlistMetadata(metadataPath, "saas-golden-path")).toThrow(
      /saas-golden-path generated secret allowlist metadata is invalid JSON:/,
    );
  });

  it("rejects generated Astryx metadata that drifts from the presentation profile catalog", () => {
    const root = createTempRoot();
    const projectDir = join(root, "generated-app");
    const catalogPath = join(root, "runtime-profiles.json");
    const ui = {
      name: "astryx",
      styleEngine: "stylex",
      requiresStylexCompile: false,
      maturity: "beta",
      generatedAppSmokeCase: "graphql-vite-spa-astryx",
    };
    const profile = { webApp: "web", runtimeProfile: "browser-vite-spa-astryx", ui };
    writeGeneratedPackage(projectDir, "apps/web/croco.presentation-profile.json", profile);
    writeGeneratedPackage(projectDir, "croco-presentation-profile.manifest.json", {
      schemaVersion: "croco.generated-presentation-profile/v1",
      profiles: [profile],
    });
    writeGeneratedPackage(root, "runtime-profiles.json", {
      profiles: [
        {
          name: "browser-vite-spa-astryx",
          generatedAppSmokeCase: "graphql-vite-spa-astryx",
          ui,
        },
      ],
    });

    expect(() =>
      assertGeneratedPresentationProfileMatchesCatalog(
        projectDir,
        "apps/web/croco.presentation-profile.json",
        "browser-vite-spa-astryx",
        "graphql-vite-spa-astryx",
        catalogPath,
      ),
    ).not.toThrow();

    writeGeneratedPackage(projectDir, "apps/web/croco.presentation-profile.json", {
      ...profile,
      ui: { ...ui, maturity: "alpha" },
    });
    expect(() =>
      assertGeneratedPresentationProfileMatchesCatalog(
        projectDir,
        "apps/web/croco.presentation-profile.json",
        "browser-vite-spa-astryx",
        "graphql-vite-spa-astryx",
        catalogPath,
      ),
    ).toThrow("does not match browser-vite-spa-astryx");
  });

  it("copies configured smoke artifacts into the report tree and renders matrix evidence", () => {
    const root = createTempRoot();
    const generatedProjectDir = join(root, "generated-app");
    const reportDir = join(root, "ci-reports", "generated-apps");
    const scenarioPath = "ci-reports/saas-golden-path/scenario.json";
    writeGeneratedPackage(generatedProjectDir, scenarioPath, {
      schemaVersion: "croco.saas-golden-path.scenario/v1",
    });

    const artifacts = copyGeneratedSmokeArtifacts({
      generatedSmokeReportDir: reportDir,
      smokeCaseName: "saas-golden-path",
      validationDir: generatedProjectDir,
      artifactPaths: [scenarioPath],
    });

    expect(artifacts).toEqual([
      {
        sourcePath: join(generatedProjectDir, scenarioPath),
        reportPath: join(
          reportDir,
          "artifacts",
          "saas-golden-path",
          "ci-reports",
          "saas-golden-path",
          "scenario.json",
        ),
        reportRelativePath: "artifacts/saas-golden-path/ci-reports/saas-golden-path/scenario.json",
      },
    ]);
    expect(readFileSync(artifacts[0].reportPath, "utf8")).toContain(
      '"schemaVersion": "croco.saas-golden-path.scenario/v1"',
    );
    expect(renderGeneratedSmokeArtifacts(artifacts)).toContain(
      "`artifacts/saas-golden-path/ci-reports/saas-golden-path/scenario.json`",
    );
  });
});

describe("create-croco-app generated smoke matrix", () => {
  it.each([
    "goal-saas-api",
    "saas-single-tenant",
    "production-app-starter",
    "admin-console-starter",
  ])("verifies %s immediately after install before any contract bootstrap", (caseName) => {
    const smokeCase = getGeneratedSmokeDependencyCaseInputs().find(({ name }) => name === caseName);
    const commands = smokeCase?.validations.filter(({ args }) => args);

    expect(commands?.slice(0, 2).map(({ args }) => args)).toEqual([["lint"], ["contract:verify"]]);
    expect(commands?.filter(({ args }) => args?.[0] === "contract:verify")).toHaveLength(2);
  });

  it("runs the SaaS API tests immediately after install before build or contract bootstrap", () => {
    const smokeCase = getGeneratedSmokeDependencyCaseInputs().find(
      ({ name }) => name === "goal-saas-api",
    );
    const commands = smokeCase?.validations.filter(({ args }) => args);

    expect(commands?.[2]).toMatchObject({
      packagePath: ["apps", "api-server"],
      args: ["test"],
    });
    expect(commands?.[3].args).toEqual(["build"]);
    expect(commands?.some(({ args, packagePath }) => args?.[0] === "test" && !packagePath)).toBe(
      true,
    );
  });

  it("declares every supported goal manifest and quality gate, run directly or proven by an identical case in the same run", () => {
    const goalCases = new Map(
      getGeneratedGoalSmokeCaseInputs().map((smokeCase) => [smokeCase.goal, smokeCase]),
    );

    expect([...goalCases.keys()]).toEqual(SUPPORTED_CREATE_CROCO_APP_CHOICES.goals);
    for (const goal of SUPPORTED_CREATE_CROCO_APP_CHOICES.goals) {
      const smokeCase = goalCases.get(goal);
      expect(smokeCase?.name).toBe(`goal-${goal}`);
      expect(smokeCase?.manifest).toEqual({
        ...GOAL_SPECS[goal].manifest,
        projectName: `goal-${goal}`,
        scope: "@smoke",
      });
      for (const qualityGate of GOAL_SPECS[goal].manifest.qualityGates) {
        expect(smokeCase?.executedQualityGates, `${goal} ${qualityGate}`).toContain(qualityGate);
      }
    }
  });

  it("declares proof reuse only toward cases that run the same commands", () => {
    const cases = getGeneratedSmokeProofReuseInputs();
    const names = new Set(cases.map(({ name }) => name));
    const declared = cases.filter(
      ({ sameProjectAs, sameContractScriptsAs }) => sameProjectAs ?? sameContractScriptsAs,
    );

    expect(
      declared.map(({ name, sameProjectAs, sameContractScriptsAs, ownCommandLabels }) => ({
        name,
        sameProjectAs,
        sameContractScriptsAs,
        ...(sameProjectAs ? { ownCommandLabels } : {}),
      })),
    ).toEqual([
      {
        name: "goal-spa-backend-split",
        sameProjectAs: "production-app-starter",
        sameContractScriptsAs: undefined,
        ownCommandLabels: ["contract:snapshot", "codegen", "contract:verify"],
      },
      {
        name: "goal-internal-tool",
        sameProjectAs: "admin-console-starter",
        sameContractScriptsAs: undefined,
        ownCommandLabels: ["contract:snapshot", "codegen", "contract:verify"],
      },
      {
        name: "lambda-api",
        sameProjectAs: undefined,
        sameContractScriptsAs: "production-app-starter",
      },
      {
        name: "kubernetes-node-api",
        sameProjectAs: undefined,
        sameContractScriptsAs: "production-app-starter",
      },
    ]);
    const byName = new Map(cases.map((smokeCase) => [smokeCase.name, smokeCase]));
    for (const { name, tier, sameProjectAs, sameContractScriptsAs } of declared) {
      for (const source of [sameProjectAs, sameContractScriptsAs]) {
        if (source === undefined) continue;
        expect(names.has(source), `${name} -> ${source}`).toBe(true);
        expect(declared.map((candidate) => candidate.name)).not.toContain(source);
        // A tier run only proves cases of its tier. The publish smoke runs every publish-required case
        // in one run, where any failure already fails the run.
        expect(
          byName.get(source)?.tier === tier ||
            (PUBLISH_REQUIRED_GENERATED_SMOKE_CASES as readonly string[]).includes(source),
          `${name} -> ${source} runs in the same smoke run`,
        ).toBe(true);
      }
      if (sameContractScriptsAs) {
        expect(
          byName.get(sameContractScriptsAs)?.runsBrowserContractDriftCanaries,
          `${name} -> ${sameContractScriptsAs} runs the stale artifact canaries`,
        ).toBe(true);
      }
    }
    expect(
      declared
        .filter(({ sameProjectAs }) => sameProjectAs)
        .every(({ reusedCommandLabels }) => reusedCommandLabels.includes("test")),
    ).toBe(true);
  });

  it("treats a step as proven only by the same command with at least the same checks", () => {
    const build = { label: "build", args: ["build"], paths: ["apps/api-server/dist/index.js"] };

    expect(provesSmokeValidation({ label: "build", args: ["build"] }, build)).toBe(false);
    expect(
      provesSmokeValidation(
        { ...build, label: "Build", paths: [...build.paths, "dist/extra.js"], artifacts: ["dist"] },
        build,
      ),
    ).toBe(true);
    expect(provesSmokeValidation({ ...build, args: ["build", "--prod"] }, build)).toBe(false);
    expect(
      provesSmokeValidation(
        { label: "unit test", args: ["test"] },
        { label: "test", args: ["test"] },
      ),
    ).toBe(false);
    expect(
      provesSmokeValidation(
        { label: "json", args: ["manifest"], json: { path: "a.json", matches: { kind: "app" } } },
        { label: "json", args: ["manifest"], json: { path: "a.json", matches: { kind: "api" } } },
      ),
    ).toBe(false);
  });

  it("keeps contract writers and read-only verifiers in a case whose prepared manifests differ", () => {
    expect(readsPreparedManifests({ label: "codegen", args: ["codegen"] })).toBe(true);
    expect(
      readsPreparedManifests({ label: "Contract snapshot", args: ["contract:snapshot"] }),
    ).toBe(true);
    expect(readsPreparedManifests({ label: "verify", readOnly: true, args: ["verify"] })).toBe(
      true,
    );
    expect(readsPreparedManifests({ label: "test", args: ["test"] })).toBe(false);
    expect(readsPreparedManifests({ label: "build", args: ["build"] })).toBe(false);
  });

  it("reuses proof only when the other case is in the run and its output still matches", () => {
    const candidate = (
      name: string,
      generated: { files: Record<string, string>; contractScripts: string },
      declaration: { sameProjectAs?: string; sameContractScriptsAs?: string } = {},
      preparedManifests = "manifests",
    ) => ({
      smokeCase: { name, ...declaration },
      generated: {
        fingerprint: new Map(Object.entries(generated.files)),
        contractScripts: generated.contractScripts,
      },
      preparedManifests,
    });
    const starterOutput = {
      files: { "package.json": "a", "src/index.ts": "b" },
      contractScripts: "s",
    };
    const starter = candidate("starter", starterOutput);
    const goal = candidate("goal", starterOutput, { sameProjectAs: "starter" });
    const deployment = candidate(
      "deployment",
      { files: { "package.json": "c" }, contractScripts: "s" },
      { sameContractScriptsAs: "starter" },
    );

    expect(resolveSmokeProofReuse([goal, deployment, starter])).toEqual({
      reuse: new Map([
        [
          "goal",
          {
            commandsProvenBy: "starter",
            manifestStepsProven: true,
            driftCanariesProvenBy: undefined,
          },
        ],
        [
          "deployment",
          {
            commandsProvenBy: undefined,
            manifestStepsProven: undefined,
            driftCanariesProvenBy: "starter",
          },
        ],
      ]),
      drifted: [],
    });

    const rewrittenGoal = candidate(
      "goal",
      starterOutput,
      { sameProjectAs: "starter" },
      "rewritten ranges",
    );
    expect(resolveSmokeProofReuse([rewrittenGoal, starter]).reuse.get("goal")).toEqual({
      commandsProvenBy: "starter",
      manifestStepsProven: false,
      driftCanariesProvenBy: undefined,
    });

    const driftedGoal = candidate(
      "goal",
      {
        files: { "package.json": "a", "src/index.ts": "changed", "src/extra.ts": "new" },
        contractScripts: "s",
      },
      { sameProjectAs: "starter" },
    );
    const driftedDeployment = candidate(
      "deployment",
      { files: {}, contractScripts: "rewritten" },
      { sameContractScriptsAs: "starter" },
    );
    expect(resolveSmokeProofReuse([driftedGoal, driftedDeployment, starter])).toEqual({
      reuse: new Map(),
      drifted: [
        { caseName: "goal", source: "starter", differingPaths: ["src/extra.ts", "src/index.ts"] },
        { caseName: "deployment", source: "starter", differingPaths: ["package.json"] },
      ],
    });

    expect(resolveSmokeProofReuse([goal, deployment])).toEqual({ reuse: new Map(), drifted: [] });
  });

  it("treats generated projects as the same when only the name and goal manifest differ", () => {
    const root = mkdtempSync(join(tmpdir(), "croco-smoke-proof-reuse-"));
    const write = (project: string, path: string, content: string) => {
      mkdirSync(dirname(join(root, project, path)), { recursive: true });
      writeFileSync(join(root, project, path), content);
    };
    try {
      for (const project of ["goal-app", "starter-app", "other-app"]) {
        write(
          project,
          "package.json",
          JSON.stringify({
            name: project,
            scripts: {
              build: `echo ${project}`,
              "contract:openapi": `croco-openapi-spec --title "${project} API"`,
              "contract:verify": "pnpm contract:diff",
              "project-map:check": "croco project map --check",
            },
          }),
        );
        write(project, "apps/api/src/index.ts", `export const name = "${project}";\n`);
        write(project, "node_modules/dependency/index.js", project);
      }
      write("goal-app", "croco.app.json", JSON.stringify({ goal: "internal-tool" }));
      write("other-app", "apps/api/src/extra.ts", "export {};\n");

      const fingerprint = (project: string) => [
        ...fingerprintGeneratedProject(join(root, project), project),
      ];
      expect(
        fingerprint("goal-app")
          .map(([path]) => path)
          .sort(),
      ).toEqual(["apps/api/src/index.ts", "package.json"]);
      expect(new Map(fingerprint("goal-app"))).toEqual(new Map(fingerprint("starter-app")));
      expect(new Map(fingerprint("other-app"))).not.toEqual(new Map(fingerprint("starter-app")));
      const contractScripts = readGeneratedContractScripts(join(root, "goal-app"), "goal-app");
      for (const scriptName of ["contract:openapi", "contract:verify", "project-map:check"]) {
        expect(contractScripts).toContain(JSON.stringify(scriptName));
      }
      expect(contractScripts).not.toContain(JSON.stringify("build"));
      expect(contractScripts).not.toContain("goal-app");
      expect(contractScripts).toBe(
        readGeneratedContractScripts(join(root, "starter-app"), "starter-app"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a case that relied on a case that did not pass", () => {
    const reuse = new Map([
      ["goal", { commandsProvenBy: "starter" }],
      ["deployment", { driftCanariesProvenBy: "starter" }],
      ["already-failed", { commandsProvenBy: "starter" }],
    ]);
    const statusOf = (statuses: Record<string, "passed" | "failed">) => (name: string) =>
      statuses[name];

    expect(
      findCasesWithFailedProofSource(
        reuse,
        statusOf({
          goal: "passed",
          deployment: "passed",
          "already-failed": "failed",
          starter: "failed",
        }),
      ),
    ).toEqual([
      { caseName: "goal", failedSource: "starter" },
      { caseName: "deployment", failedSource: "starter" },
    ]);
    expect(
      findCasesWithFailedProofSource(
        reuse,
        statusOf({
          goal: "passed",
          deployment: "passed",
          "already-failed": "failed",
          starter: "passed",
        }),
      ),
    ).toEqual([]);
  });

  it("installs Chromium before browser-backed goal tests", () => {
    const cases = new Map(
      getGeneratedSmokeDependencyCaseInputs().map((smokeCase) => [smokeCase.name, smokeCase]),
    );

    for (const caseName of ["goal-spa-backend-split", "goal-internal-tool"]) {
      const validations = cases.get(caseName)?.validations ?? [];
      const chromiumInstallIndex = validations.findIndex(
        ({ args }) => args?.[0] === "test:browser:install",
      );
      const testIndex = validations.findIndex(({ args }) => args?.[0] === "test");

      expect(chromiumInstallIndex, caseName).toBeGreaterThanOrEqual(0);
      expect(testIndex, caseName).toBeGreaterThan(chromiumInstallIndex);
    }
  });

  it("shares Playwright browsers cache path and optimizes redundant admin-console journeys", () => {
    expect(RESOLVED_PLAYWRIGHT_BROWSERS_PATH).toBeTruthy();
    const cases = new Map(
      getGeneratedSmokeDependencyCaseInputs().map((smokeCase) => [smokeCase.name, smokeCase]),
    );
    const adminCase = cases.get("admin-console-starter");
    const journeyValidation = adminCase?.validations.find(
      ({ label }) => label === "browser journeys",
    );
    expect(journeyValidation?.args).toEqual([
      "test:journey",
      "tests/journeys/plan-release.spec.ts",
    ]);
    expect(journeyValidation?.paths).toEqual(["tests/journeys/plan-release.spec.ts"]);
  });

  it("executes both generated unit test packages for the Meta Vite web smoke case", () => {
    const cases = new Map(
      getGeneratedSmokeDependencyCaseInputs().map((smokeCase) => [smokeCase.name, smokeCase]),
    );
    expect(cases.get("meta-vite-web")?.validations).toContainEqual({
      args: ["test"],
      label: "test",
      packagePath: undefined,
      paths: undefined,
    });

    expect(cases.get("meta-vite-fullstack-workers")?.validations).toContainEqual({
      args: ["test"],
      label: "test",
      packagePath: ["libs", "shared", "utils-env"],
      paths: undefined,
    });
  });

  it("invokes representative Node, Lambda, and Workers host artifacts", () => {
    const cases = new Map(
      getGeneratedSmokeDependencyCaseInputs().map((smokeCase) => [smokeCase.name, smokeCase]),
    );

    expect(cases.get("graphql-lambda-api")?.validations).toContainEqual(
      expect.objectContaining({
        label: "protected GraphQL route smoke",
        packagePath: ["apps", "graphql-api"],
      }),
    );
    expect(cases.get("production-app-starter")?.validations).toContainEqual(
      expect.objectContaining({
        label: "built Node host smoke",
        packagePath: ["apps", "api-server"],
      }),
    );
    expect(cases.get("admin-console-starter")?.validations).toContainEqual(
      expect.objectContaining({
        label: "built Node host smoke",
        packagePath: ["apps", "api-server"],
      }),
    );
    expect(cases.get("meta-vite-fullstack-workers")?.validations).toContainEqual(
      expect.objectContaining({
        label: "api-worker secure fetch smoke",
        packagePath: ["ssr-worker"],
      }),
    );
  });

  it.each([
    "none",
    "legacy-health",
    "full-saas",
    "fake-provider",
    "accepted-webhook",
    "leaked-webhook",
    "leaked-binding",
    "leaked-trace",
    "wrong-request-scope",
  ])("requires bootstrap health and safe unsupported Worker responses (%s)", async (fault) => {
    const validation = getGeneratedSmokeDependencyCaseInputs()
      .find(({ name }) => name === "saas-cloudflare-profile")
      ?.validations.find(({ label }) => label === "Wrangler workerd runtime smoke");
    if (!validation?.args) throw new Error("Missing workerd smoke command");
    expect(validation.args).toEqual(["worker:smoke", "--artifact"]);
    const script = readFileSync(
      new URL(
        "../../packages/create-croco-app/templates/saas/apps/api-server/scripts/worker-smoke.mjs",
        import.meta.url,
      ),
      "utf8",
    );
    let started = 0;
    let stopped = 0;
    const execution = runInNewContext(
      `(async () => { ${script
        .replace('import { createServer } from "node:http";', "")
        .replace('import { unstable_dev } from "wrangler";', "")} })()`,
      {
        createServer,
        Buffer,
        setTimeout,
        clearTimeout,
        process: { argv: ["node", "worker-smoke.mjs", ...validation.args.slice(1)] },
        unstable_dev: async (
          entry: string,
          { vars, bundle }: { vars: Record<string, string>; bundle: boolean },
        ) => {
          expect(entry).toBe("dist/wrangler/worker.js");
          expect(bundle).toBe(false);
          const instance = ++started;
          const endpoint = vars.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
          const authorization = vars.CROCO_WORKER_OTLP_AUTHORIZATION;
          if (instance < 3) {
            expect(endpoint).toBe("");
            expect(authorization).toBe("");
          }
          return {
            fetch: async (
              _url: string,
              options?: { method?: string; headers?: Record<string, string> },
            ) => {
              if (instance === 3) {
                if (!endpoint || !authorization)
                  throw new Error("Missing collector fixture binding");
                const acknowledgement = await fetch(endpoint, {
                  method: "POST",
                  headers: { authorization, "content-type": "application/json" },
                  body: JSON.stringify({
                    resourceSpans: [
                      {
                        scopeSpans: [
                          {
                            spans: [
                              {
                                name: "worker.fetch",
                                attributes: [
                                  { key: "http.response.status_code", value: { intValue: 200 } },
                                  ...(fault === "leaked-trace"
                                    ? [
                                        {
                                          key: "request.url",
                                          value: { stringValue: "private-query" },
                                        },
                                      ]
                                    : []),
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  }),
                });
                await acknowledgement.text();
                return Response.json({
                  fullSaas: false,
                  capabilities: [
                    { capability: "telemetry", state: "configured-production-plugin" },
                  ],
                });
              }
              if (instance === 2)
                return new Response(
                  JSON.stringify({
                    code: "CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED",
                    ...(fault === "leaked-binding" ? { detail: "private-invalid-profile" } : {}),
                  }),
                  { status: 500 },
                );
              if (options?.method === "POST")
                return new Response(
                  JSON.stringify({
                    code: "CROCO_SAAS_PROFILE_CAPABILITY_UNAVAILABLE",
                    ...(fault === "leaked-webhook" ? { detail: "private-worker-binding" } : {}),
                  }),
                  { status: fault === "accepted-webhook" ? 200 : 501 },
                );
              if (fault === "legacy-health")
                return new Response("CROCO_SAAS_PROFILE_RUNTIME_UNAVAILABLE", { status: 500 });
              return Response.json({
                scope: "bootstrap-only",
                requestId:
                  fault === "wrong-request-scope"
                    ? "shared-request-id"
                    : options?.headers?.["x-request-id"],
                fullSaas: fault === "full-saas",
                capabilities: Array.from({ length: fault === "fake-provider" ? 7 : 8 }, () => ({
                  state: "unavailable",
                })),
              });
            },
            stop: async () => {
              stopped++;
            },
          };
        },
      },
    );
    if (fault === "none") await expect(execution).resolves.toBeUndefined();
    else if (fault === "leaked-trace")
      await expect(execution).rejects.toThrow("Invalid Worker OTLP trace");
    else if (fault === "wrong-request-scope")
      await expect(execution).rejects.toThrow("Invalid bootstrap readiness or request scope");
    else await expect(execution).rejects.toThrow();
    expect(stopped).toBe(started);
  });

  it("keeps REST SPA contract canaries selectable in the blocking tier", () => {
    expect(
      GENERATED_SMOKE_MATRIX_CASES.find(({ name }) => name === "rest-spa-contracts")?.tier,
    ).toBe("spine-blocking");
    expect(
      selectGeneratedSmokeMatrixCases(GENERATED_SMOKE_MATRIX_CASES, {
        args: ["rest-spa-contracts"],
      }).cases.map(({ name }) => name),
    ).toEqual(["rest-spa-contracts"]);
  });

  it("classifies every generated smoke case and requires advisory recovery metadata", () => {
    expect(
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "spine-blocking").map(
        ({ name }) => name,
      ),
    ).toEqual([
      "goal-saas-api",
      "goal-spa-backend-split",
      "goal-worker",
      "goal-internal-tool",
      "graphql-lambda-api",
      "trpc-lambda-api",
      "graphql-vite-spa-docker",
      "meta-vite-fullstack-workers",
      "kubernetes-node-api",
      "lambda-api",
      "production-app-starter",
      "saas-golden-path",
      "saas-single-tenant",
      "rest-spa-contracts",
    ]);
    expect(
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "ecosystem-advisory"),
    ).toHaveLength(14);
    const graphqlLambdaApiCase: SmokeMatrixCaseDefinition | undefined =
      GENERATED_SMOKE_MATRIX_CASES.find(({ name }) => name === "graphql-lambda-api");
    expect(graphqlLambdaApiCase?.advisory).toBeUndefined();

    expect(() =>
      assertGeneratedSmokeMatrixContract([
        {
          ...GENERATED_SMOKE_MATRIX_CASES[0],
          advisory: { owner: "", recoveryAction: "recover" },
        },
      ]),
    ).toThrow("requires owner and recoveryAction");
  });

  it("intersects named cases with the selected tier and rejects mismatches", () => {
    const selection = selectGeneratedSmokeMatrixCases(GENERATED_SMOKE_MATRIX_CASES, {
      args: ["--", "--tier", "spine-blocking"],
    });

    expect(selection.cases.map(({ name }) => name)).toEqual([
      "goal-saas-api",
      "goal-spa-backend-split",
      "goal-worker",
      "goal-internal-tool",
      "graphql-lambda-api",
      "trpc-lambda-api",
      "graphql-vite-spa-docker",
      "meta-vite-fullstack-workers",
      "kubernetes-node-api",
      "lambda-api",
      "production-app-starter",
      "saas-golden-path",
      "saas-single-tenant",
      "rest-spa-contracts",
    ]);
    expect(() =>
      selectGeneratedSmokeMatrixCases(GENERATED_SMOKE_MATRIX_CASES, {
        args: ["--tier", "spine-blocking", "blank-basic"],
      }),
    ).toThrow("do not belong to selected tier spine-blocking");
  });

  it("preserves canonical tier state and rebuilds aggregate release status from spine evidence", () => {
    const spine = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "spine-blocking").map(
        ({ name }) => ({
          name,
          status: "passed" as const,
        }),
      ),
      { filteredRun: false, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const firstAdvisory = createGeneratedSmokeMatrixTierReport(
      "ecosystem-advisory",
      [{ name: "blank-basic", status: "failed" }],
      { filteredRun: true, generatedAt: "2026-07-10T00:01:00.000Z" },
    );
    const advisory = createGeneratedSmokeMatrixTierReport(
      "ecosystem-advisory",
      [{ name: "graphql-standalone-api", status: "passed" }],
      {
        filteredRun: true,
        previousReport: firstAdvisory,
        generatedAt: "2026-07-10T00:02:00.000Z",
      },
    );
    const aggregate = createGeneratedSmokeMatrixAggregateReport(
      { "spine-blocking": spine, "ecosystem-advisory": advisory },
      [],
      "2026-07-10T00:03:00.000Z",
    );

    expect(advisory.cases.find(({ name }) => name === "blank-basic")?.status).toBe("failed");
    expect(advisory.cases.find(({ name }) => name === "graphql-standalone-api")?.status).toBe(
      "passed",
    );
    expect(aggregate.release.status).toBe("passed");
    expect(aggregate.status).toBe("failed");
    expect(renderGeneratedSmokeMatrixReport(advisory)).toContain(
      "create-croco-app blank template owner",
    );
    expect(renderGeneratedSmokeMatrixReport(advisory)).toContain(
      "CROCO_GENERATED_SMOKE_CASES=blank-basic pnpm create-croco-app:smoke",
    );
  });

  it("retains an owner and recovery action for tier-level failures", () => {
    const spine = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "spine-blocking").map(
        ({ name }) => ({
          name,
          status: "passed" as const,
        }),
      ),
      {
        filteredRun: true,
        failure: {
          message: "create-croco-app CLI bootstrap failed",
          owner: "create-croco-app release spine owner",
          recoveryAction: "Repair the bootstrap command and rerun the spine tier.",
        },
      },
    );

    expect(spine.status).toBe("failed");
    expect(renderGeneratedSmokeMatrixReport(spine)).toContain(
      "create-croco-app release spine owner",
    );
    expect(renderGeneratedSmokeMatrixReport(spine)).toContain(
      "Repair the bootstrap command and rerun the spine tier.",
    );
  });

  it("treats missing or stale tier reports as pending aggregate evidence", () => {
    const spine = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "spine-blocking").map(
        ({ name }) => ({ name, status: "passed" as const }),
      ),
      { filteredRun: true, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const advisory = createGeneratedSmokeMatrixTierReport(
      "ecosystem-advisory",
      [{ name: "blank-basic", status: "passed" }],
      { filteredRun: true, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const aggregate = createGeneratedSmokeMatrixAggregateReport(
      {
        "spine-blocking": {
          ...spine,
          release: { ...spine.release, status: "pending" },
        },
        "ecosystem-advisory": advisory,
      },
      [],
      "2026-07-10T00:01:00.000Z",
    );

    expect(aggregate.release.status).toBe("pending");
    expect(aggregate.tiers).toContainEqual({ tier: "spine-blocking", status: "pending" });

    const aggregateWithStaleAdvisoryMetadata = createGeneratedSmokeMatrixAggregateReport(
      {
        "spine-blocking": spine,
        "ecosystem-advisory": {
          ...advisory,
          cases: advisory.cases.map((smokeCase) => ({
            ...smokeCase,
            advisory: { ...smokeCase.advisory, owner: "stale owner" },
          })),
        },
      },
      [],
      "2026-07-10T00:02:00.000Z",
    );

    expect(aggregateWithStaleAdvisoryMetadata.tiers).toContainEqual({
      tier: "ecosystem-advisory",
      status: "pending",
    });
  });
});

describe("create-croco-app generated smoke timing", () => {
  function readSmokeSource(): string {
    return readFileSync(
      join(import.meta.dirname, "../create-croco-app-generated-smoke.mts"),
      "utf8",
    );
  }

  function readFunctionSource(source: string, name: string): string {
    return new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(source)?.[0] ?? "";
  }

  it("measures integer durations and rejects clock regressions", () => {
    expect(measureSmokeDurationMs(100.2, 1100.7)).toBe(1001);
    expect(measureSmokeDurationMs(5, 5)).toBe(0);
    expect(() => measureSmokeDurationMs(2000, 1000)).toThrow("finished before it started");
    expect(() => finalizeSmokeCaseTiming([], 1000)).toThrow("requires at least one recorded step");
  });

  it("finalizes case duration from the first step start and keeps each step duration", () => {
    expect(
      finalizeSmokeCaseTiming(
        [
          { label: "generate", status: "passed", startedAt: 1000.4, durationMs: 2500 },
          {
            label: LOCAL_PACKAGE_PREPARATION_STEP_LABEL,
            status: "passed",
            startedAt: 3600,
            durationMs: 45000,
          },
          { label: "install", status: "failed", startedAt: 48700, durationMs: 9000 },
          { label: "browser journeys", status: "pending", startedAt: 57800 },
        ],
        60000.6,
      ),
    ).toEqual({
      durationMs: 59000,
      steps: [
        { label: "generate", status: "passed", durationMs: 2500 },
        { label: LOCAL_PACKAGE_PREPARATION_STEP_LABEL, status: "passed", durationMs: 45000 },
        { label: "install", status: "failed", durationMs: 9000 },
        { label: "browser journeys", status: "pending", durationMs: 2201 },
      ],
    });
  });

  it("routes the case loop, REST SPA path, and unhandled failures through one case timing finalizer", () => {
    const source = readSmokeSource();
    const unhandledFailure = readFunctionSource(source, "recordUnhandledSmokeCaseFailure");
    const restSpa = readFunctionSource(source, "runSpaBeSplitContractSmoke");
    const finalizeCall =
      "caseResult.timing = finalizeSmokeCaseTiming(caseResult.steps, performance.now());";

    expect(source.split(finalizeCall)).toHaveLength(4);
    expect(source.match(/finalizeSmokeCaseTiming\(/g)).toHaveLength(5);
    expect(readFunctionSource(source, "prepareSmokeCase")).toContain(
      "preparation: finalizeSmokeCaseTiming(caseResult.steps, performance.now()),",
    );
    expect(readFunctionSource(source, "applySmokeCaseVerification")).toContain(
      "caseResult.timing = combineGeneratedSmokeCaseTiming(prepared.preparation, verification.timing);",
    );
    expect(readFunctionSource(source, "settleSmokeCaseVerification")).toContain(
      "recordUnhandledSmokeCaseFailure(report, prepared.caseResult, prepared.projectDir, error);",
    );
    expect(
      readFunctionSource(source, "verifyPreparedSmokeCases").match(
        /settleSmokeCaseVerification\(/g,
      ),
    ).toHaveLength(2);
    expect(readFunctionSource(source, "verifyPreparedSmokeCases")).not.toContain(
      "applySmokeCaseVerification(",
    );
    expect(readFunctionSource(source, "verifyPreparedSmokeCaseInWorker")).toContain(
      "if (isTrustedWorkerVerification(exit, verification.status)) return verification;",
    );
    expect(
      source.match(
        /caseResult\.status = "passed";\n\s+caseResult\.timing = finalizeSmokeCaseTiming\(/g,
      ),
    ).toHaveLength(2);
    expect(unhandledFailure).toContain(finalizeCall);
    expect(unhandledFailure).not.toMatch(/\breturn\b/);
    expect(restSpa).toContain(finalizeCall);
    expect(restSpa).toContain(
      "recordUnhandledSmokeCaseFailure(report, caseResult, projectDir, error)",
    );
    expect(readFunctionSource(source, "createSmokeStep")).toContain(
      "startedAt: performance.now(),",
    );
    expect(source).not.toMatch(/\bstep\.status = "(?:passed|failed)"/);
  });

  it("records memoized local package build and pack as a separate preparation step", () => {
    const source = readSmokeSource();
    const preparation = readFunctionSource(source, "prepareLocalWorkspacePackages");
    const journeyStepLabels = GENERATED_SMOKE_JOURNEY_DEFINITIONS.flatMap(({ selectors }) =>
      selectors.flatMap(({ stepLabels }) => stepLabels),
    );

    expect(LOCAL_PACKAGE_PREPARATION_STEP_LABEL).toBe("build and pack local workspace packages");
    expect(journeyStepLabels).not.toContain(LOCAL_PACKAGE_PREPARATION_STEP_LABEL);
    expect(preparation).toContain("createSmokeStep(LOCAL_PACKAGE_PREPARATION_STEP_LABEL)");
    expect(preparation).toContain("getGeneratedSmokeRangeOverrides(");
    expect(preparation).toContain('completeSmokeStep(step, "passed")');
    expect(preparation).toContain(
      "recordSmokeCaseFailure(report, caseResult, step, error, projectDir)",
    );
    expect(source.match(/getGeneratedSmokeRangeOverrides\(/g)).toHaveLength(2);
    expect(source.match(/prepareLocalWorkspacePackages\(/g)).toHaveLength(3);
  });

  it("writes timing only for cases executed in the current run", () => {
    const timing = {
      durationMs: 83_412,
      steps: [
        { label: "generate", status: "passed" as const, durationMs: 2_100 },
        {
          label: LOCAL_PACKAGE_PREPARATION_STEP_LABEL,
          status: "passed" as const,
          durationMs: 61_000,
        },
        { label: "install", status: "passed" as const, durationMs: 20_312 },
      ],
    };
    const previous = createGeneratedSmokeMatrixTierReport(
      "ecosystem-advisory",
      [{ name: "blank-basic", status: "passed", timing }],
      { filteredRun: true, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const advisory = createGeneratedSmokeMatrixTierReport(
      "ecosystem-advisory",
      [
        { name: "graphql-standalone-api", status: "passed", timing },
        { name: "meta-vite-web", status: "pending" },
      ],
      {
        filteredRun: true,
        previousReport: JSON.parse(JSON.stringify(previous)) as unknown,
        generatedAt: "2026-07-10T00:01:00.000Z",
      },
    );
    const casesByName = new Map(advisory.cases.map((smokeCase) => [smokeCase.name, smokeCase]));

    expect(previous.cases.find(({ name }) => name === "blank-basic")).toMatchObject(timing);
    expect(casesByName.get("graphql-standalone-api")).toMatchObject({
      status: "passed",
      durationMs: 83_412,
      steps: timing.steps,
    });
    expect(casesByName.get("blank-basic")?.status).toBe("passed");
    for (const name of ["blank-basic", "meta-vite-web", "admin-console-starter"]) {
      expect(casesByName.get(name), name).not.toHaveProperty("durationMs");
      expect(casesByName.get(name), name).not.toHaveProperty("steps");
    }
    expect(
      isGeneratedSmokeMatrixTierReport(
        JSON.parse(JSON.stringify(advisory)) as unknown,
        "ecosystem-advisory",
      ),
    ).toBe(true);
  });

  it("rejects malformed case timing while accepting reports without timing", () => {
    const withoutTiming = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      [{ name: "rest-spa-contracts", status: "passed" }],
      { filteredRun: true, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const withCaseFields = (fields: Record<string, unknown>): unknown => ({
      ...withoutTiming,
      cases: withoutTiming.cases.map((smokeCase) =>
        smokeCase.name === "rest-spa-contracts" ? { ...smokeCase, ...fields } : smokeCase,
      ),
    });
    const validStep = { label: "install", status: "passed", durationMs: 1_000 };

    expect(isGeneratedSmokeMatrixTierReport(withoutTiming, "spine-blocking")).toBe(true);
    expect(
      isGeneratedSmokeMatrixTierReport(
        withCaseFields({ durationMs: 1_000, steps: [validStep] }),
        "spine-blocking",
      ),
    ).toBe(true);
    for (const fields of [
      { durationMs: -1, steps: [validStep] },
      { durationMs: 1.5, steps: [validStep] },
      { durationMs: "1000", steps: [validStep] },
      { durationMs: 1_000 },
      { steps: [validStep] },
      { durationMs: 1_000, steps: "install" },
      { durationMs: 1_000, steps: [null] },
      { durationMs: 1_000, steps: [{ ...validStep, durationMs: -5 }] },
      { durationMs: 1_000, steps: [{ ...validStep, durationMs: 2.5 }] },
      { durationMs: 1_000, steps: [{ ...validStep, durationMs: "5" }] },
      { durationMs: 1_000, steps: [{ ...validStep, status: "skipped" }] },
      { durationMs: 1_000, steps: [{ ...validStep, label: 7 }] },
    ]) {
      expect(
        isGeneratedSmokeMatrixTierReport(withCaseFields(fields), "spine-blocking"),
        JSON.stringify(fields),
      ).toBe(false);
    }
  });

  it("adds in-memory gate durations to the aggregate and a duration column to tier markdown", () => {
    const caseTiming = {
      durationMs: 1_234,
      steps: [{ label: "generate", status: "passed" as const, durationMs: 1_234 }],
    };
    const spine = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      GENERATED_SMOKE_MATRIX_CASES.filter(({ tier }) => tier === "spine-blocking").map(
        ({ name }) => ({ name, status: "passed" as const, timing: caseTiming }),
      ),
      { filteredRun: false, generatedAt: "2026-07-10T00:00:00.000Z" },
    );
    const persistedSpine = JSON.parse(JSON.stringify(spine)) as unknown;
    const gates = [
      { label: "create-croco-app CLI bootstrap", status: "passed" as const, durationMs: 95_000 },
      { label: "workspace package build", status: "passed" as const, durationMs: 310_000 },
      { label: "strict contract typecheck", status: "failed" as const, durationMs: 42_000 },
      { label: "static misuse check", status: "pending" as const },
    ];
    const aggregate = createGeneratedSmokeMatrixAggregateReport(
      { "spine-blocking": persistedSpine, "ecosystem-advisory": undefined },
      gates,
      "2026-07-10T00:01:00.000Z",
    );
    const advisory = createGeneratedSmokeMatrixTierReport("ecosystem-advisory", [], {
      filteredRun: true,
      generatedAt: "2026-07-10T00:00:00.000Z",
    });

    expect(isGeneratedSmokeMatrixTierReport(persistedSpine, "spine-blocking")).toBe(true);
    expect(aggregate.tiers).toContainEqual({ tier: "spine-blocking", status: "passed" });
    expect(aggregate.release.status).toBe("passed");
    expect(aggregate.gates).toEqual(gates);
    expect(aggregate.cases.find(({ name }) => name === "rest-spa-contracts")).toMatchObject(
      caseTiming,
    );
    expect(renderGeneratedSmokeMatrixReport(spine)).toContain(
      "| Case | Tier | Status | Duration | Advisory owner | Recovery action |",
    );
    expect(renderGeneratedSmokeMatrixReport(spine)).toContain(
      "| `rest-spa-contracts` | spine-blocking | passed | 1.2s | - | - |",
    );
    expect(renderGeneratedSmokeMatrixReport(advisory)).toContain(
      "| `blank-basic` | ecosystem-advisory | pending | - | create-croco-app blank template owner |",
    );
  });
});

describe("create-croco-app generated smoke failure evidence", () => {
  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("retains recovery details and artifact paths in the blocking-tier matrix report", () => {
    const spine = createGeneratedSmokeMatrixTierReport(
      "spine-blocking",
      [
        {
          name: "rest-spa-contracts",
          status: "failed",
          failureEvidence: {
            error: "contract graph drift detected",
            diagnosticCodes: ["CROCO_CONTRACT_DRIFT"],
            recovery: createSmokeRecoverySummary("rest-spa-contracts"),
            classification: classifySmokeFailure({ message: "contract graph drift detected" }),
            artifactBundle: {
              path: "ci-reports/generated-apps/cases/rest-spa-contracts",
              stdoutPath: "ci-reports/generated-apps/cases/rest-spa-contracts/stdout.log",
              stderrPath: "ci-reports/generated-apps/cases/rest-spa-contracts/stderr.log",
              files: [
                "ci-reports/generated-apps/cases/rest-spa-contracts/files/.croco/manifest/routes.json",
              ],
              outputTruncated: true,
            },
          },
        },
      ],
      { filteredRun: true, generatedAt: "2026-07-10T00:00:00.000Z" },
    );

    const rendered = renderGeneratedSmokeMatrixReport(spine);

    expect(spine.cases.find(({ name }) => name === "rest-spa-contracts")?.failureEvidence).toEqual(
      expect.objectContaining({ error: "contract graph drift detected" }),
    );
    expect(rendered).toContain("## Failed Case Recovery");
    expect(rendered).toContain("pnpm create-croco-app:smoke rest-spa-contracts");
    expect(rendered).toContain("ci-reports/generated-apps/cases/rest-spa-contracts/stdout.log");
    expect(rendered).toContain("truncated at 64 MiB");
  });

  it("classifies command output from captured stdout and stderr without assertion text", () => {
    const commandFailure = {
      message:
        "corepack pnpm check failed without expected output: ETIMEDOUT CROCO_EXPECTED_DIAGNOSTIC",
      stdout: "contract validation failed",
      stderr: "CROCO_CONTRACT_DRIFT",
      signal: null,
    };

    expect(extractSmokeCommandDiagnosticCodes(commandFailure)).toEqual(["CROCO_CONTRACT_DRIFT"]);
    expect(classifySmokeCommandFailure(commandFailure)).toEqual({
      kind: "deterministic",
      reason:
        "no transient timeout, network, DNS, socket, fetch, or termination indicator detected",
    });
  });

  it("reads complete Unicode command-output segments", () => {
    const root = createTempRoot();
    const outputPath = join(root, "command-output.log");
    const output = "first line\\nemoji: \\u{1F642}\\nlast line\\n";
    writeFileSync(outputPath, output, "utf8");

    const fileDescriptor = openSync(outputPath, "r");
    try {
      expect(readCommandOutputSegment(fileDescriptor, Buffer.byteLength(output), 0)).toBe(output);
    } finally {
      closeSync(fileDescriptor);
    }
  });

  it("keeps only relevant generated files in a failure artifact bundle", () => {
    const projectDir = createTempRoot();
    writeFile(join(projectDir, "package.json"), "{}\n");
    writeFile(join(projectDir, ".croco/manifest/routes.json"), "{}\n");
    writeFile(
      join(projectDir, "apps/api-server/src/controllers/userSchemas.ts"),
      "export const userSchemas = {};\n",
    );
    writeFile(join(projectDir, "node_modules/example/package.json"), "{}\n");

    const artifactPaths = collectSmokeFailureArtifactFiles(projectDir, "rest-spa-contracts").map(
      (path) => path.slice(projectDir.length + 1),
    );

    expect(shouldIncludeSmokeFailureArtifact("croco-runtime-capability.manifest.json")).toBe(true);
    expect(shouldIncludeSmokeFailureArtifact("node_modules/package/package.json")).toBe(false);
    expect(shouldSkipSmokeArtifactDirectory(".next")).toBe(true);
    expect(artifactPaths).toContain(".croco/manifest/routes.json");
    expect(artifactPaths).toContain("apps/api-server/src/controllers/userSchemas.ts");
    expect(artifactPaths).toContain("package.json");
    expect(artifactPaths).not.toContain("node_modules/example/package.json");
  });
});

function createJourneySourceReport(): GeneratedSmokeJourneySourceReport {
  const step = (
    label: string,
    command: string,
    options: {
      readonly artifacts?: readonly string[];
      readonly diagnosticCodes?: readonly string[];
    } = {},
  ) => ({
    label,
    command,
    artifacts: (options.artifacts ?? []).map((reportRelativePath) => ({ reportRelativePath })),
    status: "passed" as const,
    diagnosticCodes: options.diagnosticCodes ?? [],
  });

  return {
    generatedAt: "2026-07-11T00:00:00.000Z",
    status: "passed",
    gates: [],
    cases: [
      {
        name: "production-app-starter",
        status: "passed",
        recovery: {
          localRerunCommand: "pnpm create-croco-app:smoke production-app-starter",
        },
        steps: [
          step("generate", "node create-croco-app production-app-starter"),
          step("install", "pnpm install"),
          step("dev smoke", "pnpm dev:smoke"),
          step("Contract snapshot", "pnpm contract:snapshot", {
            artifacts: ["artifacts/production-app-starter/contract-graph.snapshot.json"],
          }),
          step("Contract coverage", "pnpm contract:coverage"),
          step("Contract diff", "pnpm contract:diff"),
          step("OpenAPI contract", "pnpm contract:openapi"),
          step("RPC client", "pnpm contract:client"),
          step("DI graph verify", "pnpm di:verify"),
        ],
      },
      {
        name: "graphql-lambda-api",
        status: "passed",
        recovery: { localRerunCommand: "pnpm create-croco-app:smoke graphql-lambda-api" },
        steps: [
          step(
            "protected GraphQL route smoke",
            "pnpm --dir apps/graphql-api exec tsx --eval <lambda-handler-smoke>",
          ),
        ],
      },
      {
        name: "rest-spa-contracts",
        status: "passed",
        recovery: { localRerunCommand: "pnpm create-croco-app:smoke rest-spa-contracts" },
        steps: [
          step("strict Problem declaration canary", "pnpm exec croco-rpc-codegen --check", {
            diagnosticCodes: ["contract-route-missing-problem-response-contract"],
          }),
          step("strict OpenAPI schema canary", "pnpm exec croco-openapi-spec"),
          step("strict RPC schema canary", "pnpm exec croco-rpc-codegen"),
        ],
      },
    ],
  };
}

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "croco-generated-smoke-test-"));
  tempRoots.push(root);
  mkdirSync(join(root, "packages"), { recursive: true });

  return root;
}

function writeGeneratedLintTemplate(
  templatesDir: string,
  template: string,
  options: {
    readonly lintCommand?: string;
    readonly version?: string;
    readonly writeConfig?: boolean;
  } = {},
): void {
  const templateDir = join(templatesDir, template);
  const lintCommand = Object.hasOwn(options, "lintCommand") ? options.lintCommand : "biome lint .";
  mkdirSync(templateDir, { recursive: true });
  writeFileSync(
    join(templateDir, "package.json.hbs"),
    `${JSON.stringify(
      {
        scripts: lintCommand === undefined ? {} : { lint: lintCommand },
        devDependencies: { "@biomejs/biome": options.version ?? "2.3.12" },
      },
      null,
      2,
    )}\n`,
  );
  if (options.writeConfig !== false) {
    writeFileSync(join(templateDir, "biome.json"), "{}\n");
  }
}

function writeWorkspacePackage(
  root: string,
  packageDirName: string,
  packageName: string,
  dependencies: Record<string, string> = {},
): void {
  writeJson(join(root, "packages", packageDirName, "package.json"), {
    name: packageName,
    version: "0.0.0",
    dependencies,
  });
}

function writeGeneratedPackage(
  projectDir: string,
  relativePath: string,
  packageJson: Record<string, unknown>,
): void {
  writeJson(join(projectDir, relativePath), packageJson);
}

function readGeneratedPackage(
  projectDir: string,
  relativePath: string,
): {
  readonly dependencies?: Record<string, string>;
} {
  return JSON.parse(readFileSync(join(projectDir, relativePath), "utf8")) as {
    readonly dependencies?: Record<string, string>;
  };
}

function writeJson(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
