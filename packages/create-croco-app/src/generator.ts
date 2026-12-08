import { execSync, spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  DEFAULT_TENANT_MODEL,
  createTenantModelManifest,
  createTenantModelManifestSchema,
  renderTenantModelPlaybook,
} from "@croco/tenant-core/tenant-model";
import {
  createRuntimeCapabilityManifest,
  stringifyRuntimeCapabilityManifest,
} from "@croco/framework-context";
import type { RuntimeCompositionManifest } from "@croco/framework-context";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import packageRoles from "./data/package-roles.json";
import { renderEnvironmentTemplate } from "./environment-template.js";
import { recordStagingCleanupFailure } from "./generation-failure-evidence.js";
import { createGenerationResult } from "./generation-result.js";
import type { GeneratorOptions } from "./types.js";
import { writeGoalManifest } from "./goals.js";
import { mergeInto } from "./helpers/fs.js";
import { getExternalCrocoPackageRanges } from "./helpers/croco-ranges.js";
import { rewriteExternalCrocoWorkspaceRanges } from "./helpers/manifest-normalizer.js";
import {
  installAgentRules,
  installDocker,
  installFrontendDeploy,
  installGraphqlNextjs,
  installGraphqlStandalone,
  installLambda,
  installMongodb,
  installRedis,
  installSharedUi,
  installTrpcNextjs,
  installTrpcStandalone,
  installUiProfile,
  installWebGraphql,
  installWebTrpc,
} from "./installers/index.js";
import { PnpmCommandProblem } from "./libs/problems/PnpmCommandProblem.js";
import { configureTrpcNextjsDevelopment } from "./installers/trpc-nextjs.js";
import { assertSupportedNodeVersion, writeGeneratedNodeRuntimeContract } from "./node-runtime.js";
import { isSaasPreset, validateResolvedOptions } from "./options.js";
import { getGeneratedAppDependencyRange } from "./package-version.js";
import {
  DEFAULT_SAAS_PROVIDER_PROFILE,
  assertSaasProviderTenantModelCompatibility,
  assertSaasProviderProfileCapabilities,
  createSaasProviderProfileManifest,
  getSaasProviderProfileDefinition,
  getSaasProviderPackageDependencyRange,
  renderGeneratedSaasProviderProfileSource,
  renderSaasDeployNotes,
  renderSaasEnvExample,
  renderSaasSecretsChecklist,
} from "./saas-provider-profiles.js";
import { installKubernetes, writeKubernetesProfileManifest } from "./installers/kubernetes.js";
import { installLambdaApi, writeLambdaApiManifest } from "./installers/lambda-api.js";
import { TEMPLATES_DIR } from "./template-path.js";
import {
  createStagingDirectory,
  publishStagedProject,
  removeOwnedStagingDirectory,
} from "./staging.js";
import type { GenerationResult, GenerationRuntimePlatform } from "./generation-result.js";
import type { SaasProviderProfileManifest } from "./saas-provider-profiles.js";

export type {
  GenerationArtifact,
  GenerationNextStep,
  GenerationResult,
  GenerationRuntimePlatform,
  ResolvedGenerationConfiguration,
} from "./generation-result.js";
export type { AppGoal, GeneratorOptions, TenantModelName } from "./types.js";

export type GeneratorExecutionOptions = {
  readonly outputMode: "human" | "json";
};

const DEFAULT_EXECUTION_OPTIONS: GeneratorExecutionOptions = { outputMode: "human" };

export async function generate(
  targetDir: string,
  options: GeneratorOptions,
  executionOptions: GeneratorExecutionOptions = DEFAULT_EXECUTION_OPTIONS,
): Promise<GenerationResult> {
  assertSupportedNodeVersion();
  validateResolvedOptions(options);

  const resolvedTarget = resolve(targetDir);
  const stagingDir = createStagingDirectory(resolvedTarget);

  try {
    await generateProject(stagingDir, options, executionOptions);
    const result = createGenerationResult(
      resolvedTarget,
      options,
      resolveRuntimeCapabilityPlatform(options),
    );
    publishStagedProject(stagingDir, resolvedTarget);
    return result;
  } catch (primaryError) {
    try {
      removeOwnedStagingDirectory(stagingDir);
    } catch (cleanupError) {
      throw recordStagingCleanupFailure(primaryError, cleanupError);
    }

    throw primaryError;
  }
}

function cloudflareResourceStem(projectName: string): string {
  // Leave room for "-api-worker" in a 63-character resource name.
  const maxLength = 52;
  const normalized = projectName.replace(/_/g, "-").replace(/^-+|-+$/g, "");
  if (normalized === projectName && normalized.length <= maxLength) return normalized;
  const hash = createHash("sha256").update(projectName).digest("hex").slice(0, 8);
  const stem = normalized.slice(0, maxLength - hash.length - 1).replace(/-+$/u, "") || "croco";
  return stem + "-" + hash;
}

async function generateProject(
  targetDir: string,
  options: GeneratorOptions,
  executionOptions: GeneratorExecutionOptions,
): Promise<void> {
  const vars = {
    projectName: options.projectName,
    scope: options.scope,
    crocoPackageRanges: getExternalCrocoPackageRanges(),
  };
  const isLegacyVikeFullstackPreset = options.preset === "ddd-vike-fullstack";

  // Step 2: root workspace baseline + 프리셋 분기
  mergeInto(join(TEMPLATES_DIR, "blank"), targetDir, vars);

  if (options.preset === "saas" || options.preset === "ai-saas") {
    mergeInto(join(TEMPLATES_DIR, "saas"), targetDir, {
      ...vars,
      saasCloudflare: options.saasProviderProfile === "saas-cloudflare",
      cloudflareResourceStem: cloudflareResourceStem(options.projectName),
    });
    if (
      options.preset === "saas" &&
      options.saasProviderProfile === DEFAULT_SAAS_PROVIDER_PROFILE &&
      (options.tenantModel === DEFAULT_TENANT_MODEL || options.tenantModel === "single")
    ) {
      mergeInto(join(TEMPLATES_DIR, "saas-node-postgres-contracts"), targetDir, vars);
      if (options.tenantModel === "single") {
        mergeInto(join(TEMPLATES_DIR, "saas-single-tenant-contracts"), targetDir, vars);
      }
      sortScaffoldProjectMap(targetDir);
    }
    if (options.preset === "ai-saas") {
      mergeInto(join(TEMPLATES_DIR, "ai-saas"), targetDir, vars);
    }
    writeSaasProviderProfileArtifacts(targetDir, options);
    if (options.agentRules) {
      installAgentRules(targetDir, vars);
    }
    await finalize(targetDir, options, executionOptions);
    return;
  }

  if (options.preset === "production-app" || options.preset === "admin-console") {
    mergeInto(join(TEMPLATES_DIR, "spa-be-split"), targetDir, vars);
    if (options.preset === "admin-console") {
      mergeInto(join(TEMPLATES_DIR, "admin-console"), targetDir, vars);
    }
    if (options.backendDeploy === "kubernetes") {
      installKubernetes(targetDir, vars);
    } else if (options.backendDeploy === "lambda") {
      installLambdaApi(targetDir, vars);
    }
    sortScaffoldProjectMap(targetDir);
    if (options.agentRules) {
      installAgentRules(targetDir, vars);
    }
    await finalize(targetDir, options, executionOptions);
    return;
  }

  if (options.preset !== "blank") {
    mergeInto(join(TEMPLATES_DIR, "base-ddd"), targetDir, {
      ...vars,
      drizzleOrmRange: getGeneratedAppDependencyRange("drizzle-orm"),
      opennext: options.frontendDeploy === "opennext",
    });
  }

  // 이하 단계들은 blank preset에서는 스킵
  if (options.preset === "blank") {
    if (options.agentRules) {
      installAgentRules(targetDir, vars);
    }
    await finalize(targetDir, options, executionOptions);
    return;
  }

  // Step 3: API + hosting installer
  if (!isLegacyVikeFullstackPreset) {
    if (options.api === "graphql") {
      if (options.apiHosting === "standalone") {
        installGraphqlStandalone(targetDir, vars);
      } else {
        installGraphqlNextjs(targetDir, vars);
      }
    } else if (options.api === "trpc") {
      if (options.apiHosting === "standalone") {
        installTrpcStandalone(targetDir, vars);
      } else {
        installTrpcNextjs(targetDir, vars);
      }
    }
  }

  // Step 4: shared/ui (standalone fullstack or nextjs hosting에서 웹앱 있을 때)
  const hasWebApps = options.webApps.length > 0;
  if (!isLegacyVikeFullstackPreset && hasWebApps && options.preset === "ddd-fullstack") {
    if (options.ui === undefined) {
      installSharedUi(targetDir, vars);
    }
  }

  // Step 5: web addon (standalone hosting + web apps)
  const frontendDeployOwnsWebApp = frontendDeployOwnsWebAppFor(options.frontendDeploy);
  if (
    !isLegacyVikeFullstackPreset &&
    options.apiHosting === "standalone" &&
    hasWebApps &&
    !frontendDeployOwnsWebApp
  ) {
    for (const webAppName of options.webApps) {
      if (options.api === "graphql") {
        installWebGraphql(targetDir, webAppName, vars);
      } else if (options.api === "trpc") {
        installWebTrpc(targetDir, webAppName, vars);
      }
    }
  }

  // Step 6: backend deploy
  if (!isLegacyVikeFullstackPreset) {
    if (options.backendDeploy === "docker") {
      installDocker(targetDir, {
        ...vars,
        api: options.api,
        ...(options.frontendDeploy === undefined ? {} : { frontendDeploy: options.frontendDeploy }),
        webApps: options.webApps,
      });
    } else if (options.backendDeploy === "lambda") {
      installLambda(targetDir, { ...vars, api: options.api });
    }
  }

  // Step 7: frontend deploy
  if (options.frontendDeploy === "cloudflare-meta-vite" && isLegacyVikeFullstackPreset) {
    installFrontendDeploy(targetDir, undefined, {
      ...vars,
      preset: options.preset,
      frontendDeploy: options.frontendDeploy,
    });
  } else if (options.frontendDeploy && hasWebApps) {
    for (const webAppName of options.webApps) {
      installFrontendDeploy(targetDir, webAppName, {
        ...vars,
        preset: options.preset,
        frontendDeploy: options.frontendDeploy,
      });
      if (options.frontendDeploy === "vite-spa" && options.ui !== undefined) {
        installUiProfile(targetDir, webAppName, {
          ...vars,
          frontendDeploy: options.frontendDeploy,
          ui: options.ui,
        });
      }
    }
  }

  if (!isLegacyVikeFullstackPreset && options.api === "trpc" && options.apiHosting === "nextjs") {
    configureTrpcNextjsDevelopment(targetDir);
  }

  // Step 8: DB addons
  if (options.db.includes("mongodb")) {
    installMongodb(targetDir, vars);
  }
  if (options.db.includes("redis")) {
    installRedis(targetDir, vars);
  }

  // Step 9: agent-rules
  if (options.agentRules) {
    installAgentRules(targetDir, vars);
  }

  await finalize(targetDir, options, executionOptions);
}

function writeSaasProviderProfileArtifacts(
  targetDir: string,
  options: Extract<GeneratorOptions, { preset: "saas" | "ai-saas" }>,
): void {
  const profile = getSaasProviderProfileDefinition(options.saasProviderProfile);
  const tenantModel = options.tenantModel;
  assertSaasProviderProfileCapabilities(profile);
  assertSaasProviderTenantModelCompatibility(profile, tenantModel);

  const manifest = createSaasProviderProfileManifest(profile, tenantModel);
  const tenantModelManifest = createTenantModelManifest(tenantModel);
  const tenantModelSchema = createTenantModelManifestSchema();
  const tenantModelPlaybook = renderTenantModelPlaybook(tenantModelManifest);
  const providerProfileDocs = renderSaasDeployNotes(manifest);
  const providerEnvExample = renderSaasEnvExample(manifest);
  const providerSecretsChecklist = renderSaasSecretsChecklist(manifest);
  const docsDir = join(targetDir, "docs");
  const apiServerSrcDir = join(targetDir, "apps", "api-server", "src");

  mkdirSync(docsDir, { recursive: true });
  writeFileSync(
    join(targetDir, "croco-saas-profile.manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(
    join(targetDir, "croco-tenant-model.manifest.json"),
    `${JSON.stringify(tenantModelManifest, null, 2)}\n`,
  );
  writeFileSync(
    join(targetDir, "croco-tenant-model.schema.json"),
    `${JSON.stringify(tenantModelSchema, null, 2)}\n`,
  );
  writeFileSync(
    join(targetDir, "croco-runtime-policy.manifest.json"),
    `${JSON.stringify(createRuntimePolicyManifest(manifest), null, 2)}\n`,
  );
  writeFileSync(
    join(targetDir, "croco.arch.json"),
    `${JSON.stringify(createArchitecturePolicyManifest(options), null, 2)}\n`,
  );
  writeFileSync(join(targetDir, ".env.example"), providerEnvExample);
  writeFileSync(join(docsDir, "provider-profile.md"), providerProfileDocs);
  writeFileSync(join(docsDir, "tenant-model-playbook.md"), tenantModelPlaybook);
  writeFileSync(join(docsDir, "secrets-checklist.md"), providerSecretsChecklist);
  writeFileSync(
    join(apiServerSrcDir, "generatedSaasProviderProfile.ts"),
    renderGeneratedSaasProviderProfileSource({
      manifest,
      providerProfileDocs,
      providerEnvExample,
      providerSecretsChecklist,
    }),
  );
  writeFileSync(
    join(apiServerSrcDir, "generatedTenantModel.ts"),
    [
      `export const generatedTenantModelManifest = ${JSON.stringify(tenantModelManifest, null, 2)} as const;`,
      `export const generatedTenantModelManifestSchema = ${JSON.stringify(tenantModelSchema, null, 2)} as const;`,
      `export const generatedTenantModelPlaybook = ${JSON.stringify(tenantModelPlaybook)} as const;`,
      "",
    ].join("\n"),
  );
  writeSaasProviderPackageDependencies(targetDir, manifest);
}

function createRuntimePolicyManifest(
  manifest: SaasProviderProfileManifest,
): Record<string, unknown> {
  return {
    schemaVersion: "croco.runtime-policy/v1",
    runtime: {
      platform: manifest.profile.runtimeTarget,
      source: {
        file: "croco-saas-profile.manifest.json",
        symbol: manifest.profile.name,
      },
    },
    table: {
      plans: [],
    },
  };
}

function createArchitecturePolicyManifest(options: GeneratorOptions): Record<string, unknown> {
  return {
    schemaVersion: "croco.architecture-policy/v1",
    policyName: `${options.projectName}-generated-app`,
    packageRoots: ["apps", "libs"],
    include: [
      "apps/*/src/**/*.ts",
      "apps/*/src/**/*.tsx",
      "libs/shared/*/src/**/*.ts",
      "libs/shared/*/src/**/*.tsx",
    ],
    ignore: [
      "apps/*/src/**/__tests__/**",
      "apps/*/src/**/tests/**",
      "apps/*/src/**/*.spec.ts",
      "apps/*/src/**/*.spec.tsx",
      "apps/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.tsx",
      "libs/shared/*/src/**/__tests__/**",
      "libs/shared/*/src/**/tests/**",
      "libs/shared/*/src/**/*.spec.ts",
      "libs/shared/*/src/**/*.spec.tsx",
      "libs/shared/*/src/**/*.test.ts",
      "libs/shared/*/src/**/*.test.tsx",
    ],
    packageGroups: Object.fromEntries(
      ["kernel", "contracts", "plugins", "profiles", "tooling", "application"].map((role) => [
        role,
        {
          packages: [
            ...Object.entries(packageRoles)
              .filter(([, assigned]) => assigned === role)
              .map(([name]) => name),
            ...(role === "contracts" ? [`${options.scope}/provider-rpc`] : []),
          ],
          ...(role === "application" ? { paths: ["apps/*"] } : {}),
          ...(role === "plugins" ? { paths: ["libs/shared/provider-*"] } : {}),
        },
      ]),
    ),
    rules: {
      forbiddenImports: [
        {
          id: "generated-contract-plugin-boundary",
          from: { groups: ["kernel", "contracts"] },
          to: { groups: ["plugins"] },
          message: "Kernel and Contracts cannot import concrete Plugins.",
          recovery:
            "Move concrete implementation imports into a Plugin or application composition.",
        },
      ],
      allowedGroupImports: [
        {
          id: "generated-app-layer-edges",
          description:
            "Generated app packages can depend on Croco contracts, selected adapters, and the generated provider-rpc contract, but provider packages must not import app entrypoints.",
          fromGroups: ["application"],
          allowGroups: ["kernel", "contracts", "plugins", "profiles", "tooling"],
          allowPackages: [`${options.scope}/provider-rpc`],
          allowExternal: true,
          message:
            "Generated app entrypoints can import Croco contracts, selected adapters, and provider-rpc only.",
          recovery:
            "Move shared provider code into libs/shared and expose app-facing types through the provider-rpc package.",
        },
        {
          id: "generated-provider-layer-edges",
          fromGroups: ["plugins", "contracts"],
          allowGroups: ["kernel", "contracts", "plugins", "tooling"],
          allowExternal: true,
          message: "Generated provider packages cannot import app entrypoints.",
          recovery:
            "Keep provider packages reusable by composing Croco contracts, Plugins, tooling, and external SDKs.",
        },
      ],
      publicEntrypoints: {
        id: "generated-app-public-entrypoints",
        description:
          "Generated app packages import declared package entrypoints instead of source internals.",
        includePackages: ["@croco/*", `${options.scope}/*`],
        ignoreImports: [
          {
            paths: [
              "apps/*/src/**/__tests__/**",
              "apps/*/src/**/tests/**",
              "apps/*/src/**/*.spec.ts",
              "apps/*/src/**/*.spec.tsx",
              "apps/*/src/**/*.test.ts",
              "apps/*/src/**/*.test.tsx",
              "libs/shared/*/src/**/__tests__/**",
              "libs/shared/*/src/**/tests/**",
              "libs/shared/*/src/**/*.spec.ts",
              "libs/shared/*/src/**/*.spec.tsx",
              "libs/shared/*/src/**/*.test.ts",
              "libs/shared/*/src/**/*.test.tsx",
            ],
            specifiers: ["@croco/*/src/**", `${options.scope}/*/src/**`],
          },
        ],
        message: "Generated app code must import declared public package entrypoints.",
        recovery:
          "Export the required type or runtime surface from the package entrypoint before consuming it.",
      },
    },
  };
}

function writeSaasProviderPackageDependencies(
  targetDir: string,
  manifest: SaasProviderProfileManifest,
): void {
  const packageJsonPath = join(targetDir, "apps", "api-server", "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    main?: string;
    type?: string;
    scripts?: Record<string, string>;
  };
  const dependencies = packageJson.dependencies ?? {};
  const devDependencies = packageJson.devDependencies ?? {};
  const developmentPackages = new Set(
    manifest.composition.plugins.flatMap(
      (pluginDefinition) => pluginDefinition.developmentPackages ?? [],
    ),
  );

  for (const packageName of [...manifest.packages, ...manifest.tenantModel.requiredPackages]) {
    if (developmentPackages.has(packageName)) {
      delete dependencies[packageName];
      devDependencies[packageName] ??= getSaasProviderPackageDependencyRange(packageName);
    } else {
      dependencies[packageName] ??= getSaasProviderPackageDependencyRange(packageName);
    }
  }
  packageJson.dependencies = dependencies;
  packageJson.devDependencies = devDependencies;
  const hostArtifact = SAAS_HOST_ARTIFACTS[manifest.profile.runtimeTarget];
  packageJson.main = hostArtifact.entry;
  const scripts: Record<string, string> = { ...packageJson.scripts, build: hostArtifact.build };
  delete scripts["dev"];
  if (manifest.profile.runtimeTarget === "node") {
    scripts["dev"] = "tsx watch src/index.ts";
  } else if (manifest.profile.runtimeTarget === "cloudflare-workers") {
    // The ESM-only native Host and decorated services must share one metadata module identity.
    packageJson.type = "module";
    scripts["worker:crons:write"] = "tsx scripts/worker-crons.ts --write";
    scripts["worker:crons:check"] = "tsx scripts/worker-crons.ts";
    scripts["di:generate"] =
      "tsx scripts/generate-di.ts --worker-tooling && pnpm worker:crons:check";
    scripts["dev:worker"] = "pnpm di:generate && wrangler dev --config wrangler.toml";
    scripts["build:worker"] =
      "pnpm di:generate && wrangler deploy --dry-run --outdir dist/wrangler";
    scripts["worker:smoke"] = "pnpm di:generate && node scripts/worker-smoke.mjs";
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      wrangler: "^4.73.0",
      "smol-toml": "1.7.0",
    };
  }
  packageJson.scripts = scripts;
  writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);

  writeSaasRootHostScripts(targetDir, manifest.profile.runtimeTarget);

  for (const artifact of Object.values(SAAS_HOST_ARTIFACTS)) {
    if (artifact.source !== hostArtifact.source) {
      rmSync(join(targetDir, "apps", "api-server", "src", artifact.source), { force: true });
    }
  }
  if (manifest.profile.runtimeTarget !== "node") {
    rmSync(join(targetDir, "apps", "api-server", "src", "tests", "node-lifecycle.spec.ts"), {
      force: true,
    });
  }
  if (manifest.profile.runtimeTarget !== "cloudflare-workers") {
    for (const path of [
      "worker.di.config.ts",
      "tsup.worker.config.ts",
      "worker-crons.manifest.json",
      "scripts/worker-crons.ts",
      "src/workerScheduling.ts",
      "src/workerTasks.ts",
    ]) {
      rmSync(join(targetDir, "apps", "api-server", path), { force: true });
    }
    rmSync(join(targetDir, "apps", "api-server", "src", "worker"), {
      recursive: true,
      force: true,
    });
    rmSync(join(targetDir, "apps", "api-server", "scripts", "worker-smoke.mjs"), { force: true });
    rmSync(join(targetDir, "apps", "api-server", "src", "tests", "WorkerBootstrap.spec.ts"), {
      force: true,
    });
    rmSync(join(targetDir, "apps", "api-server", "wrangler.toml"), { force: true });
  }
}

function writeSaasRootHostScripts(
  targetDir: string,
  runtimeTarget: SaasProviderProfileManifest["profile"]["runtimeTarget"],
): void {
  const packageJsonPath = join(targetDir, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const scripts: Record<string, string> = {
    ...packageJson.scripts,
    "build:api": "pnpm --filter ./apps/api-server build",
  };

  if (runtimeTarget === "node") {
    packageJson.scripts = scripts;
  } else if (runtimeTarget === "lambda") {
    delete scripts["dev:api"];
    scripts["build:lambda"] = "pnpm --filter ./apps/api-server build";
    packageJson.scripts = scripts;
  } else {
    delete scripts["dev:api"];
    scripts["dev:worker"] = "pnpm --filter ./apps/api-server dev:worker";
    scripts["build:worker"] = "pnpm --filter ./apps/api-server build:worker";
    scripts["worker:smoke"] = "pnpm --filter ./apps/api-server worker:smoke";
    scripts["worker:crons:write"] = "pnpm --filter ./apps/api-server worker:crons:write";
    scripts["worker:crons:check"] = "pnpm --filter ./apps/api-server worker:crons:check";
    packageJson.scripts = scripts;
  }

  writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
}

const SAAS_HOST_ARTIFACTS = {
  node: {
    source: "index.ts",
    entry: "./src/index.ts",
    build: "pnpm di:generate && tsup src/index.ts --format esm,cjs --clean --dts",
  },
  lambda: {
    source: "lambda.ts",
    entry: "./src/lambda.ts",
    build: "pnpm di:generate && tsup src/lambda.ts --format cjs --clean --dts",
  },
  "cloudflare-workers": {
    source: "worker.ts",
    entry: "./src/worker.ts",
    build: "pnpm di:generate && tsup --config tsup.worker.config.ts",
  },
} as const;

function sortScaffoldProjectMap(targetDir: string): void {
  const path = join(targetDir, "croco.project-map.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as {
    packageGraph: {
      packages: {
        name: string;
        path: string;
        dependencies: { name: string; kind: string }[];
      }[];
    };
    entrypoints: { kind: string; id: string; packageName?: string }[];
  };
  const compareStrings = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0;

  manifest.packageGraph.packages.sort(
    (left, right) => compareStrings(left.name, right.name) || compareStrings(left.path, right.path),
  );
  for (const pkg of manifest.packageGraph.packages) {
    pkg.dependencies.sort(
      (left, right) =>
        compareStrings(left.name, right.name) || compareStrings(left.kind, right.kind),
    );
  }
  manifest.entrypoints.sort(
    (left, right) =>
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.id, right.id) ||
      compareStrings(left.packageName ?? "", right.packageName ?? ""),
  );
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function finalize(
  targetDir: string,
  options: GeneratorOptions,
  executionOptions: GeneratorExecutionOptions,
): Promise<void> {
  rewriteExternalCrocoWorkspaceRanges(targetDir);
  const saasPreset = isSaasPreset(options.preset);
  writeGeneratedNodeRuntimeContract(targetDir);
  writeGoalManifest(targetDir, options);
  writeRuntimeCapabilityManifest(targetDir, options);

  if (!saasPreset) {
    const scaffold =
      options.preset === "blank"
        ? "blank"
        : options.preset === "production-app"
          ? "production-app"
          : options.preset === "admin-console"
            ? "admin-console"
            : "ddd";
    const hasWebApps = options.webApps.length > 0;
    const frontendDeployOwnsWebApp = frontendDeployOwnsWebAppFor(options.frontendDeploy);
    const nextjsApiClient =
      options.preset === "ddd-fullstack" &&
      hasWebApps &&
      (options.apiHosting === "nextjs" || !frontendDeployOwnsWebApp);

    writeFileSync(
      join(targetDir, ".env.example"),
      renderEnvironmentTemplate({
        scaffold,
        graphqlAuth:
          options.preset !== "ddd-vike-fullstack" &&
          options.api === "graphql" &&
          options.apiHosting === "standalone",
        nextjsApiClient,
        viteApiClient: options.frontendDeploy === "vite-spa" && hasWebApps,
        nodeRscWebApp: options.frontendDeploy === "node-meta-vite-rsc" && hasWebApps,
        workerRuntime:
          options.preset === "ddd-vike-fullstack" &&
          options.frontendDeploy === "cloudflare-meta-vite",
      }),
    );
  }

  if (options.backendDeploy === "kubernetes") {
    writeKubernetesProfileManifest(targetDir);
  } else if (options.preset === "production-app" && options.backendDeploy === "lambda") {
    writeLambdaApiManifest(targetDir);
  }

  // Step 10: git init
  if (options.initGit) {
    execSync("git init", { cwd: targetDir, stdio: "ignore" });
  }

  // Step 11: pnpm install
  if (options.installDeps) {
    await installPnpmDependencies(targetDir, executionOptions);
  }
}

function writeRuntimeCapabilityManifest(targetDir: string, options: GeneratorOptions): void {
  const platform = resolveRuntimeCapabilityPlatform(options);
  const manifest = createRuntimeCapabilityManifest(platform, {
    composition: createGeneratedRuntimeComposition(options, platform),
  });

  writeFileSync(
    join(targetDir, "croco-runtime-capability.manifest.json"),
    stringifyRuntimeCapabilityManifest(manifest),
  );
}

function createGeneratedRuntimeComposition(
  options: GeneratorOptions,
  platform: GenerationRuntimePlatform,
): RuntimeCompositionManifest<GenerationRuntimePlatform> {
  const transports = createGeneratedTransportManifest(options);

  if (options.preset === "blank") {
    return {
      host: { platform, lifecycle: "process" },
      transports,
      buildTarget: { name: "workspace" },
    };
  }

  if (isSaasPreset(options.preset)) {
    const hostPackage =
      platform === "node"
        ? "@croco/preset-node"
        : platform === "lambda"
          ? "@croco/preset-lambda"
          : "@croco/preset-cloudflare";
    const lifecycle =
      platform === "node" ? "process" : platform === "lambda" ? "invocation" : "fetch";
    const format = platform === "node" ? "dual" : platform === "lambda" ? "cjs" : "esm";
    const name =
      platform === "node"
        ? "node-application"
        : platform === "lambda"
          ? "lambda-function"
          : "cloudflare-worker";

    return {
      host: { platform, lifecycle, packageName: hostPackage },
      transports,
      buildTarget: {
        name,
        format,
        outputDirectory: "apps/api-server/dist",
        ...(platform === "cloudflare-workers"
          ? { constraints: ["cloudflare-nodejs-compat", "web-standard-apis"] }
          : {}),
      },
    };
  }

  if (options.preset === "ddd-vike-fullstack") {
    return {
      host: {
        platform: "cloudflare-workers",
        lifecycle: "fetch",
        packageName: "@croco/preset-cloudflare",
      },
      transports,
      buildTarget: {
        name: "cloudflare-workers-workspace",
        format: "esm",
        constraints: ["cloudflare-nodejs-compat", "web-standard-apis"],
      },
    };
  }

  if (options.preset === "production-app" && platform === "lambda") {
    return {
      host: { platform, lifecycle: "invocation", packageName: "@croco/preset-lambda" },
      transports,
      buildTarget: {
        name: "lambda-function",
        format: "cjs",
        outputDirectory: "apps/api-server/dist",
      },
    };
  }

  if (options.preset === "production-app" || options.preset === "admin-console") {
    return {
      host: { platform: "node", lifecycle: "process", packageName: "@croco/preset-node" },
      transports,
      buildTarget: {
        name: options.backendDeploy === "kubernetes" ? "node-container" : "node-application",
        ...(options.backendDeploy === "kubernetes"
          ? { constraints: ["container-image", "kubernetes"] }
          : {}),
        format: "cjs",
        outputDirectory: "apps/api-server/dist",
      },
    };
  }

  if (options.apiHosting === "nextjs") {
    return {
      host: { platform: "node", lifecycle: "process", packageName: "next" },
      transports,
      buildTarget: {
        name: "nextjs-application",
        outputDirectory: "apps/web/.next",
      },
    };
  }

  const apiDirectory = options.api === "graphql" ? "apps/graphql-api" : "apps/api";
  const hostPackage =
    options.api === "graphql" && platform === "lambda"
      ? "@as-integrations/aws-lambda"
      : options.api === "graphql"
        ? "@apollo/server"
        : "@trpc/server";

  if (platform === "lambda") {
    return {
      host: { platform, lifecycle: "invocation", packageName: hostPackage },
      transports,
      buildTarget: {
        name: "lambda-function",
        format: "cjs",
        outputDirectory: `${apiDirectory}/dist`,
      },
    };
  }

  return {
    host: { platform: "node", lifecycle: "process", packageName: hostPackage },
    transports,
    buildTarget: {
      name: options.backendDeploy === "docker" ? "node-container" : "node-application",
      format: "cjs",
      outputDirectory: `${apiDirectory}/dist`,
      ...(options.backendDeploy === "docker" ? { constraints: ["container-image"] } : {}),
    },
  };
}

function createGeneratedTransportManifest(
  options: GeneratorOptions,
): RuntimeCompositionManifest["transports"] {
  if (
    options.preset === "blank" ||
    (isSaasPreset(options.preset) && options.saasProviderProfile === "saas-cloudflare")
  ) {
    return [];
  }

  if (
    isSaasPreset(options.preset) ||
    options.preset === "production-app" ||
    options.preset === "admin-console" ||
    options.preset === "ddd-vike-fullstack"
  ) {
    return [{ protocol: "http", packageName: "@croco/transports-http" }];
  }

  if (options.api === "graphql") {
    return [{ protocol: "graphql", packageName: "@apollo/server" }];
  }

  return [{ protocol: "rpc", packageName: "@trpc/server" }];
}

function resolveRuntimeCapabilityPlatform(options: GeneratorOptions): GenerationRuntimePlatform {
  if (options.saasProviderProfile) {
    return getSaasProviderProfileDefinition(options.saasProviderProfile).runtimeTarget;
  }

  if (options.backendDeploy === "lambda") {
    return "lambda";
  }

  if (options.preset === "ddd-vike-fullstack") {
    return "cloudflare-workers";
  }

  return "node";
}

async function installPnpmDependencies(
  targetDir: string,
  executionOptions: GeneratorExecutionOptions,
): Promise<void> {
  await runPnpmCommand(
    "availability-check",
    "pnpm --version",
    targetDir,
    executionOptions,
    "ignore",
  );
  await runPnpmCommand(
    "dependency-install",
    "pnpm install --no-frozen-lockfile",
    targetDir,
    executionOptions,
    "inherit",
  );
  await runPnpmCommand(
    "lockfile-validation",
    "pnpm install --lockfile-only --frozen-lockfile",
    targetDir,
    executionOptions,
    "inherit",
  );
}

function runPnpmCommand(
  stage: ConstructorParameters<typeof PnpmCommandProblem>[0],
  command: string,
  targetDir: string,
  executionOptions: GeneratorExecutionOptions,
  humanStdio: "ignore" | "inherit",
): Promise<void> {
  const jsonMode = executionOptions.outputMode === "json";
  const spawnOptions: SpawnOptions = {
    cwd: targetDir,
    shell: true,
    stdio: jsonMode ? ["ignore", "ignore", "ignore"] : ["ignore", humanStdio, humanStdio],
  };

  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, spawnOptions);
    let settled = false;

    child.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      rejectCommand(new PnpmCommandProblem(stage, command, error));
    });

    child.once("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;

      if (code === 0) {
        resolveCommand();
        return;
      }

      const exitDetail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      rejectCommand(
        new PnpmCommandProblem(stage, command, new Error(`${command} failed with ${exitDetail}`)),
      );
    });
  });
}

// These profiles generate the whole web app, so the API-specific web addon is
// not installed next to them.
function frontendDeployOwnsWebAppFor(frontendDeploy: GeneratorOptions["frontendDeploy"]): boolean {
  return (
    frontendDeploy === "cloudflare-meta-vite" ||
    frontendDeploy === "node-meta-vite-rsc" ||
    frontendDeploy === "vite-spa"
  );
}
