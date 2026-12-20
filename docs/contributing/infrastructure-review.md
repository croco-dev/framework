# Infrastructure review contract

New public capabilities, Providers, Hosts, deployment Profiles and support-changing fixes must evaluate
Kubernetes, AWS Lambda and Cloudflare before implementation. This policy requires decisions, not three
implementations. Runtime claims remain in `docs/package-catalog.json`, `RuntimeCapabilityManifest` and
Profile metadata; the generated extension matrix remains the compatibility table. Reviews do not certify providers.

## Scope and conservative selection

`pnpm infrastructure-review:check -- --base <base-sha> [--head <head-sha>]` compares the immutable head against its merge-base with the requested base. Base-only changes on a diverged branch are excluded.
`pnpm check` also runs it; local default base is `origin/trunk`, CI supplies its immutable verification base.
Spine and publish profiles run host evidence after build, isolated from concurrent workspace/test consumers.
The read-only repo profile does not build packages: prepare any build artifacts required by the selected
host test first (`pnpm setup` includes the normal build). Missing prerequisites fail the evidence test.
The PR companion runs the same gate and includes decisions, constraints, reusable providers and diagnostics
in its JSON and Markdown reports. The gate never rewrites files.

The gate selects changed production sources in public `packages/*/src`, runtime/infrastructure manifests, `presentation-preset/runtime-profiles.json`, runtime-affecting
package manifest fields (including `type`, `browser`, `imports`, `bin` and `os`/`cpu`/`libc` deployment constraints), and changed catalog role/runtime metadata. Source deletions count. Private packages,
tests/fixtures, documentation and release-only version bumps are excluded. Unchanged historical packages
need no record. Workspace and effective published runtime fields are both checked, including
`bundledDependencies`/`bundleDependencies` and runtime overrides in `publishConfig`. Published version or tag
changes alone remain excluded. Formatting/comment-only edits are excluded using parsed TypeScript output (literal content is preserved).
An internal pure refactor cannot be inferred safely from a diff:
record `internal-pure-refactor` with reasoned `not-applicable` decisions to exempt it without smoke tests.
A reviewer must check semantic scope: the gate cannot prove that an exemption is truthful or that a test actually
exercises the declared host. New public behavior in code outside these package surfaces still follows the checklist.

## Change evidence format

Add one JSON document under `docs/infrastructure-reviews/` per coherent change (a descriptive name or issue ID).
Use `schemaVersion: 1` and a non-empty `changes` array. Each changed public package has exactly one record
in the review documents changed by this PR. Existing records cannot substitute for a new decision.

Each change has:

| Field             | Meaning                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `package`         | Package directory slug, e.g. `storage-node`; not an npm specifier                                                            |
| `classification`  | `pure-contract`, `protocol-render`, `runtime-adapter`, `durable-provider`, `deployment-profile`, or `internal-pure-refactor` |
| `reason`          | What changed and why its infrastructure decision applies                                                                     |
| `files`           | Object mapping every selected changed file to its exact content SHA-256, or `deleted`                                        |
| `catalogRuntimes` | Exact ordered `packageRoles[package].runtimes` snapshot; empty means unclaimed, not universal support                        |
| `profiles`        | Decisions for `kubernetes`, `aws-lambda`, and `cloudflare`                                                                   |

A decision has `result`, `reason`, `providers` (existing adapter/contract identifiers; empty when irrelevant),
`constraints` (capability, storage and lifecycle restrictions), and non-empty `references` (tracked repository
file paths). Results are `supported`, `conditional`, `unsupported`, `unverified`, or `not-applicable`.
`conditional` needs an explicit constraint. Supported/conditional claims must exist in the catalog's runtime
list: Kubernetes → `node`; Lambda → `lambda`; Cloudflare → `cloudflare-workers`, or `node` when
`host: "node-container"`. Cloudflare support decisions require `host: "workers"` or `host: "node-container"`.
Kubernetes is not a new runtime enum; a Cloudflare Container never means Worker isolate support.

For example, a Node-only Provider can record:

```json
{
  "result": "conditional",
  "reason": "Reuse the Node adapter only with bounded per-invocation connections.",
  "providers": ["@croco/example-node"],
  "constraints": ["Flush and close before the Lambda invocation returns."],
  "references": ["packages/example-node/src/index.ts"]
}
```

This fragment illustrates a Lambda decision; it is not a complete review or a claim about an existing package.
Use `unsupported` with a reason for missing Workers support. Pure domain logic can use `not-applicable`
for all three: explain why it has no host capabilities, storage or lifecycle requirements. No smoke is needed.

## Execution evidence and limits

A `supported` decision, or a new or changed `conditional` decision in a `deployment-profile` record,
needs `evidence` with `kind: "host-runtime"` or `"live-infrastructure"`, `runtime`, tracked test `path`,
exact Vitest `testName` (the complete suite plus test name), and test content
`sha256`. Compute hashes from the final committed bytes, for example with `shasum -a 256 <file>`.
A successful receipt must name the pinned file as well as the exact test title. The checker executes that exact named test with the repository's pinned Vitest, in its package/example directory
or at the root for script tests. Zero matches, skipped-only execution, test failures, stale test hashes and `mock`
evidence fail. Execution requires a clean checkout at the reviewed head, preventing receipts for another tree.
Generated Skill validation also requires a clean checkout at the requested head. A different HEAD or
Git-visible local changes fail with `INFRA_SKILL_CHECKOUT_REQUIRED` instead of checking another tree's Skill.
Verification/companion reports, split CI identities/receipts and the `.ci-cache` restore directory are ignored generated outputs, so the CI reporting runner can retain
its checkpoints while tracked source mutations still fail. Tests can use the existing no-credential runtime harness; they must exercise the claimed host path.
Each execution is bounded to two minutes. Longer live checks should remain separately recorded as unverified
here until an appropriate bounded conformance test exists; do not weaken timeouts to obtain support.

`host-runtime` means that the selected code path executed, not that a real Kubernetes cluster, AWS account or
Cloudflare deployment was certified. State missing live infrastructure checks in `constraints`, even after a
successful local Node/Workers harness test. `conditional` always records explicit limits. Package-only and
unchanged historical `conditional` decisions do not acquire a new execution requirement. Use `unverified` for
new deployment claims that lack proof. A reviewer verifies that test inputs, harness and assertions support
the claimed host. Certification and npm release remain separate existing gates.

## Generated application profile evidence

For a new or changed `supported` or `conditional` decision in a `deployment-profile` record, set
`generatedScenario` to the matching ID below and list the claimed capability IDs in `capabilities`. List exactly the
providers exercised for those capabilities, without duplicates. A passing receipt for the right host
is not enough if it exercises a different capability or provider. For example, packaged Lambda HTTP
support uses `"generatedScenario": "lambda-api"`, `"capabilities": ["http"]`, and
`"providers": ["@croco/preset-lambda", "@croco/transports-http"]`.
A Workers fixture cannot support a Cloudflare Node Container claim. Unchanged historic claims and
package-only records keep their existing requirements. New deployment claims still need the pinned
named test above.

CI selects the referenced scenario even when only the review JSON changed. The review check
validates the reference and runs the named test; the generated-app gate separately requires the
same candidate to produce a passing `infrastructure-profiles.json` entry for that ID. Do not commit
or reuse a local receipt to satisfy the gate. A fixture receipt does not certify a provider or deployment.

| Scenario ID               | Credential-free fixture                                                                                                                                                                      | Not verified by the fixture                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `kubernetes-node-api`     | Strict Kubernetes resource schema validation, the generated Docker image serving HTTP and Problem responses, readiness/liveness, and Node shutdown and drain                                 | A live cluster, ingress/network policy, or external resource bindings                            |
| `lambda-api`              | SAM template lint and API Gateway v2 invocation of the packaged handler: HTTP and Problem responses, concurrent request scope, cookies, and handling of injected flush failures              | AWS deployment, signed/unsigned IAM access, real telemetry flush/export, or asynchronous sources |
| `saas-cloudflare-profile` | Wrangler deployment dry-run and its built JavaScript loaded into workerd: bootstrap, concurrent request scope, sanitized Problems, and opt-in fetch telemetry delivered to a local collector | Live Workers deployment, full SaaS, or inactive Queue, Cron, auth, and persistence providers     |

Use these capability and provider IDs for generated fixture claims:

| Scenario                  | Capability          | Providers                                                            |
| ------------------------- | ------------------- | -------------------------------------------------------------------- |
| `kubernetes-node-api`     | `http`, `lifecycle` | `@croco/preset-node`, `@croco/transports-http` for either capability |
| `lambda-api`              | `http`              | `@croco/preset-lambda`, `@croco/transports-http`                     |
| `saas-cloudflare-profile` | `fetch`             | `@croco/preset-cloudflare/application`                               |
| `saas-cloudflare-profile` | `telemetry`         | `@croco/preset-cloudflare/telemetry`                                 |

To reproduce all three, use the repository's pinned toolchain, a local Docker daemon, and AWS SAM CLI
with `nodejs24.x` lint support. Workerd comes from the generated project's Wrangler dependency.
The run needs access to dependency, base-image, and Kubernetes schema downloads, not cloud credentials.

```sh
pnpm create-croco-app:smoke kubernetes-node-api lambda-api saas-cloudflare-profile \
  --infrastructure-profiles=kubernetes-node-api,lambda-api,saas-cloudflare-profile
```

The smoke writes `ci-reports/generated-apps/infrastructure-profiles.json`. Each passing receipt
joins the schema/configuration checks, generated and packaged files, runtime claim, and completed
host commands and their capability/provider coverage under one ID. In change-scoped verification,
template owners and the existing package dependency closure select the affected profiles; shared
scaffold inputs select all three. The Release workflow and explicit `--full-selection` spine runs
require all three receipts regardless of the changed files, within the existing 75-minute
generated-app command limit. Existing generated-app checks continue to run.

A missing or failed selected receipt blocks verification. Unselected scenarios are `not-run`. A
negative unsupported-path check can protect the fixture but never counts as proof of the unsupported
feature. Likewise, Lambda's disabled telemetry and injected flush failures test host error handling, not
real flushing or export. Claim a provider or callback only when the generated artifact runs it and the
fixture checks the result. Keep opt-in live results, including `missing-credential` or `not-run`, in the
separate live review evidence; neither status counts as execution. Follow the generated deployment
profile's instructions for live checks rather than running them in PR CI.

## Failure and recovery

| Stable diagnostic                                | Recovery                                                                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `INFRA_REVIEW_MISSING`                           | Add exactly one changed review for the package; do not backfill untouched packages                                     |
| `INFRA_REVIEW_REMOVED`                           | Preserve review history; supersede the decision explicitly                                                             |
| `INFRA_REVIEW_INVALID`, `INFRA_DECISION_INVALID` | Correct version, classification, required profile fields or tracked references                                         |
| `INFRA_SCOPE_DRIFT`                              | Review the changed implementation and refresh final content hashes, including catalog changes                          |
| `INFRA_RUNTIME_DRIFT`                            | Reconcile the reviewed runtime snapshot/decision with the catalog and runtime manifests; run `pnpm docs:catalog:check` |
| `INFRA_EXECUTION_REQUIRED`                       | Supply a pinned named host test, or record `unverified`/`unsupported` instead of claiming support without evidence     |
| `INFRA_EXECUTION_FAILED`                         | Fix the failing/missing/skipped test; keep the execution claim unverified until it passes                              |
| `INFRA_GENERATED_SCENARIO_REQUIRED`              | Set `generatedScenario` to the fixture for the claimed deployment profile and host                                     |
| `INFRA_GENERATED_SCENARIO_COVERAGE`              | Declare the capability IDs and matching exercised providers, or add a fixture that exercises the missing support       |
| `INFRA_EVIDENCE_CHECKOUT`                        | Commit the reviewed tree and run the gate at that clean head                                                           |
| `INFRA_SKILL_DRIFT`                              | Edit canonical `.agents/skills/croco`, then run `pnpm skill:write && pnpm skill:check`                                 |

Generated documentation/catalog drift is still enforced by `pnpm docs:catalog:check`. Generated Skill drift
is also checked in this gate, including documentation-only PRs. Never edit generated compatibility tables or
Skill copies by hand. Diagnostic fixture tests cover supported Node/conditional Lambda/unsupported Workers,
pure domain exemptions, missing/false/stale execution claims, source/runtime drift, deleted records and exclusions.
