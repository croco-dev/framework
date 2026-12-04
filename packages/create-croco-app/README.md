# create-croco-app

Project scaffolding CLI for Croco applications.

`create-croco-app` generates starter applications from Croco templates, validates
interactive and noninteractive options, reports Problem-backed CLI failures, and
provides generated-app smoke coverage for the supported presets.

## Development environment support

Native Windows CLI/scaffold development environments are currently outside Croco's official
support and verification scope. Windows developers can use a Linux toolchain inside WSL2;
see [Microsoft's WSL development environment guide](https://learn.microsoft.com/ko-kr/windows/wsl/setup/environment).
Croco has not verified WSL2 itself; passing Linux CI does not certify WSL2. Support for Windows
users accessing web applications through a browser is unchanged.

The generated-app CI contract runs on Linux: it exercises the packaged CLI and generated
application installation, typecheck, production build, and smoke. Historical Windows CI results
describe earlier verification and do not establish current native Windows support.

## Public API

- `create-croco-app` binary - interactive and scripted project generation.
- `--json` output - machine-readable result and diagnostic contract for automation.
- `create-croco-app/dist/verification.js` - programmatic parsing, runtime validation, generation,
  and separate raw, normalized, and resolved option types.
- `create-croco-app/programmatic` - side-effect-free generation and option resolution.
- `create-croco-app/generator` - programmatic generation with a structured success result.

Importing either `create-croco-app` or `create-croco-app/programmatic` does not parse arguments,
write files, print output, or terminate the process. Programmatic consumers can resolve the same
noninteractive options as the CLI and then call the generator directly:

```ts
import { generate, normalizeNonInteractiveOptions } from "create-croco-app/programmatic";

const options = normalizeNonInteractiveOptions({
  projectName: "my-app",
  scope: "@myorg",
  preset: "blank",
  installDeps: false,
  initGit: false,
});

const result = await generate("./my-app", options, { outputMode: "human" });
console.log(result.targetDir, result.nextSteps);
```

Programmatic callers receive the canonical target directory, effective configuration,
generated contract artifacts, completed post-actions, and structured next commands:

```ts
import { generate, type GeneratorOptions, type GenerationResult } from "create-croco-app/generator";

const options: GeneratorOptions = {
  projectName: "my-app",
  scope: "@myorg",
  preset: "blank",
  webApps: [],
  apiHosting: "standalone",
  db: [],
  agentRules: true,
  installDeps: false,
  initGit: false,
};

const result: GenerationResult = await generate("./my-app", options);
console.log(result.targetDir, result.nextSteps);
```

Generation failures still reject with the existing Problem contract; a partial scaffold is
never returned as a successful `GenerationResult`.

When `agentRules` is enabled, the generated project includes the official Croco Skill at
`.agents/skills/croco/SKILL.md`. The generated `AGENTS.md` remains a concise index to that Skill and
the project-specific Croco manifests instead of duplicating package-selection guidance.

## Usage

```bash
npx create-croco-app@latest my-saas-api --goal saas-api --scope @myorg --no-install --no-git
cd my-saas-api && pnpm install && pnpm demo:smoke
```

The `saas-api` goal generates the REST SaaS workspace, provider and tenant manifests,
and the zero-credential `demo:smoke` success path. Generated projects are pnpm
workspaces; `--no-install --no-git` keeps the documented setup deterministic before
the explicit install and smoke commands.

### Astryx Vite UI profile

Astryx is available as an opt-in beta UI profile for the Vite SPA frontend runtime:

```bash
npx create-croco-app@latest my-app \
  --preset ddd-fullstack \
  --scope @myorg \
  --api graphql \
  --api-hosting standalone \
  --web-apps web \
  --frontend-deploy vite-spa \
  --ui astryx \
  --no-install \
  --no-git
```

The generated app imports Astryx's prebuilt CSS, so it does not add a StyleX compiler plugin.
Use `--ui none` for an explicit provider-neutral Vite starter. Omitting `--ui` preserves the
generator's existing output for compatibility. Astryx does not change `@croco/frontend-react` or
apply to meta-vite profiles in this release.

### Node RSC profile

`--frontend-deploy node-meta-vite-rsc` generates `apps/<web>` as a React Server Components app
served by Node:

```bash
npx create-croco-app@latest my-app \
  --preset ddd-fullstack \
  --scope @myorg \
  --api graphql \
  --api-hosting standalone \
  --web-apps web \
  --frontend-deploy node-meta-vite-rsc \
  --no-install \
  --no-git
```

The app builds with `@vitejs/plugin-rsc` and serves the build through `loadRscBuild()`,
`RenderServer` and `createNodeComposedHandler()` from `@croco/meta-vite`; it contains no copy of the
HTML/Flight negotiation. `pnpm build` writes `dist/` including `dist/server/server.js`, `pnpm start`
runs it, and `pnpm rsc:smoke` checks one document and one Flight request against the build. Set
`PUBLIC_ORIGIN` to the origin clients use (it is required when `HOST` is `0.0.0.0` or `::`).
Requests for another host are refused and accepted requests are rewritten to that origin, so a proxy
that ends TLS may forward plain HTTP. Health probes must send the public host, for example a
Kubernetes `httpGet` probe with `httpHeaders: [{ name: Host, value: shop.example }]`. The build
renders in a worker thread, so values passed to server components through the runtime context must
be plain data; if that worker stops, the server exits so its supervisor can restart it. The profile targets Node only; Lambda and Workers RSC hosting are not covered.

Generated projects include the package manager command and next-step instructions in
the CLI result.

Every scaffold also includes a commented `.env.example` limited to the capabilities selected at
generation time. Copy it to `.env` only when you are ready to configure local values, and extend it
from the documentation for each integration you add. The generator never creates `.env` or writes
provider credentials.

Generated Drizzle dependencies use the exact semver range from the repository's
`pnpm-workspace.yaml` catalog. Package-manifest normalization copies that range into
the published generator metadata, so catalog upgrades require no template or provider-profile edit.

## Verification

```bash
pnpm --filter create-croco-app test
pnpm --filter create-croco-app typecheck
pnpm create-croco-app:smoke
```

## Kubernetes Node API

```sh
npx create-croco-app my-api --preset production-app --backend-deploy kubernetes --scope @myorg --no-install --no-git
cd my-api
pnpm install
```

This opt-in backend profile keeps the existing Node Host, REST transport and compiled DI.
It generates a Docker artifact, Kubernetes Deployment/Service/ConfigMap and an optional
out-of-band Secret reference. It does not install a database, Redis, queue, ingress or Helm.
Other presets and `--goal` combinations explicitly reject this deployment option.
The existing production-app SPA remains separate from this API deployment.

The generated `kubernetes/README.md` describes resource review, schema validation and live
cluster acceptance. `pnpm k8s:check` checks owned-file drift; `pnpm k8s:lock` adopts reviewed
changes and invalidates prior verification claims. After build, `pnpm k8s:smoke` exercises
actual Node HTTP readiness 200→503, in-flight completion and listener close without a cluster.
The runtime capability manifest describes Node, while the infrastructure profile manifest
owns resource/build/configuration hashes and generator version.

This minimal profile is **not cluster-certified**. The sample repository and rate limiter
are in memory, so the Deployment uses one replica and Recreate; restart loses sample data.
Compose durable providers and verify their readiness before deploying a stateful service.
Typed external-provider binding integration remains tracked in #3547. No full SaaS or
live Kubernetes support is implied by local schema, build or Host smoke results.

### Static infrastructure bindings

`create-croco-app/dist/verification.js` exposes `validateInfrastructure` and
`validateInfrastructureFiles` for Kubernetes, synthesized SAM/CDK and effective Wrangler artifacts.
Declare requirements through `defineInfrastructureRequirements` from `@croco/framework-context`.
The generated Kubernetes app runs `infrastructure:check` before build; fixture validation of the
other profiles does not imply a generated or certified SaaS deployment. See the
[resource and permission contract](../../docs/architecture/infrastructure-requirements.md).

## Lambda HTTP API

Generate a minimal Lambda API with `--preset production-app --backend-deploy lambda`.
Run generated `pnpm lambda:package`, `pnpm lambda:check` and `pnpm lambda:smoke`, then
independently validate `lambda/template.json` with `sam validate --lint` before deployment.
The SAM template requires gateway IAM authentication and grants the execution role access
only to its log group. It records timeout/concurrency and an optional Secrets Manager
reference for OTLP headers; no permanent key or async event source is installed.

The deployment directory includes the compiled handler and production dependencies. Its local
API Gateway v2 fixture checks invoke/Problem behavior, fixture-only auth/cookies, concurrent
request context and invocation flush failures. This does not verify AWS IAM enforcement,
secret resolution or telemetry delivery. Live AWS and certification remain unverified.
The sample uses process-local state; the SPA is separate. `saas-lambda` remains documentation-only,
and this minimal API does not claim Clerk, Polar, QStash, SQS or scheduler support.
See the generated `lambda/README.md` for packaging, drift adoption and live validation boundaries.

## Cloudflare SaaS bootstrap boundary

The `saas-cloudflare` provider profile runs native Worker bootstrap health through the
existing Host and an env-owned ApplicationRuntime. Its manifest declares
`composition.scope: "bootstrap-only"`; GET `/ops/health` is separate from full SaaS readiness.
Unconnected domain operations and webhooks fail with
`CROCO_SAAS_PROFILE_CAPABILITY_UNAVAILABLE` (501), and invalid bootstrap bindings return a
redacted `CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED` (500). The Worker imports no Node-only
provider SDK and uses no in-memory SaaS replacement. Local demo code is separate and
unavailable for this profile. `profile:check` validates the bootstrap graph while
`profile:smoke:real` refuses full SaaS promotion. Real provider support and certification
require separate implementation, connection and execution evidence.

Set the Worker binding `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to a complete OTLP/HTTP
JSON traces URL to export fetch-handler spans. If the collector requires authorization,
set `CROCO_WORKER_OTLP_AUTHORIZATION` as a Wrangler secret. `pnpm worker:smoke`
exercises the generated Worker with a local OTLP receiver. See the
[Worker telemetry contract](../preset-cloudflare/README.md#worker-otlp-traces) for sampling,
redaction and delivery behavior.

### Security dependency resolution

Generated pnpm workspaces pin `graphql-scalars` to `2.0.1` and `systeminformation` to
`5.33.16` through workspace overrides. These resolve GHSA-x8rm-f576-gq67 and
GHSA-3f7j-7jwc-fxfj. Keep these overrides when updating an existing generated app.
TypeGraphQL 2.0.0-rc.3 still declares a `graphql-scalars` 1.x peer; the override supplies
the tested GraphQL 16-compatible 2.0.1 implementation instead of installing a vulnerable
1.x peer. Croco's repository overrides do not propagate into independently installed
published packages. Existing consumers must apply equivalent root overrides; merely
updating a Croco package or adding a direct scalar dependency can leave a nested 1.x copy.
This change does not certify a Windows deployment or change supported infrastructure.
