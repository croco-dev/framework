import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import { INFRASTRUCTURE_PROFILE_SCENARIOS } from "./create-croco-app-generated-smoke-infrastructure-scenarios.mts";
import { VerificationProblem } from "./verification-problem.mts";
import type { InfrastructureProfileScenarioId } from "./create-croco-app-generated-smoke-infrastructure-scenarios.mts";

export const INFRASTRUCTURE_REVIEW_PROFILES = ["kubernetes", "aws-lambda", "cloudflare"] as const;

type ReviewProfile = (typeof INFRASTRUCTURE_REVIEW_PROFILES)[number];
type JsonObject = Record<string, unknown>;

export function isInfrastructureReviewPath(path: string): boolean {
  return path.startsWith("docs/infrastructure-reviews/") && path.endsWith(".json");
}

export function infrastructureReviewGit(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0)
    throw new VerificationProblem("INFRA_GIT_FAILED", "input", result.stderr);
  return result.stdout;
}

export function readInfrastructureReviewBlob(
  root: string,
  ref: string,
  path: string,
): string | null {
  const result = spawnSync("git", ["show", `${ref}:${path}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error)
    throw new VerificationProblem("INFRA_GIT_FAILED", "input", result.error.message);
  if (result.status === 0) return result.stdout;
  if (infrastructureReviewGit(root, ["ls-tree", ref, "--", path]).trim())
    throw new VerificationProblem("INFRA_GIT_FAILED", "input", result.stderr);
  return null;
}

export function isReviewObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function profileDecision(
  record: JsonObject | undefined,
  profile: ReviewProfile,
): JsonObject | undefined {
  const decision = isReviewObject(record?.profiles) ? record.profiles[profile] : undefined;
  return isReviewObject(decision) ? decision : undefined;
}

export function requiresGeneratedProfileEvidence(
  record: JsonObject,
  prior: JsonObject | undefined,
  profile: ReviewProfile,
): boolean {
  const decision = profileDecision(record, profile);
  return (
    record.classification === "deployment-profile" &&
    (decision?.result === "supported" || decision?.result === "conditional") &&
    (prior?.classification !== "deployment-profile" ||
      !isDeepStrictEqual(record.files, prior.files) ||
      !isDeepStrictEqual(record.catalogRuntimes, prior.catalogRuntimes) ||
      !isDeepStrictEqual(decision, profileDecision(prior, profile)))
  );
}

export function matchGeneratedProfileEvidence(profile: ReviewProfile, decision: JsonObject) {
  const scenario = INFRASTRUCTURE_PROFILE_SCENARIOS.find(
    ({ id, profile: scenarioProfile }) =>
      scenarioProfile === profile && decision.generatedScenario === id,
  );
  if (!scenario || (profile === "cloudflare" && decision.host !== "workers")) {
    return {
      code: "INFRA_GENERATED_SCENARIO_REQUIRED",
      message: `${profile}: new deployment-profile support requires a matching generatedScenario fixture reference.`,
    };
  }
  const uncovered = (message: string) => ({
    code: "INFRA_GENERATED_SCENARIO_COVERAGE",
    message: `${profile}/${scenario.id}: ${message}`,
  });
  const { capabilities, providers } = decision;
  if (
    !Array.isArray(capabilities) ||
    capabilities.length === 0 ||
    new Set(capabilities).size !== capabilities.length
  ) {
    return uncovered(
      "Declare a non-empty list of distinct capabilities exercised by this fixture.",
    );
  }
  const expectedProviders = new Set<string>();
  for (const capability of capabilities) {
    if (typeof capability !== "string") return uncovered("Capability IDs must be strings.");
    const covered = scenario.coverage.find((entry) => entry.capability === capability);
    if (!covered) return uncovered(`The fixture does not exercise ${capability}.`);
    for (const provider of covered.providers) expectedProviders.add(provider);
  }
  const expected = [...expectedProviders];
  if (
    !Array.isArray(providers) ||
    providers.length !== expected.length ||
    expected.some((provider) => !providers.includes(provider))
  ) {
    return uncovered(
      `providers must list exactly these exercised implementations: ${expected.join(", ")}.`,
    );
  }
  return { id: scenario.id };
}

function reviewRecords(source: string | null): JsonObject[] {
  if (source === null) return [];
  try {
    const document: unknown = JSON.parse(source);
    return isReviewObject(document) &&
      document.schemaVersion === 1 &&
      Array.isArray(document.changes)
      ? document.changes.filter(isReviewObject)
      : [];
  } catch {
    // The infrastructure review gate reports invalid documents and blocks CI independently.
    return [];
  }
}

export function selectReviewedGeneratedProfileScenarios(
  root: string,
  base: string,
  head: string,
  paths: readonly string[],
): ReadonlySet<InfrastructureProfileScenarioId> {
  const selected = new Set<InfrastructureProfileScenarioId>();
  const reviews = paths.filter(isInfrastructureReviewPath);
  if (reviews.length === 0) return selected;
  const mergeBase = infrastructureReviewGit(root, ["merge-base", base, head]).trim();
  for (const path of reviews) {
    const current = reviewRecords(readInfrastructureReviewBlob(root, head, path));
    const previous = reviewRecords(readInfrastructureReviewBlob(root, mergeBase, path));
    for (const record of current) {
      const prior = previous.find(({ package: pkg }) => pkg === record.package);
      for (const profile of INFRASTRUCTURE_REVIEW_PROFILES) {
        if (!requiresGeneratedProfileEvidence(record, prior, profile)) continue;
        const decision = profileDecision(record, profile);
        const id = decision && matchGeneratedProfileEvidence(profile, decision).id;
        if (id) selected.add(id);
      }
    }
  }
  return selected;
}
