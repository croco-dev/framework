import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";

import { INFRASTRUCTURE_PROFILE_SCENARIOS } from "./create-croco-app-generated-smoke-infrastructure-scenarios.mts";
import type { InfrastructureProfileScenario } from "./create-croco-app-generated-smoke-infrastructure-scenarios.mts";

const RUNTIME_MANIFEST = "croco-runtime-capability.manifest.json";

type SmokeStep = {
  readonly label: string;
  readonly status: string;
  readonly command?: string;
  readonly expectFailure?: boolean;
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readManifest(directory: string, path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(join(directory, path), "utf8"));
  if (!object(value)) throw new Error(`Invalid generated manifest: ${path}`);
  return value;
}

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function assertCoveredConfiguration(
  id: InfrastructureProfileScenario["id"],
  directory: string,
  deployment: Record<string, unknown>,
): void {
  const uncovered = (detail: string): never => {
    throw new Error(`INFRA_PROFILE_COVERAGE_REQUIRED: ${id}: ${detail}`);
  };
  switch (id) {
    case "kubernetes-node-api": {
      const requirements = readManifest(directory, "croco-infrastructure-requirements.json");
      const plan = readManifest(directory, "croco-infrastructure-bindings.json");
      if (
        requirements.schemaVersion !== "croco.infrastructure-requirements/v1" ||
        requirements.runtime !== "node" ||
        !empty(requirements.resources) ||
        !empty(plan.bindings)
      ) {
        uncovered("the Docker fixture does not exercise external resource bindings");
      }
      break;
    }
    case "lambda-api": {
      const template = readManifest(directory, "lambda/template.json");
      const resources = template.Resources;
      const fn = object(resources) ? resources.ApiFunction : undefined;
      const properties = object(fn) ? fn.Properties : undefined;
      const events = object(properties) ? properties.Events : undefined;
      const api = object(events) ? events.Api : undefined;
      const route = object(api) && object(api.Properties) ? api.Properties : undefined;
      if (
        !object(properties) ||
        properties.Handler !== "dist/lambda.handler" ||
        properties.CodeUri !== "../dist/lambda-package/" ||
        !object(events) ||
        Object.keys(events).length !== 1 ||
        !object(api) ||
        api.Type !== "HttpApi" ||
        route?.PayloadFormatVersion !== "2.0"
      ) {
        uncovered("the packaged invocation fixture only sends API Gateway HTTP events");
      }
      if (
        (route?.Method !== "ANY" && route?.Method !== "GET") ||
        typeof route.Path !== "string" ||
        !/^\/\{[a-zA-Z0-9_]+\+\}$/.test(route.Path)
      ) {
        uncovered(
          "the SAM route must handle GET /users and GET /users/missing via the single root greedy route",
        );
      }
      if (
        !isDeepStrictEqual(deployment.capabilities, {
          http: "configured",
          telemetry: "configured-opt-in",
          persistence: "process-local",
          auth: "gateway-iam",
          queue: "unsupported",
          scheduler: "unsupported",
          deadLetterQueue: "not-applicable-synchronous-http",
        })
      )
        uncovered("deployment capability claims changed without corresponding invocation evidence");
      break;
    }
    case "saas-cloudflare-profile": {
      const wrangler = parse(
        readFileSync(join(directory, "apps/api-server/wrangler.toml"), "utf8"),
      );
      const crons = readManifest(directory, "apps/api-server/worker-crons.manifest.json");
      if (
        wrangler.main !== "src/worker.ts" ||
        "queues" in wrangler ||
        !object(wrangler.triggers) ||
        !empty(wrangler.triggers.crons) ||
        !empty(crons.crons) ||
        !empty(crons.bindings)
      ) {
        uncovered("the default fixture does not select a Queue or scheduled workload");
      }
      const capabilities = deployment.capabilities;
      const plugins = object(deployment.composition) ? deployment.composition.plugins : undefined;
      if (
        !Array.isArray(capabilities) ||
        capabilities.some(
          (capability) =>
            !object(capability) ||
            ((capability.status === "configured" ||
              capability.productionState === "configured-production-plugin") &&
              capability.capability !== "runtime"),
        ) ||
        !Array.isArray(plugins) ||
        !isDeepStrictEqual(
          plugins.map((plugin) =>
            object(plugin) ? [plugin.packageName, plugin.factoryExport, plugin.capabilities] : null,
          ),
          [
            ["@croco/preset-cloudflare", "cloudflareWorkersHost", ["runtime.host"]],
            ["@croco/preset-cloudflare", "cloudflareWorkersTelemetry", ["telemetry.runtime"]],
          ],
        )
      ) {
        uncovered("only the native fetch host and opt-in telemetry plugins are covered");
      }
      break;
    }
  }
}

export function collectInfrastructureProfileEvidence(
  scenario: InfrastructureProfileScenario,
  projectDir: string,
  steps: readonly SmokeStep[],
) {
  const { id, profile, runtime, profileManifest, packageManifest, entrypoint } = scenario;
  const checks = [scenario.schemaCheck, scenario.profileCheck, ...scenario.hostChecks].map(
    (label) => {
      const matches = steps.filter((step) => step.label === label);
      const step = matches[0];
      if (
        matches.length !== 1 ||
        step?.status !== "passed" ||
        step.expectFailure ||
        !step.command
      ) {
        throw new Error(`INFRA_PROFILE_EXECUTION_REQUIRED: ${id} needs a successful ${label}`);
      }
      return { label, command: step.command, status: "passed" as const };
    },
  );
  const runtimeManifest = readManifest(projectDir, RUNTIME_MANIFEST);
  const { composition } = runtimeManifest;
  if (
    runtimeManifest.version !== "croco.runtime-capability.manifest.v1" ||
    runtimeManifest.platform !== runtime ||
    !object(composition) ||
    !object(composition.host) ||
    composition.host.platform !== runtime ||
    composition.host.packageName !== scenario.hostPackage ||
    !object(composition.buildTarget) ||
    composition.buildTarget.name !== scenario.buildTarget ||
    !isDeepStrictEqual(
      composition.transports,
      profile === "cloudflare" ? [] : [{ protocol: "http", packageName: "@croco/transports-http" }],
    ) ||
    !empty(runtimeManifest.diagnostics)
  ) {
    throw new Error(`INFRA_PROFILE_RUNTIME_DRIFT: ${id} does not claim ${runtime}`);
  }
  const deployment = readManifest(projectDir, profileManifest);
  if (
    profile === "cloudflare"
      ? !object(deployment.profile) ||
        deployment.profile.name !== "saas-cloudflare" ||
        deployment.profile.runtimeTarget !== runtime ||
        !object(deployment.composition) ||
        deployment.composition.scope !== "bootstrap-only" ||
        deployment.composition.executable !== true
      : deployment.schemaVersion !== "croco.infrastructure-profile/v1" ||
        deployment.profile !== id ||
        deployment.runtimeCapabilityManifest !== RUNTIME_MANIFEST
  ) {
    throw new Error(`INFRA_PROFILE_MANIFEST_DRIFT: ${id} does not match ${profileManifest}`);
  }
  assertCoveredConfiguration(id, projectDir, deployment);
  const manifest = readManifest(projectDir, packageManifest);
  if (manifest.main !== scenario.packageEntry) {
    throw new Error(
      `INFRA_PROFILE_PACKAGE_DRIFT: ${id} has the wrong package entry in ${packageManifest}`,
    );
  }
  const files = [
    profileManifest,
    RUNTIME_MANIFEST,
    packageManifest,
    entrypoint,
    ...scenario.config,
  ].map((path) => ({
    path,
    sha256: createHash("sha256")
      .update(readFileSync(join(projectDir, path)))
      .digest("hex"),
  }));
  return {
    id,
    profile,
    status: "passed" as const,
    checks,
    coverage: scenario.coverage,
    runtimeClaim: { platform: runtime, composition: runtimeManifest.composition },
    profileManifest,
    configuration: scenario.config,
    packageManifest,
    entrypoint,
    files,
  };
}

export type InfrastructureProfileEvidence = ReturnType<typeof collectInfrastructureProfileEvidence>;

export function createInfrastructureProfileReport(
  selected: ReadonlySet<string>,
  cases: readonly {
    readonly name: string;
    readonly status: string;
    readonly infrastructureEvidence?: InfrastructureProfileEvidence;
    readonly error?: string;
  }[],
) {
  const scenarios = INFRASTRUCTURE_PROFILE_SCENARIOS.map(({ id, profile }) => {
    const smokeCase = cases.find(({ name }) => name === id);
    if (!selected.has(id)) return { id, profile, status: "not-run" as const };
    if (smokeCase?.status === "passed" && smokeCase.infrastructureEvidence?.id === id) {
      return smokeCase.infrastructureEvidence;
    }
    return {
      id,
      profile,
      status: smokeCase?.status === "failed" ? "failed" : "not-run",
      error: smokeCase?.error,
    };
  });
  return {
    schemaVersion: "croco.generated-infrastructure-smoke/v1",
    kind: "local-fixture",
    live: "not-run",
    certification: "not-certified",
    selected: [...selected],
    status:
      selected.size > 0 &&
      scenarios.filter(({ status }) => status === "passed").length === selected.size
        ? "passed"
        : "failed",
    scenarios,
  };
}
