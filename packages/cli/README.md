# Croco CLI

Croco CLI is a code generator and project scaffolding tool for Croco framework workspaces. It creates controllers, entities, events, pages, domain modules, and generates RPC clients or OpenAPI specs.

> **New to Croco?** Start with [`npx create-croco-app`](https://github.com/croco-dev/framework/tree/trunk/packages/create-croco-app) to scaffold your first SaaS API, then follow the [Getting Started guide](https://github.com/croco-dev/framework/tree/trunk/packages/docs/src/content/docs/en/guides/getting-started.mdx).

## Development environment support

Native Windows CLI/scaffold development environments are currently outside Croco's official
support and verification scope. Windows developers can use a Linux toolchain inside WSL2;
see [Microsoft's WSL development environment guide](https://learn.microsoft.com/ko-kr/windows/wsl/setup/environment).
Croco has not verified WSL2 itself; passing Linux CI does not certify WSL2. Support for Windows
users accessing web applications through a browser is unchanged.

## Quick Start

```bash
pnpm exec croco --help
```

Run from any directory inside a Croco workspace. The CLI automatically detects `pnpm-workspace.yaml` to find your project root.

### Embedding the CLI

`@croco/cli` exposes side-effect-free APIs for wrappers, test harnesses, and IDE integrations:

- `createCrocoCommand(deps?)` creates the root Citty command without parsing arguments or producing output.
- `runCroco(argv, deps?)` executes arguments in process and resolves to `{ exitCode }`.

`argv` contains only Croco arguments; omit the Node executable and script path.

```typescript typecheck
import { createCrocoCommand, runCroco } from "@croco/cli";

const output: string[] = [];
const errors: string[] = [];

const command = createCrocoCommand({
  cwd: "/workspace/default",
  env: { CI: "true" },
  isTTY: false,
  stdout: (message) => output.push(message),
  stderr: (message) => errors.push(message),
});

const result = await runCroco(["doctor", "--json", "--cwd", "/workspace/app"], {
  cwd: "/workspace/default",
  env: { CI: "true" },
  isTTY: false,
  stdout: (message) => output.push(message),
  stderr: (message) => errors.push(message),
});

console.log(result.exitCode);
```

The optional dependencies inject `stdout`, `stderr`, `cwd`, `env`, and `isTTY`. An explicit `--cwd`
argument takes precedence over the injected `cwd`. Injected `env` is the complete environment visible to
commands; it is not merged with `process.env`. To inherit the host environment, pass it explicitly, for example
`env: { ...process.env, CI: "true" }`.

`runCroco()` does not call `process.exit()` or mutate `process.cwd()`, `process.env`, or `process.exitCode`. The
installed `croco` executable remains the process boundary: it passes `process.argv.slice(2)` to `runCroco()` and
assigns the returned `exitCode` to `process.exitCode`.
Parser and unexpected command failures are reported through `stderr` and resolve with `{ exitCode: 1 }`; they are
not thrown to the embedding caller.

## Commands

### Authorized reads for coding agents

`croco-agent` exposes the same application-owned `MetricReadService` through CLI JSON and
local stdio MCP (official TypeScript SDK 2.3.1). It needs no LLM account or PostgreSQL server.
The operator supplies an absolute `.mjs` application path at process startup:

```bash
export CROCO_AGENT_APPLICATION=/workspace/app/agent-read.mjs
croco-agent call listCapabilities '{}'
croco-agent call listDefinitions '{}'
croco-agent call listRegisteredQueries '{}'
croco-agent call runRegisteredQuery '{"queryId":"captured-amount-usd","input":"USD","window":{"from":"2026-09-01T00:00:00.000Z","to":"2026-09-02T00:00:00.000Z"}}'
croco-agent stdio
```

The application exports `{ service, workspaceRoot, sources, maxResponseBytes }` as its default
value. `sources` registers opaque IDs with normalized workspace-relative `path`, a 40-character
Git `commit`, and a positive `line`. The `@croco/cli/agent` subpath exports `createAgentReadTools`
and `createAgentReadMcpServer` for embedding. See the executable
[standalone example](examples/agent-read/README.md) for a generated action manifest reader and
a digest-verified local report reader.

Available tools are `listCapabilities`, `listDefinitions`, `listRegisteredQueries`,
`explainDefinition`, `getVerifiedReport`, `runRegisteredQuery`, and `getSourceRef`.
Tool inputs cannot select application modules, executors, credentials, principals, or arbitrary
files/URLs. Source lookup requires an authorized definition and returns location metadata;
source code, credential paths, path traversal, and symlink paths are excluded. The service owns
query registration, report matching, field/raw permissions, epoch checks, numeric precision,
snapshot references, budgets, and bounded audit metadata. Application executors must enforce
their provider's actual read boundary and honor the supplied effective budget and signal.

CLI writes one JSON value to stdout. Stdio reserves stdout for MCP; diagnostics and application
console logging go to stderr. The CLI exits 0 for a complete result and 1 for denied, unavailable,
partial, stale, cancelled, timeout, budget, or validation failures. Oversized responses return a
`budget-exceeded` status with `truncated: true`, without partially exposing the payload.
Descriptions, manifest fields, and report rows remain data and never alter tool registration.

This standalone profile reports warehouse, rendering, cache, and trace providers as absent.
It does not expose DDL/apply/backfill, pipeline mutation, snapshot publication, shell, or SQL tools.
Warehouse lineage and native registered metric execution require the original-owner contracts in
[#2859](https://github.com/croco-dev/framework/issues/2859) and
[#2862](https://github.com/croco-dev/framework/issues/2862); the legacy PostgreSQL metrics store
does not implement that contract.

| Command                                 | Description                                      |
| --------------------------------------- | ------------------------------------------------ |
| `make controller <Name>`                | New controller class with CRUD methods           |
| `make repository <Name>`                | New repository class                             |
| `make entity <Name>`                    | New entity class                                 |
| `make event <Name>`                     | New domain event class                           |
| `make listener <Name>`                  | New event handler                                |
| `create page <Name>`                    | Console web page (SSR or SPA)                    |
| `create domain <name>`                  | API domain module (5 files)                      |
| `generate scaffold <Model>`             | Page + domain bundle                             |
| `codegen rpc [args]`                    | Generate RPC client code                         |
| `codegen openapi [args]`                | Generate OpenAPI spec                            |
| `desktop [args]`                        | Report the removed desktop capability            |
| `doctor [path]`                         | Diagnose workspace boundaries and setup          |
| `di graph [args]`                       | Generate a deterministic DI graph manifest       |
| `di check <manifest>`                   | Validate a DI graph manifest for CI              |
| `migrate up\|down\|status [args]`       | Run, rollback, or inspect database migrations    |
| `upgrade [paths...] [--write]`          | Report and apply safe version migration codemods |
| `jobs list\|show\|logs\|cancel\|replay` | Inspect and recover Croco background jobs        |
| `ops check\|status <url>`               | Validate or inspect operational endpoints        |
| `test plan --changed <base>`            | Explain conservative changed-test selection      |

For `make`, `create`, and `generate`, put options after the subcommand, for example `croco make controller User --dry-run`. Unknown or misplaced options exit with code 1 before writing files. Both `--dryRun` and `--dry-run` preview changes.

### make — Application Artifacts

Creates a single source file under `apps/api-server/src/`:

- `croco make controller User` creates `apps/api-server/src/controllers/UserController.ts` with `@Controller`, `@Get`, `@Post`, `@Put`, `@Delete` stubs
- `croco make repository User` creates a class implementing `Repository<UserEntity, string>`
- `croco make entity User` creates a plain entity class with `id`, `createdAt`, `updatedAt`
- `croco make event OrderShipped` creates a `DomainEvent` subclass
- `croco make listener SendEmail` creates an event handler registered via `@Component` and `@RegisterEventHandler`

### create — Project Files

- `croco create page Dashboard` generates 2 runtime files under `apps/console-web/pages/dashboard/`
- `croco create domain Payment` generates 5 files under `apps/api-server/src/domains/payment/` plus controller registration

### generate — Bundled Scaffolds

- `croco generate scaffold Product` runs `create domain` and `create page` together in one command

### codegen — Client Code & Specs

- `croco codegen rpc [args]` delegates to `@croco/rpc-codegen`
- `croco codegen openapi [args]` delegates to `@croco/openapi-spec`

### desktop — Removed Capability

Desktop contracts and code generation are no longer supported. Former `generate`, `check`, and
`diff` invocations fail with `CROCO_DESKTOP_REMOVED`; Croco does not replace them with a web scaffold.
See [Desktop support removal](../../docs/release/problem-code-migrations.md#desktop-support-removal)
for the repository revision to pin while migrating.

### migrate — Database Migrations

- `croco migrate up` runs pending migrations via `@croco/migration-runner`
- `croco migrate down` rolls back migrations
- `croco migrate status` shows executed and pending migration status
- `--cwd <path>` runs the delegated migration command from that directory, so relative migration paths and configuration resolve from the selected workspace.
- `--dryRun` on `up` and `down` is translated to the migration runner's `--dry-run` flag exactly once.

The wrapper accepts the migration runner's existing `--dir` (`-d`), `--connection` (`-c`), `--table`, and
`--dialect` options. `up` and `down` also accept `--target` (`-t`), while `down` accepts `--count` (`-n`).
`migrate` does not support `--overwrite`; unsupported options fail before the child command starts.

```bash
croco migrate up --cwd ./apps/api-server --dir ./migrations --dryRun
croco migrate down --cwd ./apps/api-server --count 1
croco migrate status --cwd ./apps/api-server
```

### upgrade — Version Migration Assistant

- `croco upgrade apps/console-web` scans source files and prints a dry-run migration report.
- `croco upgrade apps/console-web --write` applies only safe codemods and keeps uncertain findings as confirmation items.
- Dry-run and write reports include before/after hunks for every safe codemod so changes are reviewable before commit.
- Initial rules cover generated SPA `routeConfig` files with a confirmation-required `@croco/meta-vite` `defineRoute` suggestion, `Problem.code` matchers safely migrating the legacy HTTP security diagnostic code to `CROCO_HTTP_SECURITY_001`, and manual-only reporting for legacy compatibility strings or disabled HTTP security validation.

### test plan — Changed Assurance Planning

`croco test plan --changed origin/trunk` compares the committed base and current
`executable-assurance.graph.json`, then selects test evidence from
`ci-reports/test-evidence/bundle.json`. The JSON report includes every changed behavior, selected test and suite,
excluded test, inclusion reason, required evidence ID, direct replay command, source location, and conservative
fallback. Missing graph history, unknown paths, testing/codegen/configuration changes, and shared runtime
boundaries widen execution to package or full profiles instead of producing a false green plan.

Use `--full-evidence <bundle.json> --baseline-out <path>` in shadow CI to record full-suite failures omitted by
the plan. Shadow reports remain advisory. `--enforce` is rejected until `--observation-window` completed runs
meet `--miss-threshold`; the defaults require 20 observed runs with a zero miss rate. `--budget-ms` never drops
required evidence: overflow or unknown duration is reported with `incomplete: true` while replay commands stay
in the plan.

To plan for another checkout, run `croco test plan --changed origin/trunk --cwd ./other-checkout`.
Git resolves the base, HEAD, and changed files in that checkout. Relative graph, evidence, and output paths
use the same working directory. Without `--cwd`, the command uses its current working directory.
Inherited Git repository overrides such as `GIT_DIR` do not redirect planning to another checkout.

Place options after `test plan`. Value options accept both `--out plan.json` and `--out=plan.json`.
Use `--enforce` as a standalone flag. Unknown options and malformed values fail before Git or artifact access.

### doctor — Workspace Diagnostics

- `croco doctor --json` finds the nearest `pnpm-workspace.yaml`, discovers workspace packages, and prints a machine-readable report for CI.
- `croco doctor apps/api-server` runs the same checks from a specific workspace path.
- Doctor checks workspace dependency ranges, installed/built Croco spine packages, ContractGraph snapshots, ProblemRegistry artifacts, runtime capability manifests, HTTP security middleware, DI graph manifests, provider profile certification, repository-core boundaries, Lambda telemetry flush evidence, and optional `croco.app.json` application intent.
- Failures emit stable `CROCO_DOCTOR_*` diagnostic codes with cause, source location, and recovery action. Legacy slash-form codes remain in JSON as `legacyCode` only where they existed before.

When `croco.app.json` exists, the additive `application-intent-manifest` check validates its versioned
schema and supported goal, runtime, provider, and quality-gate vocabulary. It then verifies declared
runtime/provider packages and root or workspace package scripts. Hand-authored workspaces without the
manifest report this check as `skipped`; doctor never creates or rewrites the manifest.

#### `croco.doctor.v1` JSON contract

`croco doctor --json` returns a versioned report with `version: "croco.doctor.v1"`. Generated apps,
CI release gates, and local machine checks may treat these fields as a 1.0 compatibility contract:

| Field          | Contract                                                                                |
| -------------- | --------------------------------------------------------------------------------------- |
| `version`      | Literal schema version, currently `croco.doctor.v1`.                                    |
| `rootDir`      | Absolute workspace root path, or `null` when workspace discovery fails.                 |
| `packageCount` | Number of discovered workspace packages.                                                |
| `summary`      | `healthy` when no error diagnostics exist; otherwise `issues_detected`.                 |
| `checks`       | Ordered check results with `id`, `title`, `status`, `diagnostics`, and optional `note`. |
| `diagnostics`  | Flattened copy of every diagnostic emitted by every check.                              |

Each check uses `status: "pass" | "fail" | "skipped"`. Each diagnostic uses
`severity: "error" | "warning"`, a stable `code`, optional `legacyCode`, the emitting `checkId`,
human-readable `cause`, a nullable `location`, and a recovery `action`. Diagnostic locations may
include `file`, `line`, and `packageName`; new location fields must be additive.

New doctor checks should be appended with a new stable check `id`. New diagnostics should use a new
stable code. Removing or renaming existing report fields, check ids, diagnostic fields, severity
values, status values, or diagnostic codes is a breaking JSON contract change and must either bump
the report version or be called out in release notes with a migration path. Additive optional fields,
new checks, and new stable codes remain compatible with `croco.doctor.v1`.

Current stable doctor diagnostic codes are:

- `CROCO_CLI_DOCTOR_001`
- `CROCO_CLI_DOCTOR_002`
- `CROCO_CLI_DOCTOR_003`
- `CROCO_CLI_DOCTOR_004`
- `CROCO_CLI_DOCTOR_005`
- `CROCO_CLI_PROJECT_MAP_008`
- `CROCO_CLI_PROJECT_MAP_009`
- `CROCO_DOCTOR_WORKSPACE_VERSION_CONFLICT`
- `CROCO_DOCTOR_SPINE_PACKAGE_NOT_INSTALLED`
- `CROCO_DOCTOR_SPINE_PACKAGE_MANIFEST_INVALID`
- `CROCO_DOCTOR_SPINE_PACKAGE_NOT_BUILT`
- `CROCO_DOCTOR_CONTRACT_GRAPH_MISSING`
- `CROCO_DOCTOR_CONTRACT_GRAPH_INVALID`
- `CROCO_DOCTOR_CONTRACT_GRAPH_ERRORS`
- `CROCO_DOCTOR_PROBLEM_REGISTRY_MISSING`
- `CROCO_DOCTOR_PROBLEM_REGISTRY_INVALID`
- `CROCO_DOCTOR_PROBLEM_REGISTRY_DRIFT`
- `CROCO_DOCTOR_PROBLEM_REGISTRY_CHECK_TIMEOUT`
- `CROCO_DOCTOR_PROBLEM_REGISTRY_CHECK_FAILED`
- `CROCO_DOCTOR_RUNTIME_CAPABILITY_MANIFEST_MISSING`
- `CROCO_DOCTOR_RUNTIME_CAPABILITY_MANIFEST_INVALID`
- `CROCO_DOCTOR_RUNTIME_PROFILE_MISMATCH`
- `CROCO_DOCTOR_HTTP_SECURITY_VALIDATION_DISABLED`
- `CROCO_DOCTOR_HTTP_SECURITY_MIDDLEWARE_MISSING`
- `CROCO_DOCTOR_DI_GRAPH_MANIFEST_INVALID`
- `CROCO_DOCTOR_DI_BOOTSTRAP_ERRORS`
- `CROCO_DOCTOR_PROVIDER_PROFILE_INVALID`
- `CROCO_DOCTOR_PROVIDER_PACKAGE_MISSING`
- `CROCO_DOCTOR_PROVIDER_CERTIFICATION_GAP`
- `CROCO_DOCTOR_PROVIDER_CERTIFICATION_DOCUMENTED`
- `CROCO_DOCTOR_APP_MANIFEST_JSON_INVALID`
- `CROCO_DOCTOR_APP_MANIFEST_SHAPE_INVALID`
- `CROCO_DOCTOR_APP_MANIFEST_VERSION_UNSUPPORTED`
- `CROCO_DOCTOR_APP_MANIFEST_GOAL_UNSUPPORTED`
- `CROCO_DOCTOR_APP_MANIFEST_GOAL_CONTRACT_MISMATCH`
- `CROCO_DOCTOR_APP_MANIFEST_RUNTIME_UNSUPPORTED`
- `CROCO_DOCTOR_APP_MANIFEST_PROVIDER_UNSUPPORTED`
- `CROCO_DOCTOR_APP_MANIFEST_VALUE_UNSUPPORTED`
- `CROCO_DOCTOR_APP_MANIFEST_WORKSPACE_DRIFT`

In this repository, `pnpm run doctor` builds the CLI and runs `croco doctor` against the current workspace.

### di — Dependency Injection Graphs

- `croco di graph --module apps/api-server/src/app.ts --bootstrap createCrocoApp --roots createCrocoDiGraphRoots --write .croco/build/di-graph.manifest.json` imports an app module, runs the named bootstrap export, reads the named root-token export, and writes a deterministic `croco.di-graph.manifest.v1` manifest.
- `croco di graph --json` prints the manifest to stdout without writing a file.
- `croco di check .croco/build/di-graph.manifest.json` fails CI when the manifest contains DI errors or has an invalid shape.
- Generated apps expose `pnpm di:verify`, which runs `di:graph`, `di:check`, asserts that `.croco/build/di-graph.manifest.json` contains at least one root and provider, refreshes/checks the project-map bundle, then runs `croco doctor --json`.
- `.croco/build/di-graph.manifest.json` is the runtime DI resolution manifest. `.croco/manifest/di-graph.json` inside the project-map bundle is the provider catalog emitted with other project-map artifacts.

Local recovery workflow for DI graph failures:

1. Run `pnpm di:verify` in a generated app, or export `createCrocoDiGraphRoots()` from the app module and run `croco di graph --module apps/api-server/src/app.ts --bootstrap createCrocoApp --roots createCrocoDiGraphRoots --write .croco/build/di-graph.manifest.json` in a custom workspace.
2. Run `croco di check .croco/build/di-graph.manifest.json` and inspect the first `CROCO_DI_*` diagnostic.
3. Fix `CROCO_DI_001` missing providers, `CROCO_DI_002` cycles, `CROCO_DI_003` scope mismatches, or `CROCO_DI_004` dynamically computed providers at the reported token/path.
4. Re-run `pnpm di:verify`, or refresh/check the project-map bundle before `croco doctor --json`, so doctor confirms the committed manifest and bootstrap state.

### jobs — Background Job Operations

Jobs commands inspect a Croco app that exposes the Jobs v1 `/jobs` operations surface. The CLI
appends `/jobs` to the supplied URL, so pass the app base URL for `/jobs` or the operations base URL
for generated SaaS apps that expose `/ops/jobs`.

```bash
croco jobs list --url https://api.example.com --status failed
croco jobs show exec_123 --url https://api.example.com
croco jobs logs exec_123 --url https://api.example.com
croco jobs cancel exec_123 --url https://api.example.com --reason "operator stop"
croco jobs replay exec_123 --url https://api.example.com --reason "provider restored"

croco jobs list --url http://localhost:3000/ops
croco jobs list --url http://localhost:3000/ops --token "Bearer $OPERATOR_SESSION_TOKEN" --token-header authorization
```

Newly generated SaaS apps answer `/ops/jobs` only for authenticated principals with the `admin` role. Use
`--token` with `--token-header authorization` to send the operator's bearer token.

Set `CROCO_JOBS_URL` to omit `--url`. `--json` prints machine-readable output. `list` and `show`
return a non-zero exit code when any reported job needs operator attention.

For `jobs list`, omit `--limit` to use the server default or pass a positive decimal integer up to
`9007199254740991`. If the value is missing, empty, zero, or invalid, the CLI reports
`InvalidJobsNumberProblem` and exits with code 1 without sending a request.

All HTTP jobs commands validate the response fields before formatting or choosing an exit code.
Unreadable or malformed success responses fail with `CROCO_CLI_JOBS_007`
(`cli/invalid-jobs-response`) in both human and JSON modes, without echoing the response body.
Check the app URL and server Jobs API version. If `cancel` or `replay` returns this diagnostic,
inspect the job state before repeating the mutation: response validation does not undo a server action.

### ops — Operational Checks

- `croco ops check http://localhost:3000 --token "$CROCO_DIAGNOSTICS_TOKEN" --json` checks `/health`, `/ready`, and `/diagnostics` and exits non-zero when required endpoints fail.
- Add `--metrics` to include optional `/metrics` in the report.
- `croco ops status http://localhost:3000 --json` reads the same operational surface for inspection and includes `/metrics` by default.

## Shared Command Options

Commands expose only the options that have a defined meaning for their operation. File-generating commands
commonly share these options:

| Option        | Type      | Description                                  |
| ------------- | --------- | -------------------------------------------- |
| `--cwd`       | `string`  | Working directory (default: `process.cwd()`) |
| `--dryRun`    | `boolean` | Preview changes without writing files        |
| `--overwrite` | `boolean` | Overwrite existing files                     |

Generated-file writes without `--overwrite` use exclusive creation: concurrent attempts at the same
path produce one `created` result and skip the others without replacing the winning content.
`--dryRun` only previews content and diffs. Explicit `--overwrite` retains direct replacement and diff
reporting; it is not an atomic replacement or rollback operation. A filesystem error is propagated and
can leave a partial file for either write mode. Inspect that file before retrying: default creation skips
it, while `--overwrite` explicitly permits replacing it. An error does not report a successful write.

## Workspace Detection

Commands call `detect()` from `@croco/cli`, which walks up the directory tree looking for `pnpm-workspace.yaml`. When found, it checks for:

- API app candidates: `apps/api-server`, `apps/api`, `apps/server`, then `apps/backend`. The first directory with `package.json` sets `apiServerDir` and `hasApiServer`. `make`, `create domain`, and `generate usage-dashboard` write to that app. If no candidate has a manifest, `apiServerDir` is `null` and commands report the missing API app.
- `apps/console-web/package.json` (`hasConsoleWeb`) — required for `create page`

The search stops after a configurable maximum depth. If no workspace is found, commands return an error.

## Generated File Structure

The examples below use the default `apps/api-server` layout. API files follow the detected `apiServerDir`.

### domain (5 files)

```
apps/api-server/src/domains/{name}/
  {Name}Controller.ts    # REST endpoints
  {Name}Service.ts       # Business logic
  {Name}Repository.ts    # Data access
  {Name}Entity.ts        # Domain model
  index.ts               # Barrel exports
```

Running `croco create domain Payment` with `--register` also adds the controller to the API server entry file.

### page (2 files)

```
apps/console-web/pages/{name}/
  Page.tsx               # Page component
  route.ts               # Route definition
```

The `--mode` flag switches the route template between SSR (default) and SPA rendering. SSR routes are supported for console web apps that declare `@croco/meta-vite` and generate a `defineRoute(route)` export typed with `PageRouteDefinition`, matching the current app templates. SPA routes are the explicit legacy `@croco/frontend-vite` path and generate `routeConfig`. If a scaffold manifest only supports the other mode, the CLI reports that before writing files.

## Troubleshooting

### "No Croco workspace detected"

The CLI runs `detect()` starting from `--cwd` (or the current directory) and walks upward looking for `pnpm-workspace.yaml`. If your project uses a different layout, run the command from a subdirectory inside the workspace, or pass `--cwd` explicitly.

### codemod unsupported pattern

Commands like `create domain` use codemods to register controllers in the API server entry file. If the entry file uses an unsupported import or module pattern, the codemod may skip registration. Check the entry file format or disable auto-registration with `--no-register`.

### CLI package usage

Use `pnpm exec croco` inside a Croco workspace, or install `@croco/cli` as a dev dependency when a generated project needs CLI helpers in package scripts.

### Inspect registered public pages

`croco seo --config ./public-pages.mjs --target product-preview [--json]` loads trusted application code exporting `inspect(targetId)` and reports its shared public-page inspection. The target is a registered id, not a crawl URL; configuration resolves from the selected cwd. Exit zero means ready; partial, denied and unavailable exit one. The config owns source/handler registration and authorization. It is executable trusted code, not a sandbox. See [the local application](../../examples/public-pages/README.md).
