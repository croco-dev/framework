const DEPLOYMENT_MANIFEST = "croco-infrastructure-profile.manifest.json";
const API_MANIFEST = "apps/api-server/package.json";

export const INFRASTRUCTURE_PROFILE_SCENARIOS = [
  {
    id: "kubernetes-node-api",
    profile: "kubernetes",
    runtime: "node",
    hostPackage: "@croco/preset-node",
    buildTarget: "node-container",
    schemaCheck: "Kubernetes resource schema",
    profileCheck: "profile drift",
    hostChecks: ["built Kubernetes Node Host smoke", "Kubernetes Docker Node Host smoke"],
    coverage: [
      { capability: "http", providers: ["@croco/preset-node", "@croco/transports-http"] },
      { capability: "lifecycle", providers: ["@croco/preset-node", "@croco/transports-http"] },
    ],
    profileManifest: DEPLOYMENT_MANIFEST,
    config: [
      "kubernetes/resources.yaml",
      "apps/api-server/Dockerfile",
      "croco-infrastructure-requirements.json",
      "croco-infrastructure-bindings.json",
    ],
    packageManifest: API_MANIFEST,
    entrypoint: "apps/api-server/dist/kubernetes.js",
    packageEntry: "./src/index.ts",
  },
  {
    id: "lambda-api",
    profile: "aws-lambda",
    runtime: "lambda",
    hostPackage: "@croco/preset-lambda",
    buildTarget: "lambda-function",
    schemaCheck: "Lambda SAM schema",
    profileCheck: "Lambda profile drift",
    hostChecks: ["Packaged Lambda Host invocation"],
    coverage: [
      { capability: "http", providers: ["@croco/preset-lambda", "@croco/transports-http"] },
    ],
    profileManifest: DEPLOYMENT_MANIFEST,
    config: ["lambda/template.json"],
    packageManifest: "dist/lambda-package/package.json",
    entrypoint: "dist/lambda-package/dist/lambda.js",
    packageEntry: "./dist/lambda.js",
  },
  {
    id: "saas-cloudflare-profile",
    profile: "cloudflare",
    runtime: "cloudflare-workers",
    hostPackage: "@croco/preset-cloudflare",
    buildTarget: "cloudflare-worker",
    schemaCheck: "advertised Worker build",
    profileCheck: "provider profile manifest",
    hostChecks: ["Wrangler workerd runtime smoke"],
    coverage: [
      { capability: "fetch", providers: ["@croco/preset-cloudflare/application"] },
      { capability: "telemetry", providers: ["@croco/preset-cloudflare/telemetry"] },
    ],
    profileManifest: "croco-saas-profile.manifest.json",
    config: ["apps/api-server/wrangler.toml", "apps/api-server/worker-crons.manifest.json"],
    packageManifest: API_MANIFEST,
    entrypoint: "apps/api-server/dist/wrangler/worker.js",
    packageEntry: "./src/worker.ts",
  },
] as const;

export const INFRASTRUCTURE_PROFILE_REPORT = "infrastructure-profiles.json";
export type InfrastructureProfileScenario = (typeof INFRASTRUCTURE_PROFILE_SCENARIOS)[number];
export type InfrastructureProfileScenarioId = InfrastructureProfileScenario["id"];
